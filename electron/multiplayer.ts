import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import dgram from 'node:dgram';
import os from 'node:os';
import { crc32, deflateRawSync } from 'node:zlib';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const DHT: any = require('hyperdht');
import type { Game } from './game';
import type { Skins } from './skins';
import { archivePath, entriesOf, extractEntries, openArchive } from './archive';
import { worldInfo } from './maps';
import { inside, safeName } from './security';
import { safeRename } from './network';
import type { LanWorld, MultiplayerState, PeerInfo, VoicePacket, WorldOffer, WorldTransferState } from './types';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LAN_GROUP = '224.0.2.60';
const LAN_PORT = 4445;
const LIM_MOTD_PREFIX = 'Lim · ';
const MAX_FRAME = 262_144;
const CHUNK_SIZE = 32_768;
const MAX_PEERS = 16;
const MAX_WORLD_TRANSFER = 512 * 1024 * 1024;

const F_HELLO = 0x01;
const F_WELCOME = 0x02;
const F_META = 0x03;
const F_OPEN = 0x04;
const F_DATA = 0x05;
const F_CLOSE = 0x06;
const F_PING = 0x07;
const F_PONG = 0x08;
const F_VOICE = 0x09;
const F_SKIN = 0x0a;
const F_VOICE_STATE = 0x0b;
const F_WORLD_OFFER = 0x0c;
const F_WORLD_ACCEPT = 0x0d;
const F_WORLD_DATA = 0x0e;
const F_WORLD_DONE = 0x0f;
const F_WORLD_REJECT = 0x10;

export function generateRoomCode(): string {
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (let i = 0; i < 12; i++) raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `LIM-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export function normalizeRoomCode(input: string): string {
  let clean = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.startsWith('LIM') && clean.length === 15) clean = clean.slice(3);
  if (clean.length !== 12 || [...clean].some((c) => !CODE_ALPHABET.includes(c))) {
    throw new Error('Неверный код комнаты. Ожидается формат LIM-XXXX-XXXX-XXXX');
  }
  return `LIM-${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}`;
}

export function deriveRoomKeys(code: string) {
  const canonical = normalizeRoomCode(code);
  const dhtSeed = crypto.createHash('sha256').update(`lim-p2p-dht-v1:${canonical}`).digest();
  const authToken = crypto.createHash('sha256').update(`lim-p2p-auth-v1:${canonical}`).digest();
  return { canonical, keyPair: DHT.keyPair(dhtSeed), authToken };
}

export function encodeFrame(type: number, connId: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const frame = Buffer.allocUnsafe(9 + payload.length);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(connId >>> 0, 1);
  frame.writeUInt32BE(payload.length >>> 0, 5);
  if (payload.length) payload.copy(frame, 9);
  return frame;
}

export class FrameParser {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer, onFrame: (type: number, connId: number, payload: Buffer) => void) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 9) {
      const type = this.buf.readUInt8(0);
      const connId = this.buf.readUInt32BE(1);
      const len = this.buf.readUInt32BE(5);
      if (len > MAX_FRAME) throw new Error('Превышен размер пакета P2P');
      if (this.buf.length < 9 + len) break;
      const payload = this.buf.subarray(9, 9 + len);
      this.buf = this.buf.subarray(9 + len);
      onFrame(type, connId, payload);
    }
  }
}

export function parseLanAnnouncement(text: string): { motd: string; port: number } | null {
  const motdMatch = /\[MOTD\]([\s\S]*?)\[\/MOTD\]/.exec(text);
  const portMatch = /\[AD\](\d{2,5})\[\/AD\]/.exec(text);
  if (!portMatch) return null;
  const port = Number(portMatch[1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  const motd = (motdMatch?.[1] || 'Локальный мир Minecraft').trim().slice(0, 120);
  if (motd.startsWith(LIM_MOTD_PREFIX)) return null;
  return { motd, port };
}

function writeChunked(stream: any, connId: number, data: Buffer): boolean {
  let ok = true;
  for (let off = 0; off < data.length; off += CHUNK_SIZE) {
    const slice = data.subarray(off, Math.min(off + CHUNK_SIZE, data.length));
    if (!stream.write(encodeFrame(F_DATA, connId, slice))) ok = false;
  }
  return ok;
}

function encodeSkinPayload(name: string, model: 'default' | 'slim', png: Buffer): Buffer {
  const meta = Buffer.from(JSON.stringify({ name, model }), 'utf8');
  const out = Buffer.allocUnsafe(2 + meta.length + png.length);
  out.writeUInt16BE(meta.length, 0);
  meta.copy(out, 2);
  png.copy(out, 2 + meta.length);
  return out;
}

function decodeSkinPayload(buf: Buffer): { name: string; model: 'default' | 'slim'; png: Buffer } | null {
  if (buf.length < 26) return null;
  const metaLen = buf.readUInt16BE(0);
  if (metaLen < 2 || 2 + metaLen >= buf.length) return null;
  const meta = JSON.parse(buf.subarray(2, 2 + metaLen).toString('utf8'));
  const png = Buffer.from(buf.subarray(2 + metaLen));
  return { name: String(meta.name || ''), model: meta.model === 'slim' ? 'slim' : 'default', png };
}

function encodeVoicePayload(from: string, codec: number, seq: number, audio: Buffer): Buffer {
  const nameBuf = Buffer.from(from.slice(0, 24), 'utf8');
  const out = Buffer.allocUnsafe(4 + nameBuf.length + audio.length);
  out.writeUInt8(codec & 0xff, 0);
  out.writeUInt16BE(seq & 0xffff, 1);
  out.writeUInt8(nameBuf.length, 3);
  nameBuf.copy(out, 4);
  audio.copy(out, 4 + nameBuf.length);
  return out;
}

function decodeVoicePayload(buf: Buffer): { from: string; codec: number; seq: number; audio: Buffer } | null {
  if (buf.length < 5) return null;
  const codec = buf.readUInt8(0);
  const seq = buf.readUInt16BE(1);
  const nameLen = buf.readUInt8(3);
  if (4 + nameLen > buf.length) return null;
  const from = buf.subarray(4, 4 + nameLen).toString('utf8');
  const audio = buf.subarray(4 + nameLen);
  return { from, codec, seq, audio };
}

// Pure-Node ZIP builder for world handoff (excludes session.lock and symlinks, compresses with deflate).
export async function packWorldToZip(worldDir: string, outZipPath: string): Promise<{ size: number; sha256: string }> {
  const files: { rel: string; abs: string }[] = [];
  const walk = async (dir: string, relBase: string) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isSymbolicLink() || e.name === 'session.lock' || e.name.startsWith('.lim-')) continue;
      const abs = path.join(dir, e.name);
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(abs, rel);
      else if (e.isFile()) files.push({ rel, abs });
    }
  };
  await walk(worldDir, '');
  if (!files.some((f) => f.rel === 'level.dat')) {
    throw new Error('В выбранной папке не найден level.dat');
  }

  const out = createWriteStream(outZipPath);
  const hash = crypto.createHash('sha256');
  const central: Buffer[] = [];
  let offset = 0;

  const writeBuf = async (b: Buffer) => {
    hash.update(b);
    offset += b.length;
    if (offset > MAX_WORLD_TRANSFER) throw new Error('Архив мира превышает 512 МБ');
    if (!out.write(b)) await new Promise<void>((r) => out.once('drain', r));
  };

  try {
    for (const f of files) {
      const raw = await fs.readFile(f.abs);
      const crc = crc32(raw) >>> 0;
      const alreadyCompressed = /\.(mca|dat|png|gz|zip)$/i.test(f.rel);
      const method = alreadyCompressed ? 0 : 8;
      const body = method === 8 ? deflateRawSync(raw, { level: 4 }) : raw;
      const nameBuf = Buffer.from(f.rel, 'utf8');
      const localOffset = offset;

      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(0x0800, 6); // UTF-8
      lh.writeUInt16LE(method, 8);
      lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(body.length, 18);
      lh.writeUInt32LE(raw.length, 22);
      lh.writeUInt16LE(nameBuf.length, 26);

      await writeBuf(lh);
      await writeBuf(nameBuf);
      await writeBuf(body);

      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0);
      ch.writeUInt16LE(20, 4);
      ch.writeUInt16LE(20, 6);
      ch.writeUInt16LE(0x0800, 8);
      ch.writeUInt16LE(method, 10);
      ch.writeUInt32LE(crc, 16);
      ch.writeUInt32LE(body.length, 20);
      ch.writeUInt32LE(raw.length, 24);
      ch.writeUInt16LE(nameBuf.length, 28);
      ch.writeUInt32LE(localOffset, 42);
      central.push(ch, nameBuf);
    }

    const centralDir = Buffer.concat(central);
    const centralOffset = offset;
    await writeBuf(centralDir);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(centralOffset, 16);
    await writeBuf(eocd);

    await new Promise<void>((resolve, reject) => {
      out.once('error', reject);
      out.end(() => resolve());
    });
    return { size: offset, sha256: hash.digest('hex') };
  } catch (e) {
    out.destroy();
    await fs.rm(outZipPath, { force: true }).catch(() => {});
    throw e;
  }
}

interface HostPeer {
  id: string;
  name: string;
  stream: any;
  sockets: Map<number, net.Socket>;
  pingMs?: number;
  connectedAt: number;
  authed: boolean;
  voiceMuted?: boolean;
  voiceSpeaking?: boolean;
  hasSkin?: boolean;
  skinModel?: 'default' | 'slim';
}

interface PendingOutgoingWorld {
  transferId: string;
  zipPath: string;
  worldName: string;
  size: number;
  sha256: string;
}

interface ActiveIncomingWorld {
  offer: WorldOffer & { sha256: string };
  zipPath: string;
  handle: fs.FileHandle;
  received: number;
  hash: crypto.Hash;
  targetProfileId: string;
  writeChain: Promise<unknown>;
}

export class Multiplayer extends EventEmitter {
  state: MultiplayerState = {
    mode: 'idle',
    status: 'idle',
    autoPort: true,
    peers: [],
    lanWorlds: [],
    syncedSkins: []
  };

  private dht: any;
  private dhtServer: any;
  private clientStream: any;
  private localServer?: net.Server;
  private clientSockets = new Map<number, net.Socket>();
  private hostPeers = new Map<string, HostPeer>();
  private nextConnId = 1;
  private lanListener?: dgram.Socket;
  private lanBroadcastSocket?: dgram.Socket;
  private lanBroadcastTimer?: ReturnType<typeof setInterval>;
  private lanCleanupTimer?: ReturnType<typeof setInterval>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private sessionSeq = 0;
  private lanMap = new Map<number, LanWorld>();
  private manualPort?: number;
  private outgoingWorlds = new Map<string, PendingOutgoingWorld>();
  private pendingIncomingOffer?: WorldOffer & { sha256: string };
  private incomingWorld?: ActiveIncomingWorld;
  private lastTransferUiAt = 0;

  constructor(private game: Game, private skins?: Skins) {
    super();
  }

  private emitState(patch: Partial<MultiplayerState> = {}) {
    this.state = {
      ...this.state,
      ...patch,
      peers: [...this.hostPeers.values()]
        .filter((p) => p.authed)
        .map<PeerInfo>((p) => ({
          id: p.id,
          name: p.name,
          pingMs: p.pingMs,
          activeConns: p.sockets.size,
          connectedAt: p.connectedAt,
          voiceMuted: p.voiceMuted,
          voiceSpeaking: p.voiceSpeaking,
          hasSkin: p.hasSkin,
          skinModel: p.skinModel
        })),
      lanWorlds: [...this.lanMap.values()].sort((a, b) => b.lastSeen - a.lastSeen),
      syncedSkins: this.skins ? this.skins.listPeerSkinNames() : []
    };
    this.emit('state', this.state);
  }

  private nick() {
    return this.game.store.state.account?.name || 'Игрок';
  }

  private activeHostTarget(): { port?: number; worldName?: string } {
    if (!this.state.autoPort && this.manualPort) {
      const matched = this.lanMap.get(this.manualPort);
      return { port: this.manualPort, worldName: matched?.motd || `Мир ${this.nick()}` };
    }
    const worlds = [...this.lanMap.values()].sort((a, b) => b.lastSeen - a.lastSeen);
    if (worlds[0]) return { port: worlds[0].port, worldName: worlds[0].motd };
    if (this.manualPort) return { port: this.manualPort, worldName: `Мир ${this.nick()}` };
    return { port: undefined, worldName: undefined };
  }

  private async sendOwnSkinTo(stream: any) {
    if (!this.skins || !stream || stream.destroyed) return;
    try {
      const own = await this.skins.readOwnSkin();
      if (!own) return;
      stream.write(encodeFrame(F_SKIN, 0, encodeSkinPayload(own.name, own.model, own.png)));
    } catch {
      /* ignore if user has no custom skin */
    }
  }

  async broadcastOwnSkin() {
    if (!this.skins) return;
    const own = await this.skins.readOwnSkin().catch(() => null);
    if (!own) return;
    const frame = encodeFrame(F_SKIN, 0, encodeSkinPayload(own.name, own.model, own.png));
    if (this.state.mode === 'host') {
      for (const peer of this.hostPeers.values()) {
        if (peer.authed && !peer.stream.destroyed) {
          try { peer.stream.write(frame); } catch { /* ignore */ }
        }
      }
    } else if (this.state.mode === 'client' && this.clientStream && !this.clientStream.destroyed) {
      try { this.clientStream.write(frame); } catch { /* ignore */ }
    }
  }

  sendVoice(codec: number, seq: number, audioBase64: string) {
    const audio = Buffer.from(audioBase64, 'base64');
    if (!audio.length || audio.length > 65536) return;
    const payload = encodeVoicePayload(this.nick(), codec, seq, audio);
    const frame = encodeFrame(F_VOICE, 0, payload);
    if (this.state.mode === 'host') {
      for (const peer of this.hostPeers.values()) {
        if (peer.authed && !peer.stream.destroyed) {
          try { peer.stream.write(frame); } catch { /* ignore */ }
        }
      }
    } else if (this.state.mode === 'client' && this.clientStream && !this.clientStream.destroyed) {
      try { this.clientStream.write(frame); } catch { /* ignore */ }
    }
  }

  setVoiceState(muted: boolean, speaking: boolean) {
    const payload = Buffer.from(JSON.stringify({ name: this.nick(), muted, speaking }), 'utf8');
    const frame = encodeFrame(F_VOICE_STATE, 0, payload);
    if (this.state.mode === 'host') {
      for (const peer of this.hostPeers.values()) {
        if (peer.authed && !peer.stream.destroyed) {
          try { peer.stream.write(frame); } catch { /* ignore */ }
        }
      }
    } else if (this.state.mode === 'client' && this.clientStream && !this.clientStream.destroyed) {
      try { this.clientStream.write(frame); } catch { /* ignore */ }
    }
  }

  async sendWorld(profileId: string, worldFolder: string, targetPeerId?: string): Promise<WorldTransferState> {
    if (this.state.mode !== 'host' || this.state.status !== 'online') {
      throw new Error('Сначала создайте активную комнату хоста');
    }
    const targets = [...this.hostPeers.values()].filter(
      (p) => p.authed && (!targetPeerId || p.id === targetPeerId)
    );
    if (!targets.length) throw new Error('В комнате нет подключённых друзей для передачи мира');

    const p = this.game.store.profile(profileId);
    const worldDir = inside(this.game.folder(p), 'saves', safeName(worldFolder));
    const info = await worldInfo(inside(worldDir, 'level.dat'));
    const transferId = crypto.randomUUID();
    const tmpDir = path.join(this.game.root, 'tmp');
    await fs.mkdir(tmpDir, { recursive: true });
    const zipPath = path.join(tmpDir, `world-handoff-${transferId}.zip`);

    const transfer: WorldTransferState = {
      transferId,
      direction: 'send',
      worldName: info.name || worldFolder,
      sent: 0,
      total: 0,
      status: 'offering'
    };
    this.emitState({ transfer });

    const packed = await packWorldToZip(worldDir, zipPath);
    this.outgoingWorlds.set(transferId, {
      transferId,
      zipPath,
      worldName: info.name || worldFolder,
      size: packed.size,
      sha256: packed.sha256
    });

    const offerPayload = Buffer.from(
      JSON.stringify({
        transferId,
        worldName: info.name || worldFolder,
        folderName: safeName(worldFolder),
        size: packed.size,
        sha256: packed.sha256,
        mcVersion: info.version || p.minecraft,
        from: this.nick()
      }),
      'utf8'
    );
    const offerFrame = encodeFrame(F_WORLD_OFFER, 0, offerPayload);
    for (const peer of targets) {
      if (!peer.stream.destroyed) peer.stream.write(offerFrame);
    }

    const updated: WorldTransferState = { ...transfer, total: packed.size, status: 'offering' };
    this.emitState({ transfer: updated });
    this.game.log(`P2P: предложена передача мира «${info.name}» (${(packed.size / 1024 / 1024).toFixed(1)} МБ)`);
    return updated;
  }

  private async streamWorldToPeer(peer: HostPeer, transferId: string) {
    const pending = this.outgoingWorlds.get(transferId);
    if (!pending || peer.stream.destroyed) return;
    const handle = await fs.open(pending.zipPath, 'r');
    const buf = Buffer.allocUnsafe(CHUNK_SIZE);
    let sent = 0;
    const idBuf = Buffer.from(transferId, 'utf8');
    this.emitState({
      transfer: {
        transferId,
        direction: 'send',
        worldName: pending.worldName,
        sent: 0,
        total: pending.size,
        status: 'transferring'
      }
    });
    try {
      while (sent < pending.size) {
        if (peer.stream.destroyed) throw new Error('Соединение прервано во время передачи мира');
        const { bytesRead } = await handle.read(buf, 0, CHUNK_SIZE, sent);
        if (!bytesRead) break;
        const payload = Buffer.allocUnsafe(1 + idBuf.length + bytesRead);
        payload.writeUInt8(idBuf.length, 0);
        idBuf.copy(payload, 1);
        buf.copy(payload, 1 + idBuf.length, 0, bytesRead);
        const ok = peer.stream.write(encodeFrame(F_WORLD_DATA, 0, payload));
        if (!ok) await new Promise<void>((r) => peer.stream.once('drain', r));
        sent += bytesRead;
        const now = Date.now();
        if (now - this.lastTransferUiAt > 120 || sent >= pending.size) {
          this.lastTransferUiAt = now;
          this.emitState({
            transfer: {
              transferId,
              direction: 'send',
              worldName: pending.worldName,
              sent,
              total: pending.size,
              status: 'transferring'
            }
          });
        }
      }
      peer.stream.write(encodeFrame(F_WORLD_DONE, 0, Buffer.from(JSON.stringify({ transferId }), 'utf8')));
      this.emitState({
        transfer: {
          transferId,
          direction: 'send',
          worldName: pending.worldName,
          sent: pending.size,
          total: pending.size,
          status: 'done'
        }
      });
      this.game.log(`P2P: мир «${pending.worldName}» успешно передан игроку ${peer.name}`);
    } catch (e: any) {
      this.emitState({
        transfer: {
          transferId,
          direction: 'send',
          worldName: pending.worldName,
          sent,
          total: pending.size,
          status: 'error',
          error: e?.message || 'Ошибка передачи мира'
        }
      });
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async respondWorldOffer(accept: boolean, profileId?: string): Promise<MultiplayerState> {
    const offer = this.pendingIncomingOffer;
    if (!offer || this.state.mode !== 'client' || !this.clientStream || this.clientStream.destroyed) {
      this.pendingIncomingOffer = undefined;
      this.emitState({ incomingOffer: undefined });
      return this.state;
    }
    this.pendingIncomingOffer = undefined;
    if (!accept) {
      this.clientStream.write(encodeFrame(F_WORLD_REJECT, 0, Buffer.from(JSON.stringify({ transferId: offer.transferId }), 'utf8')));
      this.emitState({ incomingOffer: undefined });
      return this.state;
    }
    const targetProfileId = profileId || this.game.store.state.selected;
    if (!targetProfileId) throw new Error('Сначала выберите или создайте сборку для сохранения мира');
    this.game.store.profile(targetProfileId);
    if (offer.size > MAX_WORLD_TRANSFER) throw new Error('Мир превышает лимит передачи 512 МБ');

    const tmpDir = path.join(this.game.root, 'tmp');
    await fs.mkdir(tmpDir, { recursive: true });
    const zipPath = path.join(tmpDir, `world-recv-${offer.transferId}.zip`);
    const handle = await fs.open(zipPath, 'w');
    this.incomingWorld = {
      offer,
      zipPath,
      handle,
      received: 0,
      hash: crypto.createHash('sha256'),
      targetProfileId,
      writeChain: Promise.resolve()
    };
    this.emitState({
      incomingOffer: undefined,
      transfer: {
        transferId: offer.transferId,
        direction: 'receive',
        worldName: offer.worldName,
        sent: 0,
        total: offer.size,
        status: 'transferring'
      }
    });
    this.clientStream.write(encodeFrame(F_WORLD_ACCEPT, 0, Buffer.from(JSON.stringify({ transferId: offer.transferId }), 'utf8')));
    return this.state;
  }

  private async finalizeIncomingWorld(transferId: string) {
    const inc = this.incomingWorld;
    if (!inc || inc.offer.transferId !== transferId) return;
    this.incomingWorld = undefined;
    const { offer, zipPath, handle, hash, targetProfileId } = inc;
    this.emitState({
      transfer: {
        transferId,
        direction: 'receive',
        worldName: offer.worldName,
        sent: inc.received,
        total: offer.size,
        status: 'extracting'
      }
    });
    let zip: any;
    const p = this.game.store.profile(targetProfileId);
    const saves = inside(this.game.folder(p), 'saves');
    const stage = inside(this.game.folder(p), `.handoff-${crypto.randomUUID()}`);
    try {
      await inc.writeChain;
      await handle.close();
      const digest = hash.digest('hex');
      if (digest !== offer.sha256) throw new Error('Контрольная сумма мира не совпала');
      zip = await openArchive(zipPath);
      const entries = await entriesOf(zip);
      if (!entries.some((e) => e.fileName === 'level.dat')) {
        throw new Error('В переданном архиве нет level.dat');
      }
      for (const e of entries) archivePath(e.fileName);
      await fs.mkdir(stage, { recursive: true });
      await fs.mkdir(saves, { recursive: true });
      await extractEntries(zip, entries, stage, '');
      const info = await worldInfo(inside(stage, 'level.dat'));
      const cleanName = (info.name || offer.worldName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 60) || 'Мир';
      const targetDir = inside(saves, safeName(`${cleanName}-${crypto.randomUUID().slice(0, 6)}`));
      await safeRename(stage, targetDir);
      await this.game.store.record(`Получен мир от ${offer.from}: ${info.name}`);
      this.game.log(`P2P: мир «${info.name}» сохранён в ${p.name} — можно продолжать играть в соло!`);
      this.emitState({
        transfer: {
          transferId,
          direction: 'receive',
          worldName: info.name,
          sent: offer.size,
          total: offer.size,
          status: 'done'
        }
      });
    } catch (e: any) {
      await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
      this.emitState({
        transfer: {
          transferId,
          direction: 'receive',
          worldName: offer.worldName,
          sent: inc.received,
          total: offer.size,
          status: 'error',
          error: e?.message || 'Не удалось сохранить полученный мир'
        }
      });
    } finally {
      zip?.close();
      await fs.rm(zipPath, { force: true }).catch(() => {});
    }
  }

  startLanScanner() {
    if (this.lanListener) return;
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.lanListener = sock;
      sock.on('error', () => { /* best-effort */ });
      sock.on('message', (msg) => {
        const parsed = parseLanAnnouncement(msg.toString('utf8'));
        if (!parsed) return;
        const prev = this.lanMap.get(parsed.port);
        this.lanMap.set(parsed.port, { motd: parsed.motd, port: parsed.port, lastSeen: Date.now() });
        if (!prev || prev.motd !== parsed.motd) this.syncHostTarget();
      });
      sock.bind(LAN_PORT, () => {
        try {
          sock.addMembership(LAN_GROUP);
        } catch {
          for (const iface of Object.values(os.networkInterfaces())) {
            for (const addr of iface || []) {
              if (addr.family === 'IPv4' && !addr.internal) {
                try { sock.addMembership(LAN_GROUP, addr.address); } catch { /* ignore */ }
              }
            }
          }
        }
      });
    } catch { /* ignore */ }
    if (!this.lanCleanupTimer) {
      this.lanCleanupTimer = setInterval(() => {
        const now = Date.now();
        let changed = false;
        for (const [port, w] of this.lanMap) {
          if (now - w.lastSeen > 8000) { this.lanMap.delete(port); changed = true; }
        }
        if (changed) this.syncHostTarget();
      }, 3000);
    }
  }

  private stopLanScanner() {
    if (this.lanCleanupTimer) { clearInterval(this.lanCleanupTimer); this.lanCleanupTimer = undefined; }
    if (this.lanListener) { try { this.lanListener.close(); } catch { /* ignore */ } this.lanListener = undefined; }
  }

  private syncHostTarget() {
    if (this.state.mode !== 'host') { this.emitState(); return; }
    const target = this.activeHostTarget();
    const changed = target.port !== this.state.hostPort || target.worldName !== this.state.worldName;
    this.emitState({ hostPort: target.port, worldName: target.worldName, portReady: Boolean(target.port) });
    if (changed) this.broadcastMetaToPeers();
  }

  private broadcastMetaToPeers() {
    const target = this.activeHostTarget();
    const meta = Buffer.from(
      JSON.stringify({
        hostName: this.nick(),
        worldName: target.worldName || `Мир ${this.nick()}`,
        portReady: Boolean(target.port)
      })
    );
    const frame = encodeFrame(F_META, 0, meta);
    for (const peer of this.hostPeers.values()) {
      if (peer.authed) { try { peer.stream.write(frame); } catch { /* ignore */ } }
    }
  }

  setHostPort(port?: number) {
    if (port === undefined || port === 0) {
      this.manualPort = undefined;
      this.state.autoPort = true;
    } else {
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Порт должен быть от 1024 до 65535');
      this.manualPort = port;
      this.state.autoPort = false;
    }
    this.syncHostTarget();
    return this.state;
  }

  async host(port?: number, requestedCode?: string, dhtOptions?: Record<string, any>): Promise<MultiplayerState> {
    await this.stop(false);
    const seq = ++this.sessionSeq;
    const code = requestedCode ? normalizeRoomCode(requestedCode) : generateRoomCode();
    const { canonical, keyPair, authToken } = deriveRoomKeys(code);

    this.manualPort = port && port >= 1024 && port <= 65535 ? port : undefined;
    const autoPort = !this.manualPort;
    this.startLanScanner();

    const target = autoPort ? this.activeHostTarget() : { port: this.manualPort, worldName: `Мир ${this.nick()}` };
    this.emitState({
      mode: 'host',
      status: 'starting',
      code: canonical,
      autoPort,
      hostPort: target.port,
      worldName: target.worldName,
      portReady: Boolean(target.port),
      localAddress: undefined,
      localPort: undefined,
      hostName: this.nick(),
      pingMs: undefined,
      incomingOffer: undefined,
      transfer: undefined,
      error: undefined
    });

    try {
      const dht = new DHT(dhtOptions);
      this.dht = dht;
      const server = dht.createServer((stream: any) => {
        if (seq !== this.sessionSeq || this.hostPeers.size >= MAX_PEERS) {
          stream.destroy();
          return;
        }
        const peerId = crypto.randomUUID();
        const peer: HostPeer = { id: peerId, name: 'Игрок', stream, sockets: new Map(), connectedAt: Date.now(), authed: false };
        this.hostPeers.set(peerId, peer);

        const parser = new FrameParser();
        const authTimeout = setTimeout(() => { if (!peer.authed) stream.destroy(); }, 10000);

        const cleanupPeer = () => {
          clearTimeout(authTimeout);
          for (const sock of peer.sockets.values()) { try { sock.destroy(); } catch { /* ignore */ } }
          peer.sockets.clear();
          const existed = this.hostPeers.delete(peerId);
          if (existed && peer.authed) {
            this.game.log(`P2P: отключился ${peer.name}`);
            this.emitState();
          }
        };

        stream.on('data', (chunk: Buffer) => {
          try {
            parser.push(chunk, (type, connId, payload) => {
              if (!peer.authed) {
                if (type !== F_HELLO || payload.length < 32) { stream.destroy(); return; }
                const sentToken = payload.subarray(0, 32);
                if (!crypto.timingSafeEqual(sentToken, authToken)) { stream.destroy(); return; }
                clearTimeout(authTimeout);
                peer.authed = true;
                peer.name = payload.subarray(32).toString('utf8').trim().slice(0, 24) || 'Игрок';
                const currentTarget = this.activeHostTarget();
                const welcome = Buffer.from(JSON.stringify({
                  hostName: this.nick(),
                  worldName: currentTarget.worldName || `Мир ${this.nick()}`,
                  portReady: Boolean(currentTarget.port)
                }));
                stream.write(encodeFrame(F_WELCOME, 0, welcome));
                // Send Host's skin + all existing peers' skins to newly connected friend!
                void this.sendOwnSkinTo(stream);
                if (this.skins) {
                  for (const name of this.skins.listPeerSkinNames()) {
                    const entry = (this.skins as any).peerSkins?.get(name.toLowerCase());
                    if (entry) stream.write(encodeFrame(F_SKIN, 0, encodeSkinPayload(entry.name, entry.model, entry.png)));
                  }
                }
                this.game.log(`P2P: подключился друг ${peer.name}`);
                this.emitState();
                return;
              }

              if (type === F_SKIN) {
                const decoded = decodeSkinPayload(payload);
                if (decoded && this.skins) {
                  void this.skins.setPeerSkin(decoded.name || peer.name, decoded.model, decoded.png).then(() => {
                    peer.hasSkin = true;
                    peer.skinModel = decoded.model;
                    this.emitState();
                    // Relay this friend's skin to all other connected friends!
                    const relay = encodeFrame(F_SKIN, 0, payload);
                    for (const other of this.hostPeers.values()) {
                      if (other.id !== peer.id && other.authed && !other.stream.destroyed) {
                        try { other.stream.write(relay); } catch { /* ignore */ }
                      }
                    }
                  }).catch(() => {});
                }
                return;
              }

              if (type === F_VOICE) {
                const v = decodeVoicePayload(payload);
                if (v) {
                  const packet: VoicePacket = { from: v.from || peer.name, codec: v.codec, seq: v.seq, data: v.audio.toString('base64') };
                  this.emit('voice', packet);
                  const relay = encodeFrame(F_VOICE, 0, payload);
                  for (const other of this.hostPeers.values()) {
                    if (other.id !== peer.id && other.authed && !other.stream.destroyed) {
                      try { other.stream.write(relay); } catch { /* ignore */ }
                    }
                  }
                }
                return;
              }

              if (type === F_VOICE_STATE) {
                try {
                  const st = JSON.parse(payload.toString('utf8'));
                  peer.voiceMuted = Boolean(st.muted);
                  peer.voiceSpeaking = Boolean(st.speaking);
                  this.emitState();
                } catch { /* ignore */ }
                return;
              }

              if (type === F_WORLD_ACCEPT) {
                try {
                  const { transferId } = JSON.parse(payload.toString('utf8'));
                  void this.streamWorldToPeer(peer, transferId);
                } catch { /* ignore */ }
                return;
              }

              if (type === F_WORLD_REJECT) {
                try {
                  const { transferId } = JSON.parse(payload.toString('utf8'));
                  const cur = this.state.transfer;
                  if (cur && cur.transferId === transferId) {
                    this.emitState({ transfer: { ...cur, status: 'error', error: `${peer.name} отклонил передачу мира` } });
                  }
                } catch { /* ignore */ }
                return;
              }

              if (type === F_PING) {
                if (connId > 0 && connId < 60000) { peer.pingMs = connId; this.emitState(); }
                stream.write(encodeFrame(F_PONG, connId, payload));
                return;
              }

              if (type === F_OPEN) {
                const targetInfo = this.activeHostTarget();
                if (!targetInfo.port) { stream.write(encodeFrame(F_CLOSE, connId)); return; }
                const tcp = net.createConnection({ host: '127.0.0.1', port: targetInfo.port });
                tcp.setNoDelay(true);
                peer.sockets.set(connId, tcp);
                this.emitState();
                tcp.on('data', (data: Buffer) => {
                  if (stream.destroyed) { tcp.destroy(); return; }
                  if (!writeChunked(stream, connId, data)) {
                    tcp.pause();
                    stream.once('drain', () => { if (!tcp.destroyed) tcp.resume(); });
                  }
                });
                const closeConn = () => {
                  if (peer.sockets.delete(connId)) {
                    if (!stream.destroyed) { try { stream.write(encodeFrame(F_CLOSE, connId)); } catch { /* ignore */ } }
                    this.emitState();
                  }
                };
                tcp.on('close', closeConn);
                tcp.on('error', () => { tcp.destroy(); closeConn(); });
                return;
              }

              if (type === F_DATA) {
                const tcp = peer.sockets.get(connId);
                if (tcp && !tcp.destroyed) tcp.write(payload);
                return;
              }

              if (type === F_CLOSE) {
                const tcp = peer.sockets.get(connId);
                if (tcp) { peer.sockets.delete(connId); tcp.end(); this.emitState(); }
              }
            });
          } catch {
            stream.destroy();
          }
        });

        stream.on('error', cleanupPeer);
        stream.on('close', cleanupPeer);
      });

      this.dhtServer = server;
      await server.listen(keyPair);
      if (seq !== this.sessionSeq) return this.state;

      this.game.log(`P2P: комната ${canonical} открыта (прямое подключение + голос + скины)`);
      this.emitState({ status: 'online', error: undefined });
      return this.state;
    } catch (e: any) {
      if (seq === this.sessionSeq) {
        await this.stop(false);
        this.emitState({ status: 'error', error: e?.message || 'Не удалось создать P2P-комнату' });
      }
      throw e;
    }
  }

  private startLanBroadcast(localPort: number) {
    this.stopLanBroadcast();
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.lanBroadcastSocket = sock;
      sock.on('error', () => { /* best-effort */ });
      sock.bind(0, () => {
        try { sock.setBroadcast(true); sock.setMulticastTTL(1); } catch { /* ignore */ }
        const announce = () => {
          if (this.state.mode !== 'client' || this.state.status !== 'connected') return;
          const label = (this.state.worldName || `Мир ${this.state.hostName || 'друга'}`).replace(/\[|\]/g, '');
          const msg = Buffer.from(`[MOTD]${LIM_MOTD_PREFIX}${label}[/MOTD][AD]${localPort}[/AD]`, 'utf8');
          sock.send(msg, LAN_PORT, LAN_GROUP, () => {});
        };
        announce();
        this.lanBroadcastTimer = setInterval(announce, 1500);
      });
    } catch { /* ignore */ }
  }

  private stopLanBroadcast() {
    if (this.lanBroadcastTimer) { clearInterval(this.lanBroadcastTimer); this.lanBroadcastTimer = undefined; }
    if (this.lanBroadcastSocket) { try { this.lanBroadcastSocket.close(); } catch { /* ignore */ } this.lanBroadcastSocket = undefined; }
  }

  async join(rawCode: string, dhtOptions?: Record<string, any>): Promise<MultiplayerState> {
    const { canonical, keyPair, authToken } = deriveRoomKeys(rawCode);
    await this.stop(false);
    const seq = ++this.sessionSeq;

    const localServer = net.createServer((tcp) => {
      tcp.setNoDelay(true);
      const stream = this.clientStream;
      if (!stream || stream.destroyed || this.state.status !== 'connected') { tcp.destroy(); return; }
      const connId = this.nextConnId++;
      this.clientSockets.set(connId, tcp);
      stream.write(encodeFrame(F_OPEN, connId));
      tcp.on('data', (data: Buffer) => {
        if (!this.clientStream || this.clientStream.destroyed) { tcp.destroy(); return; }
        if (!writeChunked(this.clientStream, connId, data)) {
          tcp.pause();
          this.clientStream.once('drain', () => { if (!tcp.destroyed) tcp.resume(); });
        }
      });
      const onClose = () => {
        if (this.clientSockets.delete(connId) && this.clientStream && !this.clientStream.destroyed) {
          try { this.clientStream.write(encodeFrame(F_CLOSE, connId)); } catch { /* ignore */ }
        }
      };
      tcp.on('close', onClose);
      tcp.on('error', () => { tcp.destroy(); onClose(); });
    });

    await new Promise<void>((resolve, reject) => {
      localServer.once('error', reject);
      localServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = localServer.address();
    if (!addr || typeof addr === 'string') { localServer.close(); throw new Error('Не удалось открыть локальный порт для Minecraft'); }
    this.localServer = localServer;
    const localPort = addr.port;
    const localAddress = `127.0.0.1:${localPort}`;

    this.emitState({
      mode: 'client',
      status: 'connecting',
      code: canonical,
      autoPort: true,
      hostPort: undefined,
      worldName: undefined,
      portReady: undefined,
      localAddress,
      localPort,
      hostName: undefined,
      pingMs: undefined,
      incomingOffer: undefined,
      transfer: undefined,
      error: undefined
    });

    const dht = new DHT(dhtOptions);
    this.dht = dht;

    let attempt = 0;
    const connectOnce = (isInitial: boolean) =>
      new Promise<void>((resolve, reject) => {
        if (seq !== this.sessionSeq) return resolve();
        let settled = false;
        const done = (err?: Error) => { if (settled) return; settled = true; if (err) reject(err); else resolve(); };

        const stream = dht.connect(keyPair.publicKey);
        this.clientStream = stream;
        const parser = new FrameParser();
        let welcomed = false;

        const connectTimer = setTimeout(() => {
          if (!welcomed) {
            stream.destroy();
            done(new Error('Не удалось подключиться к комнате. Проверьте код и убедитесь, что друг открыл комнату.'));
          }
        }, 25000);

        const cleanupStream = (err?: Error) => {
          clearTimeout(connectTimer);
          if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = undefined; }
          for (const sock of this.clientSockets.values()) { try { sock.destroy(); } catch { /* ignore */ } }
          this.clientSockets.clear();
          if (this.clientStream === stream) this.clientStream = undefined;

          if (!welcomed && isInitial) { done(err || new Error('Комната отклонила подключение. Проверьте правильность кода.')); return; }
          if (seq === this.sessionSeq && this.state.mode === 'client') {
            attempt++;
            if (attempt > 12) {
              this.emitState({ status: 'error', pingMs: undefined, error: 'Связь с комнатой потеряна. Попробуйте подключиться снова.' });
              return;
            }
            this.emitState({ status: 'reconnecting', pingMs: undefined });
            this.reconnectTimer = setTimeout(() => {
              if (seq === this.sessionSeq && this.state.mode === 'client') connectOnce(false).catch(() => {});
            }, Math.min(2000 * attempt, 8000));
          }
          done();
        };

        stream.once('open', () => {
          const helloPayload = Buffer.concat([authToken, Buffer.from(this.nick(), 'utf8')]);
          stream.write(encodeFrame(F_HELLO, 0, helloPayload));
        });

        stream.on('data', (chunk: Buffer) => {
          try {
            parser.push(chunk, (type, connId, payload) => {
              if (type === F_WELCOME || type === F_META) {
                const info = JSON.parse(payload.toString('utf8'));
                if (!welcomed && type === F_WELCOME) {
                  welcomed = true;
                  attempt = 0;
                  clearTimeout(connectTimer);
                  this.startLanBroadcast(localPort);
                  void this.sendOwnSkinTo(stream);
                  this.pingTimer = setInterval(() => {
                    if (stream.destroyed) return;
                    const ts = Buffer.allocUnsafe(8);
                    ts.writeDoubleBE(Date.now(), 0);
                    try { stream.write(encodeFrame(F_PING, this.state.pingMs || 0, ts)); } catch { /* ignore */ }
                  }, 5000);
                  const ts0 = Buffer.allocUnsafe(8);
                  ts0.writeDoubleBE(Date.now(), 0);
                  stream.write(encodeFrame(F_PING, 0, ts0));
                  this.game.log(`P2P: подключено к комнате ${canonical} (${localAddress})`);
                  done();
                }
                this.emitState({ status: 'connected', hostName: info.hostName, worldName: info.worldName, portReady: Boolean(info.portReady), error: undefined });
                return;
              }

              if (type === F_SKIN) {
                const decoded = decodeSkinPayload(payload);
                if (decoded && this.skins) {
                  void this.skins.setPeerSkin(decoded.name, decoded.model, decoded.png).then(() => this.emitState()).catch(() => {});
                }
                return;
              }

              if (type === F_VOICE) {
                const v = decodeVoicePayload(payload);
                if (v) {
                  const packet: VoicePacket = { from: v.from, codec: v.codec, seq: v.seq, data: v.audio.toString('base64') };
                  this.emit('voice', packet);
                }
                return;
              }

              if (type === F_WORLD_OFFER) {
                try {
                  const offer = JSON.parse(payload.toString('utf8'));
                  if (offer.transferId && offer.size > 0 && offer.size <= MAX_WORLD_TRANSFER) {
                    this.pendingIncomingOffer = offer;
                    this.emitState({ incomingOffer: { transferId: offer.transferId, worldName: offer.worldName, folderName: offer.folderName, size: offer.size, from: offer.from, mcVersion: offer.mcVersion } });
                  }
                } catch { /* ignore */ }
                return;
              }

              if (type === F_WORLD_DATA && this.incomingWorld) {
                const idLen = payload.readUInt8(0);
                const transferId = payload.subarray(1, 1 + idLen).toString('utf8');
                if (transferId === this.incomingWorld.offer.transferId) {
                  const data = Buffer.from(payload.subarray(1 + idLen));
                  const inc = this.incomingWorld;
                  inc.hash.update(data);
                  const writePos = inc.received;
                  inc.received += data.length;
                  inc.writeChain = inc.writeChain.then(() => inc.handle.write(data, 0, data.length, writePos));
                  const now = Date.now();
                  if (now - this.lastTransferUiAt > 120 || inc.received >= inc.offer.size) {
                    this.lastTransferUiAt = now;
                    this.emitState({
                      transfer: {
                        transferId,
                        direction: 'receive',
                        worldName: inc.offer.worldName,
                        sent: inc.received,
                        total: inc.offer.size,
                        status: 'transferring'
                      }
                    });
                  }
                }
                return;
              }

              if (type === F_WORLD_DONE) {
                try {
                  const { transferId } = JSON.parse(payload.toString('utf8'));
                  void this.finalizeIncomingWorld(transferId);
                } catch { /* ignore */ }
                return;
              }

              if (type === F_PONG && payload.length === 8) {
                const sentAt = payload.readDoubleBE(0);
                this.emitState({ pingMs: Math.max(1, Math.round(Date.now() - sentAt)) });
                return;
              }

              if (type === F_DATA) {
                const tcp = this.clientSockets.get(connId);
                if (tcp && !tcp.destroyed) tcp.write(payload);
                return;
              }

              if (type === F_CLOSE) {
                const tcp = this.clientSockets.get(connId);
                if (tcp) { this.clientSockets.delete(connId); tcp.end(); }
              }
            });
          } catch {
            stream.destroy();
          }
        });

        stream.on('error', (e: any) => cleanupStream(isInitial ? new Error(e?.message || 'Ошибка P2P-соединения') : undefined));
        stream.on('close', () => cleanupStream());
      });

    try {
      let initErr: any;
      for (let i = 0; i < 4; i++) {
        if (seq !== this.sessionSeq) return this.state;
        try {
          await connectOnce(true);
          return this.state;
        } catch (e: any) {
          initErr = e;
          const msg = String(e?.message || '');
          const retryable = /PEER_NOT_FOUND|PEER_CONNECTION_FAILED|HOLEPUNCH|TIMEOUT|ECONN/i.test(msg);
          if (!retryable || i === 3 || seq !== this.sessionSeq) break;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      throw initErr;
    } catch (e: any) {
      const raw = String(e?.message || '');
      const friendly = /PEER_NOT_FOUND/i.test(raw)
        ? 'Комната не найдена. Проверьте код и убедитесь, что друг открыл комнату.'
        : /PEER_CONNECTION_FAILED|HOLEPUNCH/i.test(raw)
          ? 'Не удалось установить прямое P2P-соединение (ограничение NAT/фаервола). Повторите попытку.'
          : raw || 'Не удалось подключиться к комнате';
      if (seq === this.sessionSeq) {
        await this.stop(false);
        this.emitState({ status: 'error', error: friendly });
      }
      throw new Error(friendly);
    }
  }

  async stop(stopScanner = true): Promise<MultiplayerState> {
    this.sessionSeq++;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = undefined; }
    this.stopLanBroadcast();
    if (stopScanner) this.stopLanScanner();

    for (const sock of this.clientSockets.values()) { try { sock.destroy(); } catch { /* ignore */ } }
    this.clientSockets.clear();
    if (this.localServer) { try { this.localServer.close(); } catch { /* ignore */ } this.localServer = undefined; }
    if (this.clientStream) { try { this.clientStream.destroy(); } catch { /* ignore */ } this.clientStream = undefined; }
    for (const peer of this.hostPeers.values()) {
      for (const sock of peer.sockets.values()) { try { sock.destroy(); } catch { /* ignore */ } }
      try { peer.stream.destroy(); } catch { /* ignore */ }
    }
    this.hostPeers.clear();

    if (this.incomingWorld) {
      await this.incomingWorld.handle.close().catch(() => {});
      await fs.rm(this.incomingWorld.zipPath, { force: true }).catch(() => {});
      this.incomingWorld = undefined;
    }
    this.pendingIncomingOffer = undefined;
    for (const out of this.outgoingWorlds.values()) {
      await fs.rm(out.zipPath, { force: true }).catch(() => {});
    }
    this.outgoingWorlds.clear();

    if (this.dhtServer) { try { await this.dhtServer.close(); } catch { /* ignore */ } this.dhtServer = undefined; }
    if (this.dht) { try { await this.dht.destroy(); } catch { /* ignore */ } this.dht = undefined; }

    this.manualPort = undefined;
    this.emitState({
      mode: 'idle',
      status: 'idle',
      code: undefined,
      hostPort: undefined,
      autoPort: true,
      worldName: undefined,
      portReady: undefined,
      localAddress: undefined,
      localPort: undefined,
      hostName: undefined,
      pingMs: undefined,
      incomingOffer: undefined,
      transfer: undefined,
      error: undefined
    });
    return this.state;
  }
}
