import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { gzipSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { writeUncompressed } from 'prismarine-nbt';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const DHT: any = require('hyperdht');
import {
  FrameParser,
  Multiplayer,
  encodeFrame,
  generateRoomCode,
  normalizeRoomCode,
  parseLanAnnouncement
} from '../electron/multiplayer';
import { Store } from '../electron/store';
import { Game } from '../electron/game';
import { Content } from '../electron/content';
import { Skins } from '../electron/skins';
import { encodeImaAdpcm, decodeImaAdpcm } from '../src/voiceEngine';

function makeSkinPng(r: number, g: number, b: number): Buffer {
  const png = new PNG({ width: 64, height: 64 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

function makeTestLevelDat(name: string) {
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
              Version: { type: 'compound', value: { Name: { type: 'string', value: '1.21.1' } } }
            }
          }
        }
      } as any,
      'big'
    )
  );
}

test('IMA-ADPCM voice codec round-trips speech waveforms accurately with 4x compression', () => {
  const n = 480;
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 18000);
  }
  const encoded = encodeImaAdpcm(pcm);
  assert.equal(encoded.length, 4 + Math.ceil((n - 1) / 2)); // 244 bytes vs 960 bytes PCM16
  const decoded = decodeImaAdpcm(encoded, n);
  assert.equal(decoded.length, n);
  let errSum = 0;
  for (let i = 0; i < n; i++) errSum += Math.abs(decoded[i] - pcm[i] / 32768);
  assert.ok(errSum / n < 0.04, `Average ADPCM distortion too high: ${errSum / n}`);
});

test('room codes generate, normalize, and reject invalid formats', () => {
  const code = generateRoomCode();
  assert.match(code, /^LIM-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(normalizeRoomCode(code.toLowerCase().replace(/-/g, ' ')), code);
  assert.equal(normalizeRoomCode(code.slice(4).replace(/-/g, '')), code);
  assert.throws(() => normalizeRoomCode('SHORT'));
  assert.throws(() => normalizeRoomCode('LIM-0000-1111-OOOO'));
});

test('FrameParser reassembles fragmented frames and rejects oversized payloads', () => {
  const parser = new FrameParser();
  const f1 = encodeFrame(5, 42, Buffer.from('hello minecraft'));
  const f2 = encodeFrame(6, 42);
  const combined = Buffer.concat([f1, f2]);
  const frames: { type: number; connId: number; text: string }[] = [];
  for (let i = 0; i < combined.length; i += 3) {
    parser.push(combined.subarray(i, i + 3), (type, connId, payload) => {
      frames.push({ type, connId, text: payload.toString('utf8') });
    });
  }
  assert.deepEqual(frames, [
    { type: 5, connId: 42, text: 'hello minecraft' },
    { type: 6, connId: 42, text: '' }
  ]);

  const bad = Buffer.alloc(9);
  bad.writeUInt8(5, 0);
  bad.writeUInt32BE(1, 1);
  bad.writeUInt32BE(999_999, 5);
  assert.throws(() => parser.push(bad, () => {}), /Превышен размер/);
});

test('parseLanAnnouncement parses Minecraft LAN broadcasts and ignores Lim self-broadcasts', () => {
  assert.deepEqual(parseLanAnnouncement('[MOTD]Alim - Новый мир[/MOTD][AD]54321[/AD]'), {
    motd: 'Alim - Новый мир',
    port: 54321
  });
  assert.equal(parseLanAnnouncement('[MOTD]Lim · Мир друга[/MOTD][AD]49123[/AD]'), null);
  assert.equal(parseLanAnnouncement('invalid packet'), null);
});

test('Multiplayer P2P tunnels multiple TCP connections end-to-end with encryption', async () => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lim-mp-'));
  const hostDir = path.join(baseDir, 'host');
  const clientDir = path.join(baseDir, 'client');

  // Spin up an isolated local DHT bootstrapper for deterministic CI testing.
  const bootPort = 41000 + Math.floor(Math.random() * 10000);
  const bootstrapNode = DHT.bootstrapper(bootPort, '127.0.0.1');
  await bootstrapNode.ready();
  const bootstrap = [{ host: '127.0.0.1', port: bootPort }];
  const seedNode = new DHT({ bootstrap, ephemeral: false });
  await seedNode.ready();

  // Mock local Minecraft LAN TCP server
  const mcServer = net.createServer((sock) => {
    sock.on('data', (chunk) => {
      sock.write(chunk);
    });
  });
  await new Promise<void>((resolve) => mcServer.listen(0, '127.0.0.1', () => resolve()));
  const mcPort = (mcServer.address() as net.AddressInfo).port;

  const hostStore = new Store(hostDir);
  const clientStore = new Store(clientDir);
  await Promise.all([hostStore.load(), clientStore.load()]);
  hostStore.state.account = { name: 'HostPlayer', uuid: '11111111111111111111111111111111' };
  clientStore.state.account = { name: 'FriendPlayer', uuid: '22222222222222222222222222222222' };
  const hostProfile = await hostStore.add({ name: 'HostPack', minecraft: '1.21.1', loader: 'Fabric', loaderVersion: '0.16.10' });
  const clientProfile = await clientStore.add({ name: 'FriendPack', minecraft: '1.21.1', loader: 'Fabric', loaderVersion: '0.16.10' });

  // Give both Host and Friend unique custom 64x64 skins!
  const hostSkinPng = makeSkinPng(20, 220, 150);
  const friendSkinPng = makeSkinPng(230, 80, 140);
  await fs.writeFile(path.join(hostDir, 'skin.png'), hostSkinPng);
  await fs.writeFile(path.join(hostDir, 'skin-model.json'), JSON.stringify({ model: 'default' }));
  await fs.writeFile(path.join(clientDir, 'skin.png'), friendSkinPng);
  await fs.writeFile(path.join(clientDir, 'skin-model.json'), JSON.stringify({ model: 'slim' }));

  const hostGame = new Game(hostStore);
  const clientGame = new Game(clientStore);
  const hostSkins = new Skins(hostGame, new Content(hostGame));
  const clientSkins = new Skins(clientGame, new Content(clientGame));
  const hostMp = new Multiplayer(hostGame, hostSkins);
  const clientMp = new Multiplayer(clientGame, clientSkins);

  // Create a real saved world on Host for World Handoff test
  const hostWorldDir = path.join(hostGame.folder(hostProfile), 'saves', 'CoopKingdom');
  await fs.mkdir(path.join(hostWorldDir, 'region'), { recursive: true });
  await fs.writeFile(path.join(hostWorldDir, 'level.dat'), makeTestLevelDat('Coop Kingdom'));
  await fs.writeFile(path.join(hostWorldDir, 'region', 'r.0.0.mca'), Buffer.alloc(16384, 0x2a));
  await fs.writeFile(path.join(hostWorldDir, 'session.lock'), Buffer.from('LOCKED'));

  const waitUntil = async (cond: () => boolean, label: string, timeoutMs = 8000) => {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${label}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  };

  try {
    const hosted = await hostMp.host(mcPort, undefined, { bootstrap });
    assert.equal(hosted.status, 'online');
    assert.ok(hosted.code);
    assert.equal(hosted.hostPort, mcPort);

    const joined = await clientMp.join(hosted.code, { bootstrap });
    assert.equal(joined.status, 'connected');
    assert.equal(joined.hostName, 'HostPlayer');
    assert.ok(joined.localPort);
    assert.equal(hostMp.state.peers.length, 1);
    assert.equal(hostMp.state.peers[0].name, 'FriendPlayer');

    // 1. Verify bidirectional P2P skin sync + CustomSkinAPI local HTTP server!
    await waitUntil(() => hostSkins.listPeerSkinNames().includes('FriendPlayer'), 'host received friend skin');
    await waitUntil(() => clientSkins.listPeerSkinNames().includes('HostPlayer'), 'client received host skin');
    const apiPort = await hostSkins.ensureServer();
    const metaRes = await fetch(`http://127.0.0.1:${apiPort}/FriendPlayer.json`);
    assert.equal(metaRes.status, 200);
    const metaJson = (await metaRes.json()) as any;
    assert.equal(metaJson.username, 'FriendPlayer');
    assert.ok(metaJson.skins.slim);
    const texRes = await fetch(`http://127.0.0.1:${apiPort}/textures/${metaJson.skins.slim}`);
    assert.equal(texRes.status, 200);
    assert.deepEqual(Buffer.from(await texRes.arrayBuffer()), friendSkinPng);

    // 2. Verify live bidirectional P2P Voice frame delivery!
    const hostGotVoice: any[] = [];
    const clientGotVoice: any[] = [];
    hostMp.on('voice', (pkt) => hostGotVoice.push(pkt));
    clientMp.on('voice', (pkt) => clientGotVoice.push(pkt));
    const voicePayload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString('base64');
    clientMp.sendVoice(2, 11, voicePayload);
    hostMp.sendVoice(2, 12, voicePayload);
    await waitUntil(() => hostGotVoice.length === 1 && clientGotVoice.length === 1, 'voice packets exchanged');
    assert.equal(hostGotVoice[0].from, 'FriendPlayer');
    assert.equal(hostGotVoice[0].seq, 11);
    assert.equal(clientGotVoice[0].from, 'HostPlayer');
    assert.equal(clientGotVoice[0].seq, 12);

    // 3. Verify P2P World Handoff (Host -> Friend solo saves/) with SHA-256 verification!
    await hostMp.sendWorld(hostProfile.id, 'CoopKingdom');
    await waitUntil(() => clientMp.state.incomingOffer?.worldName === 'Coop Kingdom', 'client received world offer');
    await clientMp.respondWorldOffer(true, clientProfile.id);
    await waitUntil(() => clientMp.state.transfer?.status === 'done', 'client extracted world handoff');
    const clientSaves = await fs.readdir(path.join(clientGame.folder(clientProfile), 'saves'));
    assert.equal(clientSaves.length, 1);
    const handedDir = path.join(clientGame.folder(clientProfile), 'saves', clientSaves[0]);
    assert.ok((await fs.stat(path.join(handedDir, 'level.dat'))).size > 10);
    assert.equal((await fs.stat(path.join(handedDir, 'region', 'r.0.0.mca'))).size, 16384);
    await assert.rejects(fs.access(path.join(handedDir, 'session.lock')));

    // 4. Simulate two sequential/concurrent Minecraft TCP streams (status ping + 80KB chunk transfer)
    const sendAndReceive = (payload: Buffer) =>
      new Promise<Buffer>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: joined.localPort! });
        const chunks: Buffer[] = [];
        let got = 0;
        sock.on('connect', () => sock.write(payload));
        sock.on('data', (c) => {
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          chunks.push(buf);
          got += buf.length;
          if (got >= payload.length) {
            sock.end();
            resolve(Buffer.concat(chunks));
          }
        });
        sock.on('error', reject);
      });

    const ping = Buffer.from('MC_STATUS_HANDSHAKE_PING');
    assert.deepEqual(await sendAndReceive(ping), ping);

    const bigChunk = Buffer.alloc(80_000, 0x5a);
    assert.deepEqual(await sendAndReceive(bigChunk), bigChunk);
  } finally {
    hostSkins.closeServer();
    clientSkins.closeServer();
    await clientMp.stop();
    await hostMp.stop();
    mcServer.close();
    await seedNode.destroy().catch(() => {});
    await bootstrapNode.destroy().catch(() => {});
    await fs.rm(baseDir, { recursive: true, force: true });
  }
});
