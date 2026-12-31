import fs from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, inflateSync } from 'node:zlib';
import { parseUncompressed, simplify } from 'prismarine-nbt';
import type { Game } from './game';
import { inside, safeName } from './security';
import { safeRename } from './network';

const SECTOR_BYTES = 4096;
const PLAYER_BLOCK_ENTITIES = new Set([
  'chest', 'trapped_chest', 'furnace', 'blast_furnace', 'smoker', 'barrel', 'shulker_box',
  'ender_chest', 'beacon', 'anvil', 'enchanting_table', 'bed', 'sign', 'hanging_sign',
  'lectern', 'brewing_stand', 'jukebox', 'hopper', 'dropper', 'dispenser', 'crafter',
  'campfire', 'soul_campfire', 'composter', 'chiseled_bookshelf', 'calibrated_sculk_sensor'
]);

const BIOME_COLORS: Record<string, string> = {
  ocean: '#1a5f7a', deep_ocean: '#11445c', warm_ocean: '#2596a8', frozen_ocean: '#8cb8cc',
  river: '#267996', beach: '#e0d29c', snowy_beach: '#dde6eb', stony_shore: '#8d9699',
  plains: '#67a84f', sunflower_plains: '#77b854', meadow: '#5ea663',
  forest: '#3e8544', flower_forest: '#4b9454', birch_forest: '#5f9e53', dark_forest: '#295732',
  cherry_grove: '#e48bb3', taiga: '#3d6e58', old_growth_pine_taiga: '#375c47', snowy_taiga: '#7ea69d',
  jungle: '#2c8a35', sparse_jungle: '#429642', bamboo_jungle: '#38993b',
  swamp: '#4c6642', mangrove_swamp: '#3f5c43',
  savanna: '#a89f4c', savanna_plateau: '#998e46',
  desert: '#dec478', badlands: '#c96f3c', eroded_badlands: '#d97b45', wooded_badlands: '#b56c3b',
  snowy_plains: '#dce8ed', ice_spikes: '#9ed8eb',
  windswept_hills: '#6d826e', stony_peaks: '#8a9196', jagged_peaks: '#cbd6db', frozen_peaks: '#b8d7e3', snowy_slopes: '#d4e5ec',
  mushroom_fields: '#8c6d84', lush_caves: '#4ea35d', deep_dark: '#14262e',
  nether_wastes: '#8a3530', crimson_forest: '#a82c3a', warped_forest: '#237874', soul_sand_valley: '#4a3d38', basalt_deltas: '#47454d',
  the_end: '#d6d49c'
};

export interface PruneOptions {
  minSeconds: number;
  protectBaseBlocks: boolean;
  protectSpawn: boolean;
  keepBuffer: boolean;
  includeNether: boolean;
  includeEnd: boolean;
}

export interface ChunkCell {
  cx: number;
  cz: number;
  dim: 'overworld' | 'nether' | 'end';
  status: 'keep' | 'buffer' | 'prune';
  inhabitedSec: number;
  hasBase: boolean;
  height: number;
  biome: string;
  color: string;
  bytes: number;
}

export interface WorldAnalysis {
  folder: string;
  name: string;
  version: string;
  seed: string;
  spawnX: number;
  spawnZ: number;
  totalChunks: number;
  keepCount: number;
  bufferCount: number;
  pruneCount: number;
  totalBytes: number;
  reclaimBytes: number;
  chunks: ChunkCell[];
}

export interface BackupEntry {
  id: string;
  worldName: string;
  folder: string;
  createdAt: string;
  prunedChunks: number;
  sizeBytes: number;
}

function nbtLongToBigInt(val: any): bigint {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') return BigInt(Math.trunc(val));
  if (Array.isArray(val) && val.length === 2) {
    const hi = BigInt(val[0] | 0);
    const lo = BigInt(val[1] >>> 0);
    return (hi << 32n) | lo;
  }
  return 0n;
}

function nbtLongToNumber(val: any): number {
  const b = nbtLongToBigInt(val);
  if (b > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
  if (b < BigInt(Number.MIN_SAFE_INTEGER)) return Number.MIN_SAFE_INTEGER;
  return Number(b);
}

function cleanId(raw: any): string {
  return String(raw || '').replace(/^minecraft:/, '').toLowerCase();
}

function biomeColor(biome: string, height: number): string {
  if (BIOME_COLORS[biome]) return BIOME_COLORS[biome];
  if (biome.includes('snow') || biome.includes('ice') || biome.includes('frozen')) return '#cfe2eb';
  if (biome.includes('ocean') || biome.includes('river')) return '#1c6d8c';
  if (biome.includes('desert') || biome.includes('beach')) return '#dec478';
  if (biome.includes('cherry')) return '#e48bb3';
  if (biome.includes('forest') || biome.includes('jungle')) return '#3b8244';
  if (biome.includes('peak') || biome.includes('mountain') || biome.includes('hill')) return '#8d9699';
  if (height < 62) return '#1a5f7a';
  if (height > 125) return '#cbd6db';
  return '#5fa354';
}

function extractHeightAndBiome(root: any): { height: number; biome: string } {
  const level = root.Level || root;
  let biome = 'plains';
  let height = 68;

  // Modern 1.18+ sections biome palette
  const sections = Array.isArray(level.sections) ? level.sections : [];
  for (let i = sections.length - 1; i >= 0; i--) {
    const pal = sections[i]?.biomes?.palette;
    if (Array.isArray(pal) && pal.length) {
      biome = cleanId(pal[0]);
      break;
    }
  }

  // Decode average surface height from Heightmaps.WORLD_SURFACE or MOTION_BLOCKING (9-bit packed longs in MC 1.16+)
  const hm = level.Heightmaps?.MOTION_BLOCKING || level.Heightmaps?.WORLD_SURFACE;
  if (Array.isArray(hm) && hm.length >= 36) {
    const minY = typeof level.yPos === 'number' ? level.yPos * 16 : -64;
    let sum = 0;
    let cnt = 0;
    for (let i = 0; i < Math.min(hm.length, 37); i++) {
      const v = nbtLongToBigInt(hm[i]);
      const low9 = Number(v & 0x1ffn);
      const mid9 = Number((v >> 27n) & 0x1ffn);
      if (low9 > 0 && low9 < 384) { sum += minY + low9; cnt++; }
      if (mid9 > 0 && mid9 < 384) { sum += minY + mid9; cnt++; }
    }
    if (cnt > 0) height = Math.round(sum / cnt);
  }
  return { height, biome };
}

function hasPlayerBlockEntity(root: any): boolean {
  const level = root.Level || root;
  const list = Array.isArray(level.block_entities)
    ? level.block_entities
    : Array.isArray(level.TileEntities)
      ? level.TileEntities
      : [];
  for (const be of list) {
    if (!be || typeof be !== 'object') continue;
    // Unopened dungeon/village/mineshaft chests have a LootTable tag — don't mistake them for player bases!
    if (be.LootTable) continue;
    const id = cleanId(be.id);
    if (PLAYER_BLOCK_ENTITIES.has(id) || id.endsWith('_bed') || id.endsWith('_sign') || id.endsWith('_shulker_box')) {
      return true;
    }
  }
  return false;
}

export async function readWorldMeta(worldDir: string) {
  const compressed = await fs.readFile(inside(worldDir, 'level.dat'));
  const raw = compressed[0] === 0x1f ? gunzipSync(compressed, { maxOutputLength: 16 * 1024 ** 2 }) : compressed;
  const data = (simplify(parseUncompressed(raw, 'big')) as any).Data || {};
  const seedRaw = data.WorldGenSettings?.seed ?? data.RandomSeed ?? 0;
  const seed = nbtLongToBigInt(seedRaw).toString();
  const spawnX = Number(data.SpawnX ?? 0);
  const spawnZ = Number(data.SpawnZ ?? 0);
  const playerPos = Array.isArray(data.Player?.Pos) ? data.Player.Pos : null;
  const playerX = playerPos ? Number(playerPos[0]) : spawnX;
  const playerZ = playerPos ? Number(playerPos[2]) : spawnZ;
  return {
    name: String(data.LevelName || path.basename(worldDir)).slice(0, 120),
    version: String(data.Version?.Name || ''),
    seed,
    spawnX,
    spawnZ,
    playerX,
    playerZ
  };
}

interface RawChunkMeta {
  cx: number;
  cz: number;
  lx: number;
  lz: number;
  dim: 'overworld' | 'nether' | 'end';
  regionFile: string;
  inhabitedSec: number;
  hasBase: boolean;
  height: number;
  biome: string;
  bytes: number;
}

async function scanDimensionRegions(
  regionDir: string,
  dim: 'overworld' | 'nether' | 'end'
): Promise<RawChunkMeta[]> {
  let entries;
  try {
    entries = await fs.readdir(regionDir, { withFileTypes: true });
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const chunks: RawChunkMeta[] = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const m = /^r\.(-?\d+)\.(-?\d+)\.mca$/.exec(entry.name);
    if (!m) continue;
    const rx = Number(m[1]);
    const rz = Number(m[2]);
    const fullPath = path.join(regionDir, entry.name);
    const buf = await fs.readFile(fullPath);
    if (buf.length < SECTOR_BYTES * 2) continue;

    for (let idx = 0; idx < 1024; idx++) {
      const loc = buf.readUInt32BE(idx * 4);
      const sectorOffset = loc >>> 8;
      const sectorCount = loc & 0xff;
      if (sectorOffset < 2 || sectorCount === 0) continue;
      const byteOff = sectorOffset * SECTOR_BYTES;
      if (byteOff + 5 > buf.length) continue;

      const length = buf.readUInt32BE(byteOff);
      const compType = buf.readUInt8(byteOff + 4);
      if (length <= 1 || byteOff + 4 + length > buf.length) continue;

      const payload = buf.subarray(byteOff + 5, byteOff + 4 + length);
      let inhabitedSec = 0;
      let hasBase = false;
      let height = 68;
      let biome = dim === 'nether' ? 'nether_wastes' : dim === 'end' ? 'the_end' : 'plains';

      try {
        let uncompressed: Buffer | null = null;
        if (compType === 1) uncompressed = gunzipSync(payload, { maxOutputLength: 8 * 1024 ** 2 });
        else if (compType === 2) uncompressed = inflateSync(payload, { maxOutputLength: 8 * 1024 ** 2 });
        else if (compType === 3) uncompressed = payload;

        if (uncompressed) {
          const parsed = simplify(parseUncompressed(uncompressed, 'big')) as any;
          const level = parsed.Level || parsed;
          const ticks = Math.max(0, nbtLongToNumber(level.InhabitedTime ?? 0));
          inhabitedSec = Math.round(ticks / 20);
          hasBase = hasPlayerBlockEntity(parsed);
          const hb = extractHeightAndBiome(parsed);
          height = hb.height;
          if (hb.biome) biome = hb.biome;
        } else {
          // Unknown compression (e.g. LZ4): protect conservatively so we never delete unrecognized chunks!
          inhabitedSec = 999999;
        }
      } catch {
        // Conservatively protect unreadable chunks
        inhabitedSec = 999999;
      }

      const lx = idx & 31;
      const lz = idx >> 5;
      chunks.push({
        cx: rx * 32 + lx,
        cz: rz * 32 + lz,
        lx,
        lz,
        dim,
        regionFile: entry.name,
        inhabitedSec,
        hasBase,
        height,
        biome,
        bytes: sectorCount * SECTOR_BYTES
      });
    }
  }
  return chunks;
}

// Rewrites an .mca region file keeping ONLY chunk indices in `keepIndices`, compacting into clean 4096-byte sectors.
export async function rewriteRegionFile(mcaPath: string, keepIndices: Set<number>): Promise<{ deletedFile: boolean; freedBytes: number }> {
  const buf = await fs.readFile(mcaPath);
  if (buf.length < SECTOR_BYTES * 2) return { deletedFile: false, freedBytes: 0 };

  const keptSectors: { idx: number; timestamp: number; data: Buffer }[] = [];
  for (let idx = 0; idx < 1024; idx++) {
    if (!keepIndices.has(idx)) continue;
    const loc = buf.readUInt32BE(idx * 4);
    const sectorOffset = loc >>> 8;
    const sectorCount = loc & 0xff;
    if (sectorOffset < 2 || sectorCount === 0) continue;
    const byteOff = sectorOffset * SECTOR_BYTES;
    const byteLen = sectorCount * SECTOR_BYTES;
    if (byteOff + byteLen > buf.length) continue;
    const timestamp = buf.readUInt32BE(SECTOR_BYTES + idx * 4);
    keptSectors.push({ idx, timestamp, data: buf.subarray(byteOff, byteOff + byteLen) });
  }

  if (keptSectors.length === 0) {
    await fs.rm(mcaPath, { force: true });
    return { deletedFile: true, freedBytes: buf.length };
  }

  const header = Buffer.alloc(SECTOR_BYTES * 2);
  let nextSector = 2;
  const parts: Buffer[] = [header];
  for (const item of keptSectors) {
    const sectors = Math.ceil(item.data.length / SECTOR_BYTES);
    header.writeUInt32BE(((nextSector << 8) | (sectors & 0xff)) >>> 0, item.idx * 4);
    header.writeUInt32BE(item.timestamp >>> 0, SECTOR_BYTES + item.idx * 4);
    parts.push(item.data);
    nextSector += sectors;
  }

  const nextBuf = Buffer.concat(parts);
  const tmpPath = mcaPath + '.lim.tmp';
  await fs.writeFile(tmpPath, nextBuf);
  await safeRename(tmpPath, mcaPath);
  return { deletedFile: false, freedBytes: Math.max(0, buf.length - nextBuf.length) };
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(full);
    else if (e.isFile()) total += (await fs.stat(full).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

export class WorldTools {
  constructor(public game: Game) {}

  private worldDir(profileId: string, worldFolder: string) {
    const p = this.game.store.profile(profileId);
    return inside(this.game.folder(p), 'saves', safeName(worldFolder));
  }

  private backupsRoot(profileId: string) {
    const p = this.game.store.profile(profileId);
    return inside(this.game.folder(p), 'saves', '.lim-backups');
  }

  async analyze(profileId: string, worldFolder: string, options: PruneOptions): Promise<WorldAnalysis> {
    const dir = this.worldDir(profileId, worldFolder);
    const meta = await readWorldMeta(dir);
    const spawnCx = Math.floor(meta.spawnX / 16);
    const spawnCz = Math.floor(meta.spawnZ / 16);
    const playerCx = Math.floor(meta.playerX / 16);
    const playerCz = Math.floor(meta.playerZ / 16);

    const raw: RawChunkMeta[] = [
      ...(await scanDimensionRegions(path.join(dir, 'region'), 'overworld')),
      ...(options.includeNether ? await scanDimensionRegions(path.join(dir, 'DIM-1', 'region'), 'nether') : []),
      ...(options.includeEnd ? await scanDimensionRegions(path.join(dir, 'DIM1', 'region'), 'end') : [])
    ];

    const keepKeys = new Set<string>();
    const keyOf = (dim: string, cx: number, cz: number) => `${dim}:${cx},${cz}`;

    for (const c of raw) {
      const nearSpawn =
        options.protectSpawn &&
        c.dim === 'overworld' &&
        ((Math.abs(c.cx - spawnCx) <= 2 && Math.abs(c.cz - spawnCz) <= 2) ||
          (Math.abs(c.cx - playerCx) <= 1 && Math.abs(c.cz - playerCz) <= 1));
      const keep =
        c.inhabitedSec >= options.minSeconds ||
        (options.protectBaseBlocks && c.hasBase) ||
        nearSpawn;
      if (keep) keepKeys.add(keyOf(c.dim, c.cx, c.cz));
    }

    const bufferKeys = new Set<string>();
    if (options.keepBuffer) {
      for (const c of raw) {
        const k = keyOf(c.dim, c.cx, c.cz);
        if (keepKeys.has(k)) continue;
        let adjacent = false;
        for (let dx = -1; dx <= 1 && !adjacent; dx++) {
          for (let dz = -1; dz <= 1 && !adjacent; dz++) {
            if (dx === 0 && dz === 0) continue;
            if (keepKeys.has(keyOf(c.dim, c.cx + dx, c.cz + dz))) adjacent = true;
          }
        }
        if (adjacent) bufferKeys.add(k);
      }
    }

    let keepCount = 0;
    let bufferCount = 0;
    let pruneCount = 0;
    let totalBytes = 0;
    let reclaimBytes = 0;

    const cells: ChunkCell[] = raw.map((c) => {
      const k = keyOf(c.dim, c.cx, c.cz);
      const status: 'keep' | 'buffer' | 'prune' = keepKeys.has(k) ? 'keep' : bufferKeys.has(k) ? 'buffer' : 'prune';
      totalBytes += c.bytes;
      if (status === 'keep') keepCount++;
      else if (status === 'buffer') bufferCount++;
      else {
        pruneCount++;
        reclaimBytes += c.bytes;
      }
      return {
        cx: c.cx,
        cz: c.cz,
        dim: c.dim,
        status,
        inhabitedSec: c.inhabitedSec,
        hasBase: c.hasBase,
        height: c.height,
        biome: c.biome,
        color: biomeColor(c.biome, c.height),
        bytes: c.bytes
      };
    });

    return {
      folder: safeName(worldFolder),
      name: meta.name,
      version: meta.version,
      seed: meta.seed,
      spawnX: meta.spawnX,
      spawnZ: meta.spawnZ,
      totalChunks: cells.length,
      keepCount,
      bufferCount,
      pruneCount,
      totalBytes,
      reclaimBytes,
      chunks: cells
    };
  }

  async prune(profileId: string, worldFolder: string, options: PruneOptions) {
    this.game.assertIdle();
    const dir = this.worldDir(profileId, worldFolder);
    const analysis = await this.analyze(profileId, worldFolder, options);
    if (analysis.pruneCount === 0) {
      throw new Error('Нет нетронутых чанков для очистки по выбранным фильтрам');
    }

    // Create full automatic backup BEFORE modifying any chunk!
    const backupId = `${safeName(worldFolder)}-${Date.now()}`;
    const backupsRoot = this.backupsRoot(profileId);
    const backupDir = inside(backupsRoot, safeName(backupId));
    await fs.mkdir(backupsRoot, { recursive: true });
    await fs.cp(dir, backupDir, {
      recursive: true,
      filter: (src) => path.basename(src) !== 'session.lock'
    });
    const backupSize = await dirSize(backupDir);
    await fs.writeFile(
      inside(backupDir, '.lim-backup.json'),
      JSON.stringify({
        id: backupId,
        worldName: analysis.name,
        folder: analysis.folder,
        createdAt: new Date().toISOString(),
        prunedChunks: analysis.pruneCount,
        sizeBytes: backupSize
      }, null, 2)
    );

    // Group kept chunk indices by (dimension, regionFile)
    const keepByRegion = new Map<string, Set<number>>();
    const allRegions = new Set<string>();
    for (const c of analysis.chunks) {
      const rx = Math.floor(c.cx / 32);
      const rz = Math.floor(c.cz / 32);
      const lx = ((c.cx % 32) + 32) % 32;
      const lz = ((c.cz % 32) + 32) % 32;
      const idx = lx + lz * 32;
      const regKey = `${c.dim}|r.${rx}.${rz}.mca`;
      allRegions.add(regKey);
      if (c.status !== 'prune') {
        if (!keepByRegion.has(regKey)) keepByRegion.set(regKey, new Set());
        keepByRegion.get(regKey)!.add(idx);
      }
    }

    let freedBytes = 0;
    const dimSubdirs: Record<'overworld' | 'nether' | 'end', string> = {
      overworld: '',
      nether: 'DIM-1',
      end: 'DIM1'
    };

    for (const regKey of allRegions) {
      const [dim, fileName] = regKey.split('|') as ['overworld' | 'nether' | 'end', string];
      const keepSet = keepByRegion.get(regKey) || new Set<number>();
      const base = dimSubdirs[dim] ? path.join(dir, dimSubdirs[dim]) : dir;
      // Rewrite region/, entities/, and poi/ consistently so Minecraft cleanly regenerates everything!
      for (const sub of ['region', 'entities', 'poi']) {
        const target = path.join(base, sub, fileName);
        const exists = await fs.access(target).then(() => true, () => false);
        if (!exists) continue;
        const res = await rewriteRegionFile(target, keepSet);
        freedBytes += res.freedBytes;
      }
    }

    await this.game.store.record(`Обновление мира «${analysis.name}»: очищено ${analysis.pruneCount} нетронутых чанков`);
    this.game.log(`Мир «${analysis.name}»: сохранено ${analysis.keepCount + analysis.bufferCount} чанков, очищено ${analysis.pruneCount} (резервная копия: ${backupId})`);
    return {
      backupId,
      worldName: analysis.name,
      keptChunks: analysis.keepCount + analysis.bufferCount,
      prunedChunks: analysis.pruneCount,
      freedBytes
    };
  }

  async listBackups(profileId: string): Promise<BackupEntry[]> {
    const root = this.backupsRoot(profileId);
    const dirs = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    const list: BackupEntry[] = [];
    for (const d of dirs) {
      if (!d.isDirectory() || d.isSymbolicLink()) continue;
      try {
        const meta = JSON.parse(await fs.readFile(inside(root, safeName(d.name), '.lim-backup.json'), 'utf8'));
        list.push(meta);
      } catch {
        /* ignore non-backup dirs */
      }
    }
    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async restoreBackup(profileId: string, backupId: string) {
    this.game.assertIdle();
    const root = this.backupsRoot(profileId);
    const backupDir = inside(root, safeName(backupId));
    const meta = JSON.parse(await fs.readFile(inside(backupDir, '.lim-backup.json'), 'utf8')) as BackupEntry;
    const p = this.game.store.profile(profileId);
    const target = inside(this.game.folder(p), 'saves', safeName(meta.folder));
    const stage = inside(this.game.folder(p), 'saves', `.restore-${Date.now()}`);
    await fs.cp(backupDir, stage, {
      recursive: true,
      filter: (src) => path.basename(src) !== '.lim-backup.json'
    });
    await fs.rm(target, { recursive: true, force: true });
    await safeRename(stage, target);
    await this.game.store.record(`Восстановлен мир из резервной копии: ${meta.worldName}`);
    return meta;
  }
}
