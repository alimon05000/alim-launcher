import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { deflateSync, gzipSync } from 'node:zlib';
import { writeUncompressed } from 'prismarine-nbt';
import { Store } from '../electron/store';
import { Game } from '../electron/game';
import { WorldTools } from '../electron/worldTools';

function makeLevelDat(name: string, version: string, spawnX = 0, spawnZ = 0) {
  return gzipSync(
    writeUncompressed(
      {
        type: 'compound',
        name: '',
        value: {
          Data: {
            type: 'compound',
            value: {
              LevelName: { type: 'string', value: name },
              Version: { type: 'compound', value: { Name: { type: 'string', value: version } } },
              SpawnX: { type: 'int', value: spawnX },
              SpawnZ: { type: 'int', value: spawnZ },
              WorldGenSettings: { type: 'compound', value: { seed: { type: 'long', value: [0, 123456] } } }
            }
          }
        }
      } as any,
      'big'
    )
  );
}

function makeChunkNbt(opts: { inhabitedTicks: number; biome: string; blockEntities?: any[] }) {
  return writeUncompressed(
    {
      type: 'compound',
      name: '',
      value: {
        DataVersion: { type: 'int', value: 3953 },
        InhabitedTime: { type: 'long', value: [0, opts.inhabitedTicks] },
        sections: {
          type: 'list',
          value: {
            type: 'compound',
            value: [
              {
                Y: { type: 'byte', value: 4 },
                biomes: {
                  type: 'compound',
                  value: {
                    palette: { type: 'list', value: { type: 'string', value: [`minecraft:${opts.biome}`] } }
                  }
                }
              }
            ]
          }
        },
        block_entities: {
          type: 'list',
          value: {
            type: 'compound',
            value: opts.blockEntities || []
          }
        }
      }
    } as any,
    'big'
  );
}

function buildMca(chunks: { lx: number; lz: number; nbt: Buffer }[]): Buffer {
  const SECTOR = 4096;
  const header = Buffer.alloc(SECTOR * 2);
  const bodyParts: Buffer[] = [];
  let nextSector = 2;

  for (const c of chunks) {
    const idx = (c.lx & 31) + (c.lz & 31) * 32;
    const compressed = deflateSync(c.nbt);
    const frame = Buffer.alloc(5 + compressed.length);
    frame.writeUInt32BE(compressed.length + 1, 0);
    frame.writeUInt8(2, 4); // zlib
    compressed.copy(frame, 5);
    const sectorCount = Math.ceil(frame.length / SECTOR);
    const padded = Buffer.alloc(sectorCount * SECTOR);
    frame.copy(padded, 0);

    header.writeUInt32BE(((nextSector << 8) | sectorCount) >>> 0, idx * 4);
    header.writeUInt32BE(Math.floor(Date.now() / 1000) >>> 0, SECTOR + idx * 4);
    bodyParts.push(padded);
    nextSector += sectorCount;
  }

  return Buffer.concat([header, ...bodyParts]);
}

test('WorldTools analyzes .mca chunks, protects player bases & buffer, ignores LootTable chests, prunes & restores backup', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lim-worldtools-'));
  try {
    const store = new Store(dir);
    await store.load();
    const profile = await store.add({ name: 'WorldTest', minecraft: '1.21.1', loader: 'Vanilla', loaderVersion: '' });
    const game = new Game(store);
    const tools = new WorldTools(game);

    const worldDir = path.join(game.folder(profile), 'saves', 'MySurvival');
    await fs.mkdir(path.join(worldDir, 'region'), { recursive: true });
    await fs.writeFile(path.join(worldDir, 'level.dat'), makeLevelDat('Моё выживание', '1.21.1', 0, 0));

    const mca = buildMca([
      // (0,0): player base with chest + high inhabited time
      {
        lx: 0,
        lz: 0,
        nbt: makeChunkNbt({
          inhabitedTicks: 2400, // 120s
          biome: 'cherry_grove',
          blockEntities: [{ id: { type: 'string', value: 'minecraft:chest' } }]
        })
      },
      // (1,0): adjacent to base -> should become buffer
      {
        lx: 1,
        lz: 0,
        nbt: makeChunkNbt({ inhabitedTicks: 0, biome: 'plains' })
      },
      // (5,5): untouched chunk with natural dungeon LootTable chest -> MUST be prunable!
      {
        lx: 5,
        lz: 5,
        nbt: makeChunkNbt({
          inhabitedTicks: 0,
          biome: 'desert',
          blockEntities: [
            {
              id: { type: 'string', value: 'minecraft:chest' },
              LootTable: { type: 'string', value: 'minecraft:chests/simple_dungeon' }
            }
          ]
        })
      },
      // (10,10): untouched ocean chunk (1s) -> MUST be prunable!
      {
        lx: 10,
        lz: 10,
        nbt: makeChunkNbt({ inhabitedTicks: 20, biome: 'ocean' })
      }
    ]);
    await fs.writeFile(path.join(worldDir, 'region', 'r.0.0.mca'), mca);

    const opts = {
      minSeconds: 30,
      protectBaseBlocks: true,
      protectSpawn: false,
      keepBuffer: true,
      includeNether: false,
      includeEnd: false
    };

    const analysis = await tools.analyze(profile.id, 'MySurvival', opts);
    assert.equal(analysis.totalChunks, 4);
    assert.equal(analysis.keepCount, 1);
    assert.equal(analysis.bufferCount, 1);
    assert.equal(analysis.pruneCount, 2);
    assert.equal(analysis.chunks.find((c) => c.cx === 0 && c.cz === 0)?.status, 'keep');
    assert.equal(analysis.chunks.find((c) => c.cx === 1 && c.cz === 0)?.status, 'buffer');
    assert.equal(analysis.chunks.find((c) => c.cx === 5 && c.cz === 5)?.status, 'prune');
    assert.equal(analysis.chunks.find((c) => c.cx === 10 && c.cz === 10)?.status, 'prune');

    // Prune untouched chunks
    const pruned = await tools.prune(profile.id, 'MySurvival', opts);
    assert.equal(pruned.prunedChunks, 2);
    assert.equal(pruned.keptChunks, 2);

    const after = await tools.analyze(profile.id, 'MySurvival', opts);
    assert.equal(after.totalChunks, 2);
    assert.ok(after.chunks.some((c) => c.cx === 0 && c.cz === 0));
    assert.ok(after.chunks.some((c) => c.cx === 1 && c.cz === 0));

    // Backup exists and restores all 4 original chunks!
    const backups = await tools.listBackups(profile.id);
    assert.equal(backups.length, 1);
    assert.equal(backups[0].id, pruned.backupId);

    await tools.restoreBackup(profile.id, backups[0].id);
    const restored = await tools.analyze(profile.id, 'MySurvival', opts);
    assert.equal(restored.totalChunks, 4);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
