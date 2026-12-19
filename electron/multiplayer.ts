import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import net from 'node:net';
import dgram from 'node:dgram';
import os from 'node:os';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const DHT: any = require('hyperdht');
import type { Game } from './game';
import type { LanWorld, MultiplayerState, PeerInfo } from './types';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LAN_GROUP = '224.0.2.60';
const LAN_PORT = 4445;
const LIM_MOTD_PREFIX = 'Lim · ';
const MAX_FRAME = 262_144;
const CHUNK_SIZE = 32_768;
const MAX_PEERS = 16;

const F_HELLO = 0x01;
const F_WELCOME = 0x02;
const F_META = 0x03;
const F_OPEN = 0x04;
const F_DATA = 0x05;
const F_CLOSE = 0x06;
const F_PING = 0x07;
const F_PONG = 0x08;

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

interface HostPeer {
  id: string;
  name: string;
  stream: any;
  sockets: Map<number, net.Socket>;
  pingMs?: number;
  connectedAt: number;
  authed: boolean;
}

export class Multiplayer extends EventEmitter {
  state: MultiplayerState = {
    mode: 'idle',
    status: 'idle',
    autoPort: true,
    peers: [],
    lanWorlds: []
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

  constructor(private game: Game) {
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
          connectedAt: p.connectedAt
        })),
      lanWorlds: [...this.lanMap.values()].sort((a, b) => b.lastSeen - a.lastSeen)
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

  startLanScanner() {
    if (this.lanListener) return;
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.lanListener = sock;
      sock.on('error', () => {
        /* LAN scan is best-effort; manual port always works */
      });
      sock.on('message', (msg) => {
        const parsed = parseLanAnnouncement(msg.toString('utf8'));
        if (!parsed) return;
        const prev = this.lanMap.get(parsed.port);
        this.lanMap.set(parsed.port, { motd: parsed.motd, port: parsed.port, lastSeen: Date.now() });
        if (!prev || prev.motd !== parsed.motd) {
          this.syncHostTarget();
        }
      });
      sock.bind(LAN_PORT, () => {
        try {
          sock.addMembership(LAN_GROUP);
        } catch {
          for (const iface of Object.values(os.networkInterfaces())) {
            for (const addr of iface || []) {
              if (addr.family === 'IPv4' && !addr.internal) {
                try {
                  sock.addMembership(LAN_GROUP, addr.address);
                } catch {
                  /* ignore per-interface failure */
                }
              }
            }
          }
        }
      });
    } catch {
      /* ignore if UDP multicast is unavailable */
    }
    if (!this.lanCleanupTimer) {
      this.lanCleanupTimer = setInterval(() => {
        const now = Date.now();
        let changed = false;
        for (const [port, w] of this.lanMap) {
          if (now - w.lastSeen > 8000) {
            this.lanMap.delete(port);
            changed = true;
          }
        }
        if (changed) this.syncHostTarget();
      }, 3000);
    }
  }

  private stopLanScanner() {
    if (this.lanCleanupTimer) {
      clearInterval(this.lanCleanupTimer);
      this.lanCleanupTimer = undefined;
    }
    if (this.lanListener) {
      try {
        this.lanListener.close();
      } catch {
        /* ignore */
      }
      this.lanListener = undefined;
    }
  }

  private syncHostTarget() {
    if (this.state.mode !== 'host') {
      this.emitState();
      return;
    }
    const target = this.activeHostTarget();
    const changed = target.port !== this.state.hostPort || target.worldName !== this.state.worldName;
    this.emitState({
      hostPort: target.port,
      worldName: target.worldName,
      portReady: Boolean(target.port)
    });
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
      if (peer.authed) {
        try {
          peer.stream.write(frame);
        } catch {
          /* ignore */
        }
      }
    }
  }

  setHostPort(port?: number) {
    if (port === undefined || port === 0) {
      this.manualPort = undefined;
      this.state.autoPort = true;
    } else {
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error('Порт должен быть от 1024 до 65535');
      }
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
      error: undefined
    });

    try {
      const dht = new DHT(dhtOptions);
      this.dht = dht;
      const server = dht.createServer((stream: any) => {
        if (seq !== this.sessionSeq) {
          stream.destroy();
          return;
        }
        if (this.hostPeers.size >= MAX_PEERS) {
          stream.destroy();
          return;
        }
        const peerId = crypto.randomUUID();
        const peer: HostPeer = {
          id: peerId,
          name: 'Игрок',
          stream,
          sockets: new Map(),
          connectedAt: Date.now(),
          authed: false
        };
        this.hostPeers.set(peerId, peer);

        const parser = new FrameParser();
        const authTimeout = setTimeout(() => {
          if (!peer.authed) stream.destroy();
        }, 10000);

        const cleanupPeer = () => {
          clearTimeout(authTimeout);
          for (const sock of peer.sockets.values()) {
            try {
              sock.destroy();
            } catch {
              /* ignore */
            }
          }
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
                if (type !== F_HELLO || payload.length < 32) {
                  stream.destroy();
                  return;
                }
                const sentToken = payload.subarray(0, 32);
                if (!crypto.timingSafeEqual(sentToken, authToken)) {
                  stream.destroy();
                  return;
                }
                clearTimeout(authTimeout);
                peer.authed = true;
                peer.name = payload.subarray(32).toString('utf8').trim().slice(0, 24) || 'Игрок';
                const currentTarget = this.activeHostTarget();
                const welcome = Buffer.from(
                  JSON.stringify({
                    hostName: this.nick(),
                    worldName: currentTarget.worldName || `Мир ${this.nick()}`,
                    portReady: Boolean(currentTarget.port)
                  })
                );
                stream.write(encodeFrame(F_WELCOME, 0, welcome));
                this.game.log(`P2P: подключился друг ${peer.name}`);
                this.emitState();
                return;
              }

              if (type === F_PING) {
                if (connId > 0 && connId < 60000) {
                  peer.pingMs = connId;
                  this.emitState();
                }
                stream.write(encodeFrame(F_PONG, connId, payload));
                return;
              }

              if (type === F_OPEN) {
                const targetInfo = this.activeHostTarget();
                if (!targetInfo.port) {
                  stream.write(encodeFrame(F_CLOSE, connId));
                  return;
                }
                const tcp = net.createConnection({ host: '127.0.0.1', port: targetInfo.port });
                tcp.setNoDelay(true);
                peer.sockets.set(connId, tcp);
                this.emitState();

                tcp.on('data', (data: Buffer) => {
                  if (stream.destroyed) {
                    tcp.destroy();
                    return;
                  }
                  const ok = writeChunked(stream, connId, data);
                  if (!ok) {
                    tcp.pause();
                    stream.once('drain', () => {
                      if (!tcp.destroyed) tcp.resume();
                    });
                  }
                });

                const closeConn = () => {
                  if (peer.sockets.delete(connId)) {
                    if (!stream.destroyed) {
                      try {
                        stream.write(encodeFrame(F_CLOSE, connId));
                      } catch {
                        /* ignore */
                      }
                    }
                    this.emitState();
                  }
                };
                tcp.on('close', closeConn);
                tcp.on('error', () => {
                  tcp.destroy();
                  closeConn();
                });
                return;
              }

              if (type === F_DATA) {
                const tcp = peer.sockets.get(connId);
                if (tcp && !tcp.destroyed) tcp.write(payload);
                return;
              }

              if (type === F_CLOSE) {
                const tcp = peer.sockets.get(connId);
                if (tcp) {
                  peer.sockets.delete(connId);
                  tcp.end();
                  this.emitState();
                }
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

      this.game.log(`P2P: комната ${canonical} открыта (прямое подключение без VPN)`);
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
      sock.on('error', () => {
        /* best-effort LAN broadcast */
      });
      sock.bind(0, () => {
        try {
          sock.setBroadcast(true);
          sock.setMulticastTTL(1);
        } catch {
          /* ignore */
        }
        const announce = () => {
          if (this.state.mode !== 'client' || this.state.status !== 'connected') return;
          const label = (this.state.worldName || `Мир ${this.state.hostName || 'друга'}`).replace(/\[|\]/g, '');
          const msg = Buffer.from(`[MOTD]${LIM_MOTD_PREFIX}${label}[/MOTD][AD]${localPort}[/AD]`, 'utf8');
          sock.send(msg, LAN_PORT, LAN_GROUP, () => {});
        };
        announce();
        this.lanBroadcastTimer = setInterval(announce, 1500);
      });
    } catch {
      /* direct 127.0.0.1:port always works even if UDP multicast is blocked */
    }
  }

  private stopLanBroadcast() {
    if (this.lanBroadcastTimer) {
      clearInterval(this.lanBroadcastTimer);
      this.lanBroadcastTimer = undefined;
    }
    if (this.lanBroadcastSocket) {
      try {
        this.lanBroadcastSocket.close();
      } catch {
        /* ignore */
      }
      this.lanBroadcastSocket = undefined;
    }
  }

  async join(rawCode: string, dhtOptions?: Record<string, any>): Promise<MultiplayerState> {
    const { canonical, keyPair, authToken } = deriveRoomKeys(rawCode);
    await this.stop(false);
    const seq = ++this.sessionSeq;

    // Bind strictly to 127.0.0.1 so only Minecraft on this PC can access the tunnel.
    const localServer = net.createServer((tcp) => {
      tcp.setNoDelay(true);
      const stream = this.clientStream;
      if (!stream || stream.destroyed || this.state.status !== 'connected') {
        tcp.destroy();
        return;
      }
      const connId = this.nextConnId++;
      this.clientSockets.set(connId, tcp);
      stream.write(encodeFrame(F_OPEN, connId));

      tcp.on('data', (data: Buffer) => {
        if (!this.clientStream || this.clientStream.destroyed) {
          tcp.destroy();
          return;
        }
        const ok = writeChunked(this.clientStream, connId, data);
        if (!ok) {
          tcp.pause();
          this.clientStream.once('drain', () => {
            if (!tcp.destroyed) tcp.resume();
          });
        }
      });

      const onClose = () => {
        if (this.clientSockets.delete(connId) && this.clientStream && !this.clientStream.destroyed) {
          try {
            this.clientStream.write(encodeFrame(F_CLOSE, connId));
          } catch {
            /* ignore */
          }
        }
      };
      tcp.on('close', onClose);
      tcp.on('error', () => {
        tcp.destroy();
        onClose();
      });
    });

    await new Promise<void>((resolve, reject) => {
      localServer.once('error', reject);
      localServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = localServer.address();
    if (!addr || typeof addr === 'string') {
      localServer.close();
      throw new Error('Не удалось открыть локальный порт для Minecraft');
    }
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
      error: undefined
    });

    const dht = new DHT(dhtOptions);
    this.dht = dht;

    let attempt = 0;
    const connectOnce = (isInitial: boolean) =>
      new Promise<void>((resolve, reject) => {
        if (seq !== this.sessionSeq) return resolve();
        let settled = false;
        const done = (err?: Error) => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve();
        };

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
          if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = undefined;
          }
          for (const sock of this.clientSockets.values()) {
            try {
              sock.destroy();
            } catch {
              /* ignore */
            }
          }
          this.clientSockets.clear();
          if (this.clientStream === stream) this.clientStream = undefined;

          if (!welcomed && isInitial) {
            done(err || new Error('Комната отклонила подключение. Проверьте правильность кода.'));
            return;
          }
          if (seq === this.sessionSeq && this.state.mode === 'client') {
            attempt++;
            if (attempt > 12) {
              this.emitState({ status: 'error', pingMs: undefined, error: 'Связь с комнатой потеряна. Попробуйте подключиться снова.' });
              return;
            }
            this.emitState({ status: 'reconnecting', pingMs: undefined });
            const delay = Math.min(2000 * attempt, 8000);
            this.reconnectTimer = setTimeout(() => {
              if (seq === this.sessionSeq && this.state.mode === 'client') {
                connectOnce(false).catch(() => {
                  /* reconnect loop continues cleanly */
                });
              }
            }, delay);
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
                  this.pingTimer = setInterval(() => {
                    if (stream.destroyed) return;
                    const ts = Buffer.allocUnsafe(8);
                    ts.writeDoubleBE(Date.now(), 0);
                    try {
                      stream.write(encodeFrame(F_PING, this.state.pingMs || 0, ts));
                    } catch {
                      /* ignore */
                    }
                  }, 5000);
                  // Immediate first ping
                  const ts0 = Buffer.allocUnsafe(8);
                  ts0.writeDoubleBE(Date.now(), 0);
                  stream.write(encodeFrame(F_PING, 0, ts0));
                  this.game.log(`P2P: подключено к комнате ${canonical} (${localAddress})`);
                  done();
                }
                this.emitState({
                  status: 'connected',
                  hostName: info.hostName,
                  worldName: info.worldName,
                  portReady: Boolean(info.portReady),
                  error: undefined
                });
                return;
              }

              if (type === F_PONG && payload.length === 8) {
                const sentAt = payload.readDoubleBE(0);
                const rtt = Math.max(1, Math.round(Date.now() - sentAt));
                this.emitState({ pingMs: rtt });
                return;
              }

              if (type === F_DATA) {
                const tcp = this.clientSockets.get(connId);
                if (tcp && !tcp.destroyed) tcp.write(payload);
                return;
              }

              if (type === F_CLOSE) {
                const tcp = this.clientSockets.get(connId);
                if (tcp) {
                  this.clientSockets.delete(connId);
                  tcp.end();
                }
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
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
    this.stopLanBroadcast();
    if (stopScanner) this.stopLanScanner();

    for (const sock of this.clientSockets.values()) {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    }
    this.clientSockets.clear();

    if (this.localServer) {
      try {
        this.localServer.close();
      } catch {
        /* ignore */
      }
      this.localServer = undefined;
    }

    if (this.clientStream) {
      try {
        this.clientStream.destroy();
      } catch {
        /* ignore */
      }
      this.clientStream = undefined;
    }

    for (const peer of this.hostPeers.values()) {
      for (const sock of peer.sockets.values()) {
        try {
          sock.destroy();
        } catch {
          /* ignore */
        }
      }
      try {
        peer.stream.destroy();
      } catch {
        /* ignore */
      }
    }
    this.hostPeers.clear();

    if (this.dhtServer) {
      try {
        await this.dhtServer.close();
      } catch {
        /* ignore */
      }
      this.dhtServer = undefined;
    }

    if (this.dht) {
      try {
        await this.dht.destroy();
      } catch {
        /* ignore */
      }
      this.dht = undefined;
    }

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
      error: undefined
    });
    return this.state;
  }
}
