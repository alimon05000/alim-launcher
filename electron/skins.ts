import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { Game } from './game';
import type { Content } from './content';
import { inside, safeName } from './security';
import { json, safeRename } from './network';

const CSL = 'idMHQ4n2';

export interface SkinEntry {
  name: string;
  model: 'default' | 'slim';
  png: Buffer;
  hash: string;
}

export function validateSkinPng(buf: Buffer) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || buf.length > 196_608) {
    throw new Error('Недопустимый размер PNG скина');
  }
  if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('Некорректный PNG скина');
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width !== 64 || ![32, 64].includes(height)) {
    throw new Error('Размер скина должен быть 64×64 или 64×32');
  }
}

export class Skins {
  private server?: http.Server;
  private serverPort = 0;
  private peerSkins = new Map<string, SkinEntry>();
  private texturesByHash = new Map<string, Buffer>();

  constructor(public game: Game, public content: Content) {}

  supported(id: string) {
    return ['Fabric', 'Quilt', 'Forge', 'NeoForge', 'Forge + OptiFine'].includes(this.game.store.profile(id).loader);
  }

  async ensureServer(): Promise<number> {
    if (this.server && this.serverPort) return this.serverPort;
    const server = http.createServer((req, res) => {
      const rawUrl = (req.url || '/').split('?')[0];
      res.setHeader('Cache-Control', 'no-store');

      // CustomSkinLoader CustomSkinAPI: GET /textures/<hash>
      if (rawUrl.startsWith('/textures/')) {
        const hash = rawUrl.slice('/textures/'.length).replace(/[^a-f0-9]/gi, '').toLowerCase();
        const png = this.texturesByHash.get(hash);
        if (!png) {
          res.statusCode = 404;
          res.end('Not found');
          return;
        }
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Content-Length', String(png.length));
        res.end(png);
        return;
      }

      // CustomSkinLoader CustomSkinAPI: GET /<USERNAME>.json
      if (rawUrl.endsWith('.json')) {
        const rawUser = decodeURIComponent(rawUrl.slice(1, -5)).trim();
        this.lookupSkin(rawUser)
          .then((entry) => {
            if (!entry) {
              res.statusCode = 404;
              res.end('{}');
              return;
            }
            this.texturesByHash.set(entry.hash, entry.png);
            const payload = JSON.stringify({
              username: entry.name,
              skins: { [entry.model]: entry.hash }
            });
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(payload);
          })
          .catch(() => {
            res.statusCode = 500;
            res.end('{}');
          });
        return;
      }

      res.statusCode = 404;
      res.end('Not found');
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Не удалось запустить локальный сервер скинов');
    }
    this.server = server;
    this.serverPort = addr.port;
    return this.serverPort;
  }

  closeServer() {
    if (this.server) {
      try {
        this.server.close();
      } catch {
        /* ignore */
      }
      this.server = undefined;
      this.serverPort = 0;
    }
  }

  async readOwnSkin(): Promise<SkinEntry | null> {
    const name = this.game.store.state.account?.name;
    if (!name) return null;
    try {
      const png = await fs.readFile(path.join(this.game.store.directory, 'skin.png'));
      validateSkinPng(png);
      const modelRaw = JSON.parse(
        await fs.readFile(path.join(this.game.store.directory, 'skin-model.json'), 'utf8').catch(() => '{}')
      ).model;
      const model: 'default' | 'slim' = modelRaw === 'slim' ? 'slim' : 'default';
      const hash = createHash('sha256').update(png).digest('hex').slice(0, 32);
      this.texturesByHash.set(hash, png);
      return { name, model, png, hash };
    } catch (e: any) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  private async lookupSkin(username: string): Promise<SkinEntry | null> {
    const key = username.toLowerCase();
    const own = await this.readOwnSkin();
    if (own && own.name.toLowerCase() === key) return own;
    return this.peerSkins.get(key) || null;
  }

  async setPeerSkin(name: string, model: 'default' | 'slim', png: Buffer): Promise<SkinEntry> {
    const cleanName = name.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16);
    if (!cleanName) throw new Error('Некорректный ник для скина');
    validateSkinPng(png);
    const hash = createHash('sha256').update(png).digest('hex').slice(0, 32);
    const entry: SkinEntry = { name: cleanName, model: model === 'slim' ? 'slim' : 'default', png, hash };
    this.peerSkins.set(cleanName.toLowerCase(), entry);
    this.texturesByHash.set(hash, png);

    // Also mirror PNG into selected profile's CustomSkinLoader/AlimLocal folder as offline fallback.
    const selectedId = this.game.store.state.selected;
    if (selectedId) {
      try {
        const p = this.game.store.profile(selectedId);
        const skinFile = inside(this.game.folder(p), 'CustomSkinLoader', 'AlimLocal', safeName(cleanName + '.png'));
        await fs.mkdir(path.dirname(skinFile), { recursive: true });
        await fs.writeFile(skinFile + '.tmp', png);
        await safeRename(skinFile + '.tmp', skinFile);
      } catch {
        /* ignore if profile doesn't exist yet */
      }
    }
    this.game.log(`Скин друга ${cleanName} (${entry.model}) синхронизирован по P2P`);
    return entry;
  }

  clearPeerSkins() {
    this.peerSkins.clear();
  }

  listPeerSkinNames(): string[] {
    return [...this.peerSkins.values()].map((s) => s.name);
  }

  async status(id: string) {
    const p = this.game.store.profile(id);
    return {
      supported: this.supported(id),
      saved: await fs.access(path.join(this.game.store.directory, 'skin.png')).then(() => true, () => false),
      name: this.game.store.state.account?.name,
      profile: p.name,
      peerSkins: this.listPeerSkinNames()
    };
  }

  async prepare(id: string, forceEnable = false) {
    const p = this.game.store.profile(id);
    const name = this.game.store.state.account?.name;
    if (!name) return;
    const own = await this.readOwnSkin();
    const hasAnySkin = Boolean(own || this.peerSkins.size > 0 || forceEnable);
    if (!hasAnySkin) return;
    if (!this.supported(id)) {
      this.game.log('Для отображения скинов включите поддержку Fabric в редакторе скина.');
      return;
    }

    const entries = await this.content.index(p);
    const installed = entries.find((m) => m.project === CSL);
    const files = await this.content.list(id, 'mods');
    if (installed?.enabled === false) {
      throw new Error('CustomSkinLoader отключён. Включите его в разделе «Моды» для отображения скинов.');
    }
    if (!installed || !files.some((f) => f.name === installed.file && f.enabled)) {
      if (files.some((f) => f.enabled && /customskinloader/i.test(f.name))) {
        this.game.log('Используется вручную установленный CustomSkinLoader');
      } else {
        const versions = await this.content.versions(id, CSL, 'mods');
        const version = versions.find((v: any) => v.version_type === 'release') || versions[0];
        if (!version) {
          throw new Error('Для этой сборки пока нет совместимого CustomSkinLoader. Экспортируйте PNG или выберите Fabric другой версии.');
        }
        await this.content.install(id, version.id, 'mods');
      }
    }

    const port = await this.ensureServer();
    const folder = inside(this.game.folder(p), 'CustomSkinLoader');
    const config = inside(folder, 'CustomSkinLoader.json');
    await fs.mkdir(inside(folder, 'AlimLocal'), { recursive: true });

    // Write own skin + all synced peer skins as local file fallbacks too.
    if (own) {
      const ownFile = inside(folder, 'AlimLocal', safeName(name + '.png'));
      await fs.writeFile(ownFile + '.tmp', own.png);
      await safeRename(ownFile + '.tmp', ownFile);
    }
    for (const peer of this.peerSkins.values()) {
      const peerFile = inside(folder, 'AlimLocal', safeName(peer.name + '.png'));
      await fs.writeFile(peerFile + '.tmp', peer.png);
      await safeRename(peerFile + '.tmp', peerFile);
    }

    let cfg: any = {};
    try {
      cfg = JSON.parse(await fs.readFile(config, 'utf8'));
      await fs.copyFile(config, config + '.before-alim.json', fs.constants.COPYFILE_EXCL).catch((e: any) => {
        if (e.code !== 'EEXIST') throw e;
      });
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
    }

    const existing = Array.isArray(cfg.loadlist)
      ? cfg.loadlist.filter((s: any) => s.name !== 'LimSkins' && s.name !== 'AlimLocal')
      : [{ name: 'Mojang', type: 'MojangAPI', apiRoot: 'https://api.mojang.com/', sessionRoot: 'https://sessionserver.mojang.com/' }];

    // LimSkins local CustomSkinAPI is #1 so both own skin AND friends' synced skins with their exact default/slim models load dynamically!
    cfg.loadlist = [
      { name: 'LimSkins', type: 'CustomSkinAPI', root: `http://127.0.0.1:${port}/` },
      { name: 'AlimLocal', type: 'Legacy', checkPNG: true, skin: 'AlimLocal/{USERNAME}.png', model: own?.model || 'default' },
      ...existing
    ];
    cfg.forceLoadAllTextures = false;
    cfg.enableLocalProfileCache = false;
    cfg.enableDynamicSkull = true;
    await fs.writeFile(config + '.tmp', JSON.stringify(cfg, null, 2));
    await safeRename(config + '.tmp', config);
    this.game.log(`Скины подготовлены для ${p.name} (LimSkins API :${port}, друзей со скином: ${this.peerSkins.size})`);
  }

  async enable(id: string) {
    this.game.assertIdle();
    const p = this.game.store.profile(id);
    if (!this.game.store.state.account) throw new Error('Сначала сохраните офлайн-ник в разделе «Аккаунт»');
    if (!this.supported(id)) {
      if (p.loader !== 'Vanilla') throw new Error('Создайте Fabric-сборку для отображения скинов.');
      const versions = await json<any[]>(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(p.minecraft)}`);
      const loader = versions.find((x) => x.loader.stable)?.loader.version;
      if (!loader) throw new Error('Для этой версии нет стабильного Fabric');
      const prior = { ...p };
      p.loader = 'Fabric';
      p.loaderVersion = loader;
      p.installedVersion = undefined;
      const folder = this.game.folder(p);
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(inside(folder, 'profile-before-skin.json'), JSON.stringify(prior, null, 2));
      await this.game.store.record('Включён Fabric для локальных и P2P-скинов: ' + p.name);
    }
    await this.prepare(id, true);
    return this.status(id);
  }
}
