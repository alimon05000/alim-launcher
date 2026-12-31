import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../electron/store';
import { Game } from '../electron/game';
import { Migrator, inspectInstanceDir } from '../electron/migrator';

test('Migrator inspects Prism and CurseForge instances and copies all selected files without altering source', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lim-migrator-'));
  try {
    // 1. Fake Prism Launcher instance
    const prismInst = path.join(dir, 'PrismInst');
    const prismMc = path.join(prismInst, '.minecraft');
    await fs.mkdir(path.join(prismMc, 'saves', 'SurvivalBase'), { recursive: true });
    await fs.mkdir(path.join(prismMc, 'mods'), { recursive: true });
    await fs.mkdir(path.join(prismMc, 'resourcepacks'), { recursive: true });
    await fs.mkdir(path.join(prismMc, 'shaderpacks'), { recursive: true });
    await fs.mkdir(path.join(prismMc, 'config'), { recursive: true });

    await fs.writeFile(path.join(prismInst, 'instance.cfg'), 'name=My Prism Fabric Pack\n');
    await fs.writeFile(
      path.join(prismInst, 'mmc-pack.json'),
      JSON.stringify({
        components: [
          { uid: 'net.minecraft', version: '1.21.4' },
          { uid: 'net.fabricmc.fabric-loader', version: '0.16.10' }
        ]
      })
    );
    await fs.writeFile(path.join(prismMc, 'saves', 'SurvivalBase', 'level.dat'), Buffer.from('FAKE_LEVEL'));
    await fs.writeFile(path.join(prismMc, 'saves', 'SurvivalBase', 'session.lock'), Buffer.from('LOCK'));
    await fs.writeFile(path.join(prismMc, 'mods', 'sodium.jar'), Buffer.from('JAR_DATA'));
    await fs.writeFile(path.join(prismMc, 'resourcepacks', 'faithful.zip'), Buffer.from('RP_DATA'));
    await fs.writeFile(path.join(prismMc, 'shaderpacks', 'bsl.zip'), Buffer.from('SH_DATA'));
    await fs.writeFile(path.join(prismMc, 'options.txt'), 'renderDistance:12\n');
    await fs.writeFile(path.join(prismMc, 'config', 'sodium.json'), '{"ok":true}');

    const inspected = await inspectInstanceDir(prismInst, 'Prism Launcher');
    assert.ok(inspected);
    assert.equal(inspected.name, 'My Prism Fabric Pack');
    assert.equal(inspected.minecraft, '1.21.4');
    assert.equal(inspected.loader, 'Fabric');
    assert.equal(inspected.loaderVersion, '0.16.10');
    assert.deepEqual(inspected.counts, {
      saves: 1,
      mods: 1,
      resourcepacks: 1,
      shaderpacks: 1,
      hasConfigs: true
    });

    // 2. Fake CurseForge instance
    const cfInst = path.join(dir, 'CFInst');
    await fs.mkdir(path.join(cfInst, 'mods'), { recursive: true });
    await fs.writeFile(
      path.join(cfInst, 'minecraftinstance.json'),
      JSON.stringify({
        name: 'Create Forge Pack',
        baseModLoader: { minecraftVersion: '1.20.1', name: 'forge-47.3.0', forgeVersion: '47.3.0' }
      })
    );
    await fs.writeFile(path.join(cfInst, 'mods', 'create.jar'), Buffer.from('CREATE'));
    const cfInfo = await inspectInstanceDir(cfInst, 'CurseForge');
    assert.ok(cfInfo);
    assert.equal(cfInfo.name, 'Create Forge Pack');
    assert.equal(cfInfo.loader, 'Forge');
    assert.equal(cfInfo.minecraft, '1.20.1');

    // 3. Migrate Prism instance into Lim Launcher
    const launcherDir = path.join(dir, 'launcher');
    const store = new Store(launcherDir);
    await store.load();
    const game = new Game(store);
    const migrator = new Migrator(game);

    const res = await migrator.migrate({
      sourceDir: inspected.dir,
      profileName: 'Перенесённый Fabric',
      minecraft: inspected.minecraft,
      loader: inspected.loader,
      loaderVersion: inspected.loaderVersion,
      include: { saves: true, mods: true, resourcepacks: true, shaderpacks: true, configs: true }
    });

    assert.equal(res.profile.name, 'Перенесённый Fabric');
    assert.equal(res.stats.saves, 1);
    assert.equal(res.stats.mods, 1);
    assert.equal(res.stats.resourcepacks, 1);
    assert.equal(res.stats.shaderpacks, 1);
    assert.ok(res.stats.configs >= 2);

    const dst = game.folder(res.profile);
    assert.equal(await fs.readFile(path.join(dst, 'mods', 'sodium.jar'), 'utf8'), 'JAR_DATA');
    assert.equal(await fs.readFile(path.join(dst, 'saves', 'SurvivalBase', 'level.dat'), 'utf8'), 'FAKE_LEVEL');
    // session.lock must NOT be copied!
    await assert.rejects(fs.access(path.join(dst, 'saves', 'SurvivalBase', 'session.lock')));
    // Source remains completely untouched!
    assert.equal(await fs.readFile(path.join(prismMc, 'mods', 'sodium.jar'), 'utf8'), 'JAR_DATA');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
