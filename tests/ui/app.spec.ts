import { test, expect, _electron as electron } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { deflateSync, gzipSync } from 'node:zlib';
import { writeUncompressed } from 'prismarine-nbt';
import { Store } from '../../electron/store';
import { Game } from '../../electron/game';
test('real Electron: offline account, instance, tabs, skin edit, settings and restart',async()=>{
 const data=await fs.mkdtemp(path.resolve('work','ui-profile-'));
 const app=await electron.launch({args:['.'],env:{...process.env,ALIM_USER_DATA:data},cwd:process.cwd()});
 const page=await app.firstWindow();const failures:string[]=[];page.on('pageerror',e=>failures.push(e.message));
 await expect(page.getByText('Большой мир.')).toBeVisible();
 await page.screenshot({path:'work/home.png'});
 await page.getByRole('button',{name:/Войти в игру/}).click();
 const nick=page.getByPlaceholder('Например, Lim');await nick.fill('AlimTest');await page.getByRole('button',{name:'Сохранить ник'}).click();await expect(page.getByRole('heading',{name:'AlimTest'})).toBeVisible();
 await page.getByRole('button',{name:'Мои сборки',exact:true}).click();await page.getByRole('button',{name:'Создать сборку',exact:true}).click();
 await page.getByRole('dialog').locator('input').first().fill('UI Test');
 await page.getByRole('dialog').getByRole('button',{name:'Создать сборку',exact:true}).click();await expect(page.getByRole('heading',{name:'UI Test'})).toBeVisible();
 for(const name of ['Игра с друзьями','Моды','Текстуры и шейдеры','Папки игры','Настройки']){await page.getByRole('button',{name,exact:true}).click();await expect(page.locator('.page-title h1')).toBeVisible();}
 await page.getByRole('button',{name:'Редактор скина',exact:true}).click();await expect(page.getByLabel('Пиксельный редактор скина')).toBeVisible();await page.waitForTimeout(1200);const atlas=page.getByLabel('Пиксельный редактор скина');const prior=await atlas.evaluate((c:HTMLCanvasElement)=>c.toDataURL());await atlas.click({position:{x:45,y:45}});await expect.poll(async()=>fs.readFile(path.join(data,'skin.png')).then(b=>b.toString('base64')).catch(()=>''),{timeout:10000}).toBe(await atlas.evaluate((c:HTMLCanvasElement)=>c.toDataURL().split(',')[1]));await page.getByRole('button',{name:'Сохранить',exact:true}).click();const after=await atlas.evaluate((c:HTMLCanvasElement)=>c.toDataURL());expect(after).not.toEqual(prior);await page.getByRole('button',{name:'Отменить',exact:true}).click();expect(await atlas.evaluate((c:HTMLCanvasElement)=>c.toDataURL())).toEqual(prior);await page.screenshot({path:'work/skin.png'});
 await page.getByRole('button',{name:'Настройки',exact:true}).click();await page.getByRole('button',{name:'Сохранить настройки'}).click();await page.screenshot({path:'work/settings.png'});expect(failures).toEqual([]);await app.close();
 const restarted=await electron.launch({args:['.'],env:{...process.env,ALIM_USER_DATA:data},cwd:process.cwd()});const second=await restarted.firstWindow();await expect(second.getByRole('button',{name:/AlimTest/})).toBeVisible();await expect(second.getByRole('heading',{name:'UI Test'})).toBeVisible();await restarted.close();
});
test('maps download and graphics optimization can be applied and restored in the real UI',async()=>{
 const data=await fs.mkdtemp(path.resolve('work','ui-update-')),store=new Store(data);await store.load();const p=await store.add({name:'Adventure',minecraft:'26.3',loader:'Vanilla',loaderVersion:''});
 const app=await electron.launch({args:['.'],env:{...process.env,ALIM_USER_DATA:data},cwd:process.cwd()});try{const page=await app.firstWindow();const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));await page.getByRole('button',{name:'Карты',exact:true}).click();await expect(page.getByRole('heading',{name:'Карты и приключения'})).toBeVisible();await page.getByLabel('Поиск карт').fill('OneBlock');await page.locator('.map-card').filter({has:page.getByRole('heading',{name:'OneBlock',exact:true})}).getByRole('button',{name:'Скачать в сборку'}).click();await expect(page.getByRole('alert')).toContainText('Карта установлена',{timeout:60000});await page.getByRole('button',{name:/Мои миры/}).click();await expect(page.locator('.file-list')).toContainText('OneBlock');await page.screenshot({path:'work/update-1.1/maps-ui.png'});await page.getByRole('button',{name:'Оптимизация',exact:true}).click();await expect(page.getByRole('heading',{name:'Больше кадров. Меньше ожидания.'})).toBeVisible();await page.getByLabel('Добавить совместимые моды оптимизации').uncheck();await page.getByRole('button',{name:'Применить оптимизацию'}).click();await expect(page.getByRole('button',{name:'Вернуть прежние настройки'})).toBeEnabled();const options=path.join(store.state.settings.root,'profiles',p.id,'options.txt');await expect.poll(()=>fs.readFile(options,'utf8')).toContain('renderDistance:9');await page.screenshot({path:'work/update-1.1/optimization-ui.png'});await page.getByRole('button',{name:'Вернуть прежние настройки'}).click();await expect(page.getByRole('button',{name:'Вернуть прежние настройки'})).toBeDisabled();assertNoErrors(errors);}finally{await app.close();}
});
function assertNoErrors(errors:string[]){expect(errors).toEqual([]);}

test('v2.0 features: 2D->3D seed map, Anvil chunk pruner, migrator dialog, and P2P voice/handoff/skins UI', async () => {
  const data = await fs.mkdtemp(path.resolve('work', 'ui-v2-'));
  const store = new Store(data);
  await store.load();
  store.state.account = { name: 'LimHero', uuid: '11111111111111111111111111111111' };
  const p = await store.add({ name: 'Survival 1.21', minecraft: '1.21.4', loader: 'Fabric', loaderVersion: '0.16.10' });
  const game = new Game(store);

  // Create a synthetic world with base + untouched chunks for live 3D map, chunk pruner, and P2P world handoff!
  const worldDir = path.join(game.folder(p), 'saves', 'EmeraldValley');
  await fs.mkdir(path.join(worldDir, 'region'), { recursive: true });
  const levelDat = gzipSync(writeUncompressed({
    type: 'compound', name: '', value: {
      Data: {
        type: 'compound', value: {
          LevelName: { type: 'string', value: 'Emerald Valley' },
          Version: { type: 'compound', value: { Name: { type: 'string', value: '1.21.4' } } },
          SpawnX: { type: 'int', value: 0 }, SpawnZ: { type: 'int', value: 0 },
          WorldGenSettings: { type: 'compound', value: { seed: { type: 'long', value: [0, 888444] } } }
        }
      }
    }
  } as any, 'big'));
  await fs.writeFile(path.join(worldDir, 'level.dat'), levelDat);

  const SECTOR = 4096;
  const header = Buffer.alloc(SECTOR * 2);
  const parts: Buffer[] = [];
  let sec = 2;
  const addChunk = (lx: number, lz: number, ticks: number, biome: string) => {
    const nbt = writeUncompressed({
      type: 'compound', name: '', value: {
        DataVersion: { type: 'int', value: 3953 },
        InhabitedTime: { type: 'long', value: [0, ticks] },
        sections: { type: 'list', value: { type: 'compound', value: [{ Y: { type: 'byte', value: 4 }, biomes: { type: 'compound', value: { palette: { type: 'list', value: { type: 'string', value: [`minecraft:${biome}`] } } } } }] } }
      }
    } as any, 'big');
    const comp = deflateSync(nbt);
    const frame = Buffer.alloc(5 + comp.length);
    frame.writeUInt32BE(comp.length + 1, 0);
    frame.writeUInt8(2, 4);
    comp.copy(frame, 5);
    const cnt = Math.ceil(frame.length / SECTOR);
    const padded = Buffer.alloc(cnt * SECTOR);
    frame.copy(padded, 0);
    const idx = lx + lz * 32;
    header.writeUInt32BE(((sec << 8) | cnt) >>> 0, idx * 4);
    parts.push(padded);
    sec += cnt;
  };
  addChunk(0, 0, 3600, 'cherry_grove');
  addChunk(1, 0, 0, 'plains');
  addChunk(4, 4, 0, 'desert');
  addChunk(6, 6, 10, 'ocean');
  await fs.writeFile(path.join(worldDir, 'region', 'r.0.0.mca'), Buffer.concat([header, ...parts]));

  const app = await electron.launch({ args: ['.'], env: { ...process.env, ALIM_USER_DATA: data }, cwd: process.cwd() });
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));

    // 1. Migrator modal on "Мои сборки"
    await page.getByRole('button', { name: 'Мои сборки', exact: true }).click();
    await page.getByRole('button', { name: 'Перенести с другого лаунчера' }).click();
    await expect(page.getByRole('heading', { name: 'Перенести сборку в Lim Launcher' })).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Закрыть' }).click();

    // 2. Seed Explorer + 2D->3D Map + Chunk Pruner on "Карты"
    await page.getByRole('button', { name: 'Карты', exact: true }).click();
    await page.getByRole('button', { name: /Сиды и 3D-карта/ }).click();
    await expect(page.getByLabel('Интерактивная 2D/3D карта сида и мира')).toBeVisible();
    await page.getByRole('button', { name: '3D', exact: true }).click();
    await expect(page.getByText(/3D РЕЛЬЕФ/)).toBeVisible();

    await page.getByRole('button', { name: /Обновление чанков/ }).first().click();
    await expect(page.getByRole('heading', { name: 'Очистка нетронутых чанков' })).toBeVisible();
    await expect(page.getByText(/4 чанков/)).toBeVisible({ timeout: 10000 });

    // 3. Multiplayer P2P Room + Voice Chat Settings + World Handoff + Synced Skins
    await page.getByRole('button', { name: 'Игра с друзьями', exact: true }).click();
    await page.getByRole('button', { name: 'Создать комнату' }).click();
    await expect(page.getByText(/LIM-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/)).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('Синхронизация скинов друзей включена автоматически')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Передать мир другу' })).toBeVisible();
    await page.getByRole('button', { name: 'Настройки голоса' }).click();
    await expect(page.getByText('Шумоподавление (убирает клавиатуру и шум)')).toBeVisible();
    await page.getByRole('button', { name: 'Закрыть комнату' }).click();
    await expect(page.getByRole('button', { name: 'Создать комнату' })).toBeVisible();

    assertNoErrors(errors);
  } finally {
    await app.close();
  }
});
