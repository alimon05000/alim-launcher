export type Loader = 'Vanilla' | 'Fabric' | 'Forge' | 'NeoForge' | 'Quilt' | 'OptiFine' | 'Forge + OptiFine';
export type Category = 'mods' | 'resourcepacks' | 'shaderpacks';
export interface Profile { id: string; name: string; minecraft: string; loader: Loader; loaderVersion: string; installedVersion?: string; installedAt?: string; lastPlayed?: string; optifine?: string }
export interface Settings { root: string; javaPath: string; ram: number; width: number; height: number; fullscreen: boolean; snapshots: boolean; legacy: boolean; downloadLimit: number; theme: 'dark' | 'light'; language: 'ru' | 'en'; afterLaunch: 'keep' | 'hide'; }
export interface State { settings: Settings; profiles: Profile[]; selected: string; account?: { name: string; uuid: string }; history: { date: string; text: string }[] }
export interface Progress { busy: boolean; phase: string; progress: number; total: number; running?: boolean; error?: string }
export interface VersionInfo { id: string; type: string; releaseTime: string; url: string; sha1?: string }
export interface UpdateState { status: string; version?: string; percent?: number; notes?: string }
export interface LanWorld { motd: string; port: number; lastSeen: number }
export interface PeerInfo { id: string; name: string; pingMs?: number; activeConns: number; connectedAt: number; voiceMuted?: boolean; voiceSpeaking?: boolean; hasSkin?: boolean; skinModel?: 'default' | 'slim' }
export interface WorldOffer { transferId: string; worldName: string; folderName: string; size: number; from: string; mcVersion?: string }
export interface WorldTransferState { transferId: string; direction: 'send' | 'receive'; worldName: string; sent: number; total: number; status: 'offering' | 'transferring' | 'extracting' | 'done' | 'error'; error?: string }
export interface MultiplayerState { mode: 'idle' | 'host' | 'client'; status: 'idle' | 'starting' | 'online' | 'connecting' | 'connected' | 'reconnecting' | 'error'; code?: string; hostPort?: number; autoPort: boolean; worldName?: string; portReady?: boolean; localAddress?: string; localPort?: number; hostName?: string; pingMs?: number; peers: PeerInfo[]; lanWorlds: LanWorld[]; incomingOffer?: WorldOffer; transfer?: WorldTransferState; syncedSkins: string[]; error?: string }
export interface VoicePacket { from: string; codec: number; seq: number; data: string }
export interface Snapshot { state: State; version: string; memory: number; progress: Progress; update: UpdateState; logs: string[]; multiplayer: MultiplayerState }
export interface Api { call<T = any>(method: string, payload?: unknown): Promise<T>; on(channel: 'progress' | 'log' | 'update' | 'multiplayer' | 'voice' | 'ptt', cb: (data: any) => void): () => void }
