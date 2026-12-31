import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { Game } from './game';
import type { Loader, Profile } from './types';
import { zipEntries } from './content';
import { inside, safeName } from './security';

export interface DetectedInstance {
  id: string;
  source: string;
  name: string;
  dir: string;
  minecraft: string;
  loader: Loader;
  loaderVersion: string;
  counts: {
    saves: number;
    mods: number;
    resourcepacks: number;
    shaderpacks: number;
    hasConfigs: boolean;
  };
  sizeBytes: number;
}

export interface MigrateRequest {
  sourceDir: string;
  profileName: string;
  minecraft: string;
  loader: Loader;
  loaderVersion: string;
  targetProfileId?: string;
  include: {
    saves: boolean;
    mods: boolean;
    resourcepacks: boolean;
    shaderpacks: boolean;
    configs: boolean;
  };
}

async function exists(p: string) {
  return fs.access(p).then(() => true, () => false);
}

async function countEntries(dir: string, filter: (name: string, isDir: boolean) => boolean) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => !e.isSymbolicLink() && filter(e.name, e.isDirectory())).length;
}

async function estimateSize(dir: string, maxDepth = 4): Promise<number> {
  if (maxDepth < 0) return 0;
  let total = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += await estimateSize(full, maxDepth - 1);
    else if (e.isFile()) total += (await fs.stat(full).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

async function inferLoaderFromMods(modsDir: string): Promise<Loader | null> {
  const entries = await fs.readdir(modsDir, { withFileTypes: true }).catch(() => []);
  const jars = entries.filter((e) => e.isFile() && e.name.endsWith('.jar')).slice(0, 12);
  for (const j of jars) {
    try {
      const names = await zipEntries(path.join(modsDir, j.name));
      if (names.includes('quilt.mod.json')) return 'Quilt';
      if (names.includes('fabric.mod.json')) return 'Fabric';
      if (names.includes('META-INF/neoforge.mods.toml')) return 'NeoForge';
      if (names.includes('META-INF/mods.toml') || names.includes('mcmod.info')) return 'Forge';
    } catch {
      /* ignore corrupt jar */
    }
  }
  return null;
}

export async function inspectInstanceDir(dir: string, source: string, fallbackName?: string): Promise<DetectedInstance | null> {
  const resolved = path.resolve(dir);
  // MultiMC / Prism stores game files inside `.minecraft/` or `minecraft/` subfolder of instance dir!
  let gameDir = resolved;
  if (!(await exists(path.join(gameDir, 'saves'))) && !(await exists(path.join(gameDir, 'mods')))) {
    for (const sub of ['.minecraft', 'minecraft']) {
      if (await exists(path.join(resolved, sub))) {
        gameDir = path.join(resolved, sub);
        break;
      }
    }
  }

  const savesDir = path.join(gameDir, 'saves');
  const modsDir = path.join(gameDir, 'mods');
  const rpDir = path.join(gameDir, 'resourcepacks');
  const spDir = path.join(gameDir, 'shaderpacks');

  let saves = 0;
  const saveDirs = await fs.readdir(savesDir, { withFileTypes: true }).catch(() => []);
  for (const d of saveDirs) {
    if (d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.') && (await exists(path.join(savesDir, d.name, 'level.dat')))) {
      saves++;
    }
  }
  const mods = await countEntries(modsDir, (n, isD) => !isD && /\.jar(\.disabled)?$/i.test(n));
  const resourcepacks = await countEntries(rpDir, (n, isD) => !isD && /\.zip(\.disabled)?$/i.test(n));
  const shaderpacks = await countEntries(spDir, (n, isD) => !isD && /\.zip(\.disabled)?$/i.test(n));
  const hasConfigs =
    (await exists(path.join(gameDir, 'options.txt'))) ||
    (await exists(path.join(gameDir, 'servers.dat'))) ||
    (await exists(path.join(gameDir, 'config')));

  if (!saves && !mods && !resourcepacks && !shaderpacks && !hasConfigs) return null;

  let name = fallbackName || path.basename(resolved);
  let minecraft = '1.20.1';
  let loader: Loader = 'Vanilla';
  let loaderVersion = '';

  // 1. Prism / MultiMC metadata (instance.cfg + mmc-pack.json)
  try {
    const cfg = await fs.readFile(path.join(resolved, 'instance.cfg'), 'utf8');
    const nm = /^name=(.+)$/m.exec(cfg);
    if (nm) name = nm[1].trim();
  } catch { /* ignore */ }
  try {
    const pack = JSON.parse(await fs.readFile(path.join(resolved, 'mmc-pack.json'), 'utf8'));
    for (const c of pack.components || []) {
      if (c.uid === 'net.minecraft') minecraft = String(c.version || minecraft);
      if (c.uid === 'net.fabricmc.fabric-loader') { loader = 'Fabric'; loaderVersion = String(c.version || ''); }
      if (c.uid === 'org.quiltmc.quilt-loader') { loader = 'Quilt'; loaderVersion = String(c.version || ''); }
      if (c.uid === 'net.minecraftforge') { loader = 'Forge'; loaderVersion = String(c.version || ''); }
      if (c.uid === 'net.neoforged') { loader = 'NeoForge'; loaderVersion = String(c.version || ''); }
    }
  } catch { /* ignore */ }

  // 2. CurseForge metadata (minecraftinstance.json)
  try {
    const cf = JSON.parse(await fs.readFile(path.join(resolved, 'minecraftinstance.json'), 'utf8'));
    if (cf.name) name = String(cf.name);
    if (cf.baseModLoader?.minecraftVersion) minecraft = String(cf.baseModLoader.minecraftVersion);
    else if (cf.gameVersion) minecraft = String(cf.gameVersion);
    const mlName = String(cf.baseModLoader?.name || '').toLowerCase();
    if (mlName.includes('fabric')) { loader = 'Fabric'; loaderVersion = String(cf.baseModLoader?.forgeVersion || ''); }
    else if (mlName.includes('neoforge')) { loader = 'NeoForge'; loaderVersion = String(cf.baseModLoader?.forgeVersion || ''); }
    else if (mlName.includes('forge')) { loader = 'Forge'; loaderVersion = String(cf.baseModLoader?.forgeVersion || ''); }
    else if (mlName.includes('quilt')) { loader = 'Quilt'; loaderVersion = String(cf.baseModLoader?.forgeVersion || ''); }
  } catch { /* ignore */ }

  // 3. Modrinth App metadata (profile.json)
  try {
    const mr = JSON.parse(await fs.readFile(path.join(resolved, 'profile.json'), 'utf8'));
    if (mr.name) name = String(mr.name);
    if (mr.metadata?.game_version) minecraft = String(mr.metadata.game_version);
    const ml = String(mr.metadata?.loader || '').toLowerCase();
    if (ml === 'fabric') loader = 'Fabric';
    else if (ml === 'forge') loader = 'Forge';
    else if (ml === 'neoforge') loader = 'NeoForge';
    else if (ml === 'quilt') loader = 'Quilt';
    if (mr.metadata?.loader_version?.id) loaderVersion = String(mr.metadata.loader_version.id);
  } catch { /* ignore */ }

  // 4. Fallback: infer loader from mods/*.jar metadata if still Vanilla!
  if (loader === 'Vanilla' && mods > 0) {
    const inferred = await inferLoaderFromMods(modsDir);
    if (inferred) loader = inferred;
  }

  let sizeBytes = 0;
  for (const sub of [savesDir, modsDir, rpDir, spDir]) {
    sizeBytes += await estimateSize(sub, 3);
  }

  return {
    id: gameDir,
    source,
    name: name.slice(0, 60),
    dir: gameDir,
    minecraft,
    loader,
    loaderVersion,
    counts: { saves, mods, resourcepacks, shaderpacks, hasConfigs },
    sizeBytes
  };
}

export async function detectExternalLaunchers(): Promise<DetectedInstance[]> {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const home = os.homedir();
  const found: DetectedInstance[] = [];
  const seen = new Set<string>();

  const addOne = async (dir: string, source: string, fallbackName?: string) => {
    const key = path.resolve(dir).toLowerCase();
    if (seen.has(key) || !(await exists(dir))) return;
    seen.add(key);
    const inst = await inspectInstanceDir(dir, source, fallbackName);
    if (inst) found.push(inst);
  };

  const scanContainer = async (root: string, source: string) => {
    const dirs = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const d of dirs) {
      if (d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.')) {
        await addOne(path.join(root, d.name), source, d.name);
      }
    }
  };

  // Standard Windows launcher locations (read-only inspection)
  await addOne(path.join(appData, '.minecraft'), 'Minecraft / TLauncher / Legacy', 'Основная (.minecraft)');
  await addOne(path.join(appData, '.tlauncher', 'legacy', 'Minecraft', 'game'), 'TLauncher', 'TLauncher');
  await scanContainer(path.join(appData, '.minecraft', 'versions'), 'TLauncher / Версии');
  await scanContainer(path.join(appData, 'PrismLauncher', 'instances'), 'Prism Launcher');
  await scanContainer(path.join(appData, 'MultiMC', 'instances'), 'MultiMC');
  await scanContainer(path.join(appData, 'ModrinthApp', 'profiles'), 'Modrinth App');
  await scanContainer(path.join(appData, 'com.modrinth.theseus', 'profiles'), 'Modrinth App');
  await scanContainer(path.join(home, 'curseforge', 'minecraft', 'Instances'), 'CurseForge');
  await scanContainer(path.join(appData, 'ATLauncher', 'instances'), 'ATLauncher');
  await scanContainer(path.join(appData, 'gdlauncher_next', 'instances'), 'GDLauncher');

  return found;
}

async function copySafeDir(src: string, dest: string, skipExisting = false): Promise<number> {
  if (!(await exists(src))) return 0;
  await fs.mkdir(dest, { recursive: true });
  let copied = 0;
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    if (e.isSymbolicLink() || e.name === 'session.lock') continue;
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    if (e.isDirectory()) {
      copied += await copySafeDir(from, to, skipExisting);
    } else if (e.isFile()) {
      if (skipExisting && (await exists(to))) continue;
      await fs.copyFile(from, to);
      copied++;
    }
  }
  return copied;
}

export class Migrator {
  constructor(public game: Game) {}

  async detect() {
    return detectExternalLaunchers();
  }

  async inspect(dir: string) {
    const inst = await inspectInstanceDir(dir, 'Выбранная папка');
    if (!inst) throw new Error('В выбранной папке не найдены миры, моды, ресурспаки или настройки Minecraft');
    return inst;
  }

  async migrate(req: MigrateRequest): Promise<{ profile: Profile; stats: { saves: number; mods: number; resourcepacks: number; shaderpacks: number; configs: number } }> {
    this.game.assertIdle();
    const sourceDir = path.resolve(req.sourceDir);
    if (!(await exists(sourceDir))) throw new Error('Исходная папка лаунчера не найдена');

    this.game.set({ busy: true, phase: 'Подготовка переноса сборки…', progress: 0, total: 5, error: undefined });
    try {
      let profile: Profile;
      if (req.targetProfileId) {
        profile = this.game.store.profile(req.targetProfileId);
      } else {
        let loaderVersion = req.loaderVersion;
        if (!loaderVersion && !['Vanilla', 'OptiFine'].includes(req.loader)) {
          const builds = await this.game.loaders(req.minecraft, req.loader).catch(() => []);
          loaderVersion = builds[0] || '';
        }
        profile = await this.game.store.add({
          name: req.profileName.trim().slice(0, 60) || 'Перенесённая сборка',
          minecraft: req.minecraft,
          loader: req.loader,
          loaderVersion
        });
      }

      const targetRoot = this.game.folder(profile);
      await fs.mkdir(targetRoot, { recursive: true });
      const stats = { saves: 0, mods: 0, resourcepacks: 0, shaderpacks: 0, configs: 0 };

      // 1. Saves (isolated folder names so existing worlds are NEVER overwritten!)
      this.game.set({ phase: 'Перенос миров…', progress: 1, total: 5 });
      if (req.include.saves) {
        const srcSaves = path.join(sourceDir, 'saves');
        const dstSaves = inside(targetRoot, 'saves');
        await fs.mkdir(dstSaves, { recursive: true });
        const worlds = await fs.readdir(srcSaves, { withFileTypes: true }).catch(() => []);
        for (const w of worlds) {
          if (!w.isDirectory() || w.isSymbolicLink() || w.name.startsWith('.')) continue;
          if (!(await exists(path.join(srcSaves, w.name, 'level.dat')))) continue;
          let targetName = safeName(w.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'));
          if (await exists(inside(dstSaves, targetName))) {
            targetName = safeName(`${targetName}-import-${Date.now().toString(36).slice(-4)}`);
          }
          await copySafeDir(path.join(srcSaves, w.name), inside(dstSaves, targetName));
          stats.saves++;
        }
      }

      // 2. Mods
      this.game.set({ phase: 'Перенос модов…', progress: 2, total: 5 });
      if (req.include.mods) {
        const srcMods = path.join(sourceDir, 'mods');
        const dstMods = inside(targetRoot, 'mods');
        await fs.mkdir(dstMods, { recursive: true });
        const entries = await fs.readdir(srcMods, { withFileTypes: true }).catch(() => []);
        for (const e of entries) {
          if (!e.isFile() || e.isSymbolicLink() || !/\.jar(\.disabled)?$/i.test(e.name)) continue;
          const destFile = inside(dstMods, safeName(e.name));
          if (!(await exists(destFile))) {
            await fs.copyFile(path.join(srcMods, e.name), destFile);
            stats.mods++;
          }
        }
      }

      // 3. Resource packs
      this.game.set({ phase: 'Перенос текстурпаков…', progress: 3, total: 5 });
      if (req.include.resourcepacks) {
        const srcRp = path.join(sourceDir, 'resourcepacks');
        const dstRp = inside(targetRoot, 'resourcepacks');
        await fs.mkdir(dstRp, { recursive: true });
        const entries = await fs.readdir(srcRp, { withFileTypes: true }).catch(() => []);
        for (const e of entries) {
          if (!e.isFile() || e.isSymbolicLink() || !/\.zip(\.disabled)?$/i.test(e.name)) continue;
          const destFile = inside(dstRp, safeName(e.name));
          if (!(await exists(destFile))) {
            await fs.copyFile(path.join(srcRp, e.name), destFile);
            stats.resourcepacks++;
          }
        }
      }

      // 4. Shaders
      this.game.set({ phase: 'Перенос шейдеров…', progress: 4, total: 5 });
      if (req.include.shaderpacks) {
        const srcSp = path.join(sourceDir, 'shaderpacks');
        const dstSp = inside(targetRoot, 'shaderpacks');
        await fs.mkdir(dstSp, { recursive: true });
        const entries = await fs.readdir(srcSp, { withFileTypes: true }).catch(() => []);
        for (const e of entries) {
          if (!e.isFile() || e.isSymbolicLink() || !/\.zip(\.disabled)?$/i.test(e.name)) continue;
          const destFile = inside(dstSp, safeName(e.name));
          if (!(await exists(destFile))) {
            await fs.copyFile(path.join(srcSp, e.name), destFile);
            stats.shaderpacks++;
          }
        }
      }

      // 5. Configs & options.txt & servers.dat
      this.game.set({ phase: 'Перенос настроек и серверов…', progress: 5, total: 5 });
      if (req.include.configs) {
        for (const file of ['options.txt', 'servers.dat']) {
          const from = path.join(sourceDir, file);
          if (await exists(from)) {
            await fs.copyFile(from, inside(targetRoot, file));
            stats.configs++;
          }
        }
        stats.configs += await copySafeDir(path.join(sourceDir, 'config'), inside(targetRoot, 'config'), true);
      }

      await this.game.store.record(`Перенос сборки «${profile.name}»: миров ${stats.saves}, модов ${stats.mods}`);
      this.game.log(`Перенос завершён: ${profile.name} (миры: ${stats.saves}, моды: ${stats.mods}, текстуры: ${stats.resourcepacks}, шейдеры: ${stats.shaderpacks})`);
      return { profile, stats };
    } finally {
      this.game.set({ busy: false, phase: 'Готов к игре', progress: 0, total: 0 });
    }
  }
}
