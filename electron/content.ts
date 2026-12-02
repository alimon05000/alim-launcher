import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import yauzl from 'yauzl';
import type { Game } from './game';
import type { Category, Profile } from './types';
import { download, json, safeRename } from './network';
import { safeName, inside } from './security';

const API = 'https://api.modrinth.com/v2';

export type SortIndex = 'downloads' | 'relevance' | 'newest' | 'updated';

export interface SearchOptions {
  sort?: SortIndex;
  tag?: string;
  allVersions?: boolean;
  limit?: number;
}

export async function zipEntries(file: string) {
  return new Promise<string[]>((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err || new Error('Повреждённый архив'));
      const names: string[] = [];
      zip.on('error', reject);
      zip.on('entry', (entry) => {
        names.push(entry.fileName);
        zip.readEntry();
      });
      zip.on('end', () => resolve(names));
      zip.readEntry();
    });
  });
}

interface Installed {
  project: string;
  version: string;
  file: string;
  category: Category;
  required: string[];
  incompatible: string[];
  enabled?: boolean;
}

function pickBestVersion(versions: any[], preferredLoader?: string) {
  if (!versions.length) return undefined;
  const rank = (v: any) => {
    const typeScore = v.version_type === 'release' ? 0 : v.version_type === 'beta' ? 1 : 2;
    const loaderScore = preferredLoader && Array.isArray(v.loaders) && v.loaders.includes(preferredLoader) ? 0 : 1;
    return loaderScore * 10 + typeScore;
  };
  return [...versions].sort((a, b) => rank(a) - rank(b))[0];
}

export class Content {
  constructor(public game: Game) {}

  loader(p: Profile) {
    return p.loader === 'Forge + OptiFine' ? 'forge' : p.loader.toLowerCase();
  }

  compatibleLoaders(p: Profile): string[] {
    const primary = this.loader(p);
    if (primary === 'quilt') return ['quilt', 'fabric'];
    if (primary === 'neoforge' && p.minecraft === '1.20.1') return ['neoforge', 'forge'];
    return [primary];
  }

  async index(p: Profile): Promise<Installed[]> {
    const file = path.join(this.game.folder(p), 'content.json');
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch (e: any) {
      if (e.code === 'ENOENT') return [];
      if (e instanceof SyntaxError) {
        await fs.copyFile(file, `${file}.broken-${Date.now()}`).catch(() => {});
        return [];
      }
      throw e;
    }
  }

  private async fileExists(p: Profile, category: Category, filename: string) {
    try {
      const safe = safeName(filename);
      const base = path.join(this.game.folder(p), category);
      for (const candidate of [safe, safe + '.disabled']) {
        try {
          await fs.access(inside(base, candidate));
          return true;
        } catch {
          /* continue */
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  private async liveIndex(p: Profile): Promise<Installed[]> {
    const all = await this.index(p);
    const alive: Installed[] = [];
    for (const item of all) {
      if (await this.fileExists(p, item.category || 'mods', item.file)) alive.push(item);
    }
    return alive;
  }

  async saveIndex(p: Profile, list: Installed[]) {
    const f = path.join(this.game.folder(p), 'content.json');
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f + '.tmp', JSON.stringify(list, null, 2));
    await safeRename(f + '.tmp', f);
  }

  async search(id: string, category: Category, query: string, offset = 0, options: SearchOptions = {}) {
    const p = this.game.store.profile(id);
    const type = category === 'mods' ? 'mod' : category === 'resourcepacks' ? 'resourcepack' : 'shader';
    const allVersions = category !== 'mods' && Boolean(options.allVersions);
    const facets: string[][] = [['project_type:' + type]];
    if (!allVersions) facets.push(['versions:' + p.minecraft]);
    if (category === 'mods') {
      if (['Vanilla', 'OptiFine'].includes(p.loader)) {
        throw new Error('Для модов создайте профиль Fabric, Forge, Quilt или NeoForge');
      }
      facets.push(this.compatibleLoaders(p).map((l) => 'categories:' + l));
    }
    if (options.tag && options.tag !== 'all') {
      facets.push(['categories:' + options.tag]);
    }
    const trimmed = query.trim();
    const index: SortIndex = options.sort || (trimmed ? 'relevance' : 'downloads');
    const limit = Math.max(1, Math.min(50, options.limit ?? 36));
    const params = new URLSearchParams({
      query: trimmed,
      facets: JSON.stringify(facets),
      limit: String(limit),
      offset: String(offset),
      index
    });
    return json(`${API}/search?${params}`);
  }

  async versions(id: string, project: string, category: Category, signal?: AbortSignal, allVersions = false) {
    const p = this.game.store.profile(id);
    const loaders = category === 'mods' ? this.compatibleLoaders(p) : [];
    const params = new URLSearchParams();
    if (category === 'mods' || !allVersions) {
      params.set('game_versions', JSON.stringify([p.minecraft]));
    }
    if (category === 'mods') {
      params.set('loaders', JSON.stringify(loaders));
    }
    const qs = params.toString();
    const list = await json<any[]>(`${API}/project/${encodeURIComponent(project)}/version${qs ? '?' + qs : ''}`, signal);
    if (category === 'mods') {
      const primary = this.loader(p);
      if (loaders.length > 1) {
        return [...list].sort((a, b) => {
          const aExact = Array.isArray(a.loaders) && a.loaders.includes(primary) ? 0 : 1;
          const bExact = Array.isArray(b.loaders) && b.loaders.includes(primary) ? 0 : 1;
          return aExact - bExact;
        });
      }
      return list;
    }
    // For resourcepacks & shaderpacks: if exact version had no hits, fall back to all versions.
    if (!list.length && !allVersions) {
      const fallback = await json<any[]>(`${API}/project/${encodeURIComponent(project)}/version`, signal);
      return fallback;
    }
    if (allVersions) {
      return [...list].sort((a, b) => {
        const aMatch = Array.isArray(a.game_versions) && a.game_versions.includes(p.minecraft) ? 0 : 1;
        const bMatch = Array.isArray(b.game_versions) && b.game_versions.includes(p.minecraft) ? 0 : 1;
        return aMatch - bMatch;
      });
    }
    return list;
  }

  async install(id: string, versionId: string, category: Category) {
    return this.installMany(id, [versionId], category);
  }

  async installMany(
    id: string,
    versionIds: string[],
    category: Category,
    preserveExisting = false,
    controller = new AbortController()
  ) {
    this.game.assertIdle();
    const p = this.game.store.profile(id);
    const installed = await this.liveIndex(p);
    const allowedLoaders = this.compatibleLoaders(p);
    const primaryLoader = this.loader(p);
    const plan: any[] = [];
    const seen = new Set<string>();
    const roots = new Set(versionIds);
    this.game.controller = controller;
    const signal = controller.signal;
    const stage = path.join(this.game.folder(p), '.pending', randomUUID());
    this.game.set({ busy: true, phase: 'Разрешение зависимостей Modrinth', error: undefined, progress: 0, total: 0 });

    const isCompatible = (version: any) => {
      if (category !== 'mods') return true;
      const mcOk = Array.isArray(version.game_versions) && version.game_versions.includes(p.minecraft);
      const loaderOk = Array.isArray(version.loaders) && version.loaders.some((l: string) => allowedLoaders.includes(l));
      return mcOk && loaderOk;
    };

    try {
      const visit = async (version: any, exact = false, isRoot = false) => {
        if (signal.aborted) throw new Error('Загрузка отменена');
        const file = version.files?.find((f: any) => f.primary) || version.files?.[0];
        if (!isRoot && category !== 'mods' && file?.filename && !file.filename.endsWith('.zip')) {
          this.game.log(`Зависимость ${version.name} относится к модам и пропущена при установке в ${category}`);
          return;
        }
        const old = installed.find((x) => x.project === version.project_id && x.category === category);
        if (preserveExisting && old) {
          if (old.enabled === false || (exact && old.version !== version.id)) {
            throw new Error('Требуется другая версия уже установленной зависимости: ' + version.name);
          }
          await fs.access(inside(this.game.folder(p), category, safeName(old.file)));
          return;
        }
        // Reuse already-installed enabled dependency if present on disk to avoid redundant re-downloads.
        if (!isRoot && old && old.enabled !== false && (!exact || old.version === version.id)) {
          if (await this.fileExists(p, category, old.file)) {
            seen.add(version.project_id);
            return;
          }
        }
        if (seen.has(version.project_id)) return;
        seen.add(version.project_id);

        if (!isCompatible(version)) {
          throw new Error(`${version.name}: несовместимая версия Minecraft или загрузчик`);
        }

        for (const dep of version.dependencies || []) {
          if (signal.aborted) throw new Error('Загрузка отменена');
          if (
            dep.dependency_type === 'incompatible' &&
            installed.some((x) => x.enabled !== false && (x.project === dep.project_id || x.version === dep.version_id))
          ) {
            throw new Error(`Конфликт ${version.name} с установленным модом`);
          }
          if (dep.dependency_type !== 'required') continue;
          if (dep.version_id) {
            const depVersion = await json(`${API}/version/${encodeURIComponent(dep.version_id)}`, signal);
            if (!isCompatible(depVersion) && dep.project_id) {
              const fallbackVersions = await this.versions(id, dep.project_id, category, signal);
              const best = pickBestVersion(fallbackVersions, primaryLoader);
              if (best) {
                await visit(best, false, false);
                continue;
              }
            }
            await visit(depVersion, true, false);
          } else if (dep.project_id) {
            const versions = await this.versions(id, dep.project_id, category, signal, category !== 'mods');
            const best = pickBestVersion(versions, primaryLoader);
            if (!best) {
              if (category !== 'mods') {
                this.game.log(`Дополнительная зависимость ${dep.project_id} не найдена для ${category}, пропуск`);
                continue;
              }
              throw new Error('Не найдена совместимая обязательная зависимость ' + dep.project_id);
            }
            await visit(best, false, false);
          } else {
            throw new Error('Зависимость требует ручного импорта: ' + (dep.file_name || 'неизвестный файл'));
          }
        }
        if (installed.some((x) => x.enabled !== false && x.incompatible?.includes(version.project_id))) {
          throw new Error('Конфликт с установленным модом');
        }
        plan.push(version);
      };

      for (const versionId of versionIds) {
        await visit(await json(`${API}/version/${encodeURIComponent(versionId)}`, signal), false, roots.has(versionId));
      }
      for (const version of plan) {
        for (const dep of version.dependencies || []) {
          if (
            dep.dependency_type === 'incompatible' &&
            plan.some((v) => v.project_id === dep.project_id || v.id === dep.version_id)
          ) {
            throw new Error('Конфликт между зависимостями');
          }
        }
      }

      const staged: { src: string; entry: Installed }[] = [];
      for (const version of plan) {
        if (signal.aborted) throw new Error('Загрузка отменена');
        const file = version.files.find((f: any) => f.primary) || version.files[0];
        if (!file?.hashes?.sha512) throw new Error('Modrinth не предоставил SHA-512');
        const name = safeName(file.filename);
        if (!name.endsWith(category === 'mods' ? '.jar' : '.zip')) throw new Error('Неверный формат ресурса');
        if (installed.some((x) => x.category === category && x.file === name && x.project !== version.project_id)) {
          throw new Error('Конфликт имён файлов: ' + name);
        }
        const src = inside(stage, name);
        this.game.set({ phase: 'Загрузка ' + version.name, progress: 0, total: file.size || 0 });
        await download(
          file.url,
          src,
          { algorithm: 'sha512', value: file.hashes.sha512 },
          signal,
          this.game.store.state.settings.downloadLimit,
          (n, total) => this.game.set({ progress: n, total: total || file.size || 0 })
        );
        await zipEntries(src);
        staged.push({
          src,
          entry: {
            project: version.project_id,
            version: version.id,
            file: name,
            category,
            required: (version.dependencies || [])
              .filter((d: any) => d.dependency_type === 'required' && d.project_id)
              .map((d: any) => d.project_id),
            incompatible: (version.dependencies || [])
              .filter((d: any) => d.dependency_type === 'incompatible' && d.project_id)
              .map((d: any) => d.project_id)
          }
        });
      }

      if (signal.aborted) throw new Error('Загрузка отменена');
      const folder = path.join(this.game.folder(p), category);
      await fs.mkdir(folder, { recursive: true });
      const backup = path.join(stage, 'backup');
      await fs.mkdir(backup, { recursive: true });
      const moved: { target: string; backup: string }[] = [];
      const written: string[] = [];

      try {
        const affected = new Set(
          staged.flatMap(({ entry }) => [
            entry.file,
            entry.file + '.disabled',
            ...installed
              .filter((x) => x.project === entry.project && x.category === category)
              .flatMap((x) => [safeName(x.file), safeName(x.file) + '.disabled'])
          ])
        );
        for (const name of affected) {
          const target = inside(folder, name);
          const stat = await fs.lstat(target).catch((e) => {
            if (e.code === 'ENOENT') return null;
            throw e;
          });
          if (stat) {
            if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Недопустимый файл: ' + name);
            const saved = path.join(backup, String(moved.length));
            await safeRename(target, saved);
            moved.push({ target, backup: saved });
          }
        }
        let next = [...installed];
        for (const { src, entry } of staged) {
          const target = inside(folder, entry.file);
          await safeRename(src, target);
          written.push(target);
          next = next.filter((x) => !(x.project === entry.project && x.category === category));
          next.push({ ...entry, enabled: true });
        }
        await this.saveIndex(p, next);
      } catch (e) {
        for (const file of written) await fs.rm(file, { force: true }).catch(() => {});
        for (const b of moved.reverse()) await safeRename(b.backup, b.target).catch(() => {});
        throw e;
      }

      await this.game.store.record(`Modrinth: установлено ${staged.length} файлов в ${p.name}`);
      return staged.map((x) => x.entry.file);
    } catch (e: any) {
      if (signal.aborted) throw new Error('Загрузка отменена');
      throw e;
    } finally {
      try {
        await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
      } finally {
        this.game.controller = undefined;
        this.game.set({ busy: false, phase: signal.aborted ? 'Загрузка отменена' : 'Готов к игре' });
      }
    }
  }

  async list(id: string, category: Category) {
    const p = this.game.store.profile(id);
    const folder = path.join(this.game.folder(p), category);
    await fs.mkdir(folder, { recursive: true });
    const index = await this.index(p);
    const entries = await fs.readdir(folder, { withFileTypes: true });
    return Promise.all(
      entries
        .filter((x) => x.isFile() && /\.(jar|zip)(\.disabled)?$/.test(x.name))
        .map(async (x) => ({
          name: x.name,
          enabled: !x.name.endsWith('.disabled'),
          size: (await fs.stat(path.join(folder, x.name))).size,
          project: index.find((m) => m.file === x.name.replace(/\.disabled$/, ''))?.project
        }))
    );
  }

  async edit(id: string, category: Category, name: string, action: 'toggle' | 'remove') {
    this.game.assertIdle();
    safeName(name);
    if (!/\.(jar|zip)(\.disabled)?$/.test(name)) throw new Error('Недопустимый файл');
    const p = this.game.store.profile(id);
    const folder = path.join(this.game.folder(p), category);
    const target = inside(folder, name);
    if ((await fs.lstat(target)).isSymbolicLink()) throw new Error('Ссылки не поддерживаются');
    const index = await this.liveIndex(p);
    const item = index.find((x) => x.file === name.replace(/\.disabled$/, '') && x.category === category);
    const enabling = action === 'toggle' && name.endsWith('.disabled');
    const dependents =
      item && !enabling
        ? index.filter((x) => x.enabled !== false && x.category === category && x.required?.includes(item.project))
        : [];
    if (dependents.length) {
      throw new Error('Сначала отключите/удалите зависимые моды: ' + dependents.map((x) => x.file).join(', '));
    }
    if (action === 'toggle') {
      await safeRename(target, enabling ? target.slice(0, -9) : target + '.disabled');
      if (item) item.enabled = enabling;
      await this.saveIndex(p, index);
    } else {
      await fs.rm(target);
      await this.saveIndex(p, index.filter((x) => x !== item));
    }
  }

  async import(id: string, category: Category, files: string[]) {
    this.game.assertIdle();
    const p = this.game.store.profile(id);
    const warnings: string[] = [];
    for (const file of files) {
      const name = safeName(path.basename(file));
      if (!name.endsWith(category === 'mods' ? '.jar' : '.zip')) throw new Error('Неверный формат файла');
      const entries = await zipEntries(file);
      if (category === 'mods') {
        const allowed = this.compatibleLoaders(p);
        const fabric = entries.includes('fabric.mod.json');
        const quilt = entries.includes('quilt.mod.json');
        const forge = entries.some((e) => e === 'META-INF/mods.toml' || e === 'mcmod.info');
        const neo = entries.includes('META-INF/neoforge.mods.toml');
        const matched =
          (allowed.includes('fabric') && fabric) ||
          (allowed.includes('quilt') && (fabric || quilt)) ||
          (allowed.includes('forge') && forge) ||
          (allowed.includes('neoforge') && (neo || forge));
        if (!matched) throw new Error(`${name}: не обнаружены метаданные для ${p.loader}`);
        warnings.push(`${name}: зависимости и версия Minecraft при ручном импорте проверяются пользователем`);
      }
      if (category === 'resourcepacks' && !entries.includes('pack.mcmeta')) throw new Error(name + ': отсутствует pack.mcmeta');
      const folder = path.join(this.game.folder(p), category);
      await fs.mkdir(folder, { recursive: true });
      await fs.copyFile(file, path.join(folder, name), fs.constants.COPYFILE_EXCL);
    }
    return warnings;
  }
}
