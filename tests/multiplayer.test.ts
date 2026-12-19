import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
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

  const hostMp = new Multiplayer(new Game(hostStore));
  const clientMp = new Multiplayer(new Game(clientStore));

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

    // Simulate two sequential/concurrent Minecraft TCP streams (status ping + 80KB chunk transfer)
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
    await clientMp.stop();
    await hostMp.stop();
    mcServer.close();
    await seedNode.destroy().catch(() => {});
    await bootstrapNode.destroy().catch(() => {});
    await fs.rm(baseDir, { recursive: true, force: true });
  }
});
