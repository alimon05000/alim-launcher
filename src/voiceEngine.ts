import type { VoicePacket } from '../electron/types';

export type VoiceQuality = 'balanced' | 'hd' | 'studio';

export interface VoiceSettings {
  inputDeviceId: string;
  outputDeviceId: string;
  quality: VoiceQuality;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  noiseGateDb: number; // -65..-15 dB
  micGain: number; // 0.5..2.5
  mode: 'vad' | 'ptt';
  pttHotkey: string;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  inputDeviceId: 'default',
  outputDeviceId: 'default',
  quality: 'hd',
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  noiseGateDb: -46,
  micGain: 1.15,
  mode: 'vad',
  pttHotkey: 'F8'
};

export const CODEC_ADPCM_16K = 1;
export const CODEC_ADPCM_24K = 2;
export const CODEC_PCM16_24K = 3;

const INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];
const STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487,
  12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
];

export function encodeImaAdpcm(pcm: Int16Array): Uint8Array {
  if (!pcm.length) return new Uint8Array(0);
  const nibbles = Math.max(0, pcm.length - 1);
  const out = new Uint8Array(4 + Math.ceil(nibbles / 2));
  let predictor = pcm[0];
  let index = 0;
  // 4-byte header: predictor (int16 LE), step index (uint8), reserved (0)
  out[0] = predictor & 0xff;
  out[1] = (predictor >> 8) & 0xff;
  out[2] = index;
  out[3] = 0;

  let outPos = 4;
  let highNibble = false;
  let curByte = 0;

  for (let i = 1; i < pcm.length; i++) {
    let step = STEP_TABLE[index];
    let diff = pcm[i] - predictor;
    let code = 0;
    if (diff < 0) {
      code = 8;
      diff = -diff;
    }
    let vpdiff = step >> 3;
    if (diff >= step) {
      code |= 4;
      diff -= step;
      vpdiff += step;
    }
    step >>= 1;
    if (diff >= step) {
      code |= 2;
      diff -= step;
      vpdiff += step;
    }
    step >>= 1;
    if (diff >= step) {
      code |= 1;
      vpdiff += step;
    }
    predictor += (code & 8) ? -vpdiff : vpdiff;
    if (predictor > 32767) predictor = 32767;
    else if (predictor < -32768) predictor = -32768;

    index += INDEX_TABLE[code];
    if (index < 0) index = 0;
    else if (index > 88) index = 88;

    if (!highNibble) {
      curByte = code & 0x0f;
      highNibble = true;
    } else {
      out[outPos++] = curByte | ((code & 0x0f) << 4);
      highNibble = false;
    }
  }
  if (highNibble) out[outPos] = curByte;
  return out;
}

export function decodeImaAdpcm(bytes: Uint8Array, sampleCount: number): Float32Array {
  const out = new Float32Array(sampleCount);
  if (bytes.length < 4 || sampleCount === 0) return out;
  let predictor = (bytes[0] | (bytes[1] << 8)) << 16 >> 16;
  let index = Math.max(0, Math.min(88, bytes[2]));
  out[0] = predictor / 32768;

  let sampleIdx = 1;
  for (let i = 4; i < bytes.length && sampleIdx < sampleCount; i++) {
    const b = bytes[i];
    for (let shift = 0; shift <= 4 && sampleIdx < sampleCount; shift += 4) {
      const code = (b >> shift) & 0x0f;
      const step = STEP_TABLE[index];
      let vpdiff = step >> 3;
      if (code & 4) vpdiff += step;
      if (code & 2) vpdiff += step >> 1;
      if (code & 1) vpdiff += step >> 2;
      predictor += (code & 8) ? -vpdiff : vpdiff;
      if (predictor > 32767) predictor = 32767;
      else if (predictor < -32768) predictor = -32768;
      index += INDEX_TABLE[code];
      if (index < 0) index = 0;
      else if (index > 88) index = 88;
      out[sampleIdx++] = predictor / 32768;
    }
  }
  return out;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] || 0;
    const b = input[Math.min(idx + 1, input.length - 1)] || 0;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

function codecConfig(quality: VoiceQuality): { codec: number; rate: number; frameSamples: number } {
  if (quality === 'balanced') return { codec: CODEC_ADPCM_16K, rate: 16000, frameSamples: 320 }; // 20 ms
  if (quality === 'studio') return { codec: CODEC_PCM16_24K, rate: 24000, frameSamples: 480 }; // 20 ms
  return { codec: CODEC_ADPCM_24K, rate: 24000, frameSamples: 480 }; // 20 ms
}

interface PeerPlayback {
  gain: GainNode;
  nextTime: number;
  volume: number;
  muted: boolean;
  lastHeardAt: number;
}

export interface AudioDeviceInfo {
  deviceId: string;
  label: string;
  kind: 'audioinput' | 'audiooutput';
}

export class VoiceEngine {
  private ctx?: AudioContext;
  private stream?: MediaStream;
  private source?: MediaStreamAudioSourceNode;
  private hpFilter?: BiquadFilterNode;
  private micGainNode?: GainNode;
  private compressor?: DynamicsCompressorNode;
  private processor?: ScriptProcessorNode;
  private silentSink?: GainNode;
  private masterOut?: GainNode;
  private peers = new Map<string, PeerPlayback>();

  private settings: VoiceSettings = { ...DEFAULT_VOICE_SETTINGS };
  private running = false;
  private muted = false;
  private deafened = false;
  private pttPressed = false;
  private loopback = false;
  private speaking = false;
  private lastVoiceMs = 0;
  private seq = 0;
  private sampleQueue: number[] = [];

  private onSend?: (codec: number, seq: number, audioBase64: string) => void;
  private onLevel?: (level01: number, db: number) => void;
  private onSpeaking?: (speaking: boolean) => void;
  private onPeerSpeak?: (peerName: string, speaking: boolean) => void;
  private peerSpeakTimers = new Map<string, ReturnType<typeof setTimeout>>();

  static async listDevices(): Promise<{ inputs: AudioDeviceInfo[]; outputs: AudioDeviceInfo[] }> {
    if (!navigator.mediaDevices?.enumerateDevices) return { inputs: [], outputs: [] };
    const list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    const inputs: AudioDeviceInfo[] = [];
    const outputs: AudioDeviceInfo[] = [];
    let inIdx = 1;
    let outIdx = 1;
    for (const d of list) {
      if (d.kind === 'audioinput') {
        inputs.push({ deviceId: d.deviceId, label: d.label || `Микрофон ${inIdx++}`, kind: 'audioinput' });
      } else if (d.kind === 'audiooutput') {
        outputs.push({ deviceId: d.deviceId, label: d.label || `Динамики ${outIdx++}`, kind: 'audiooutput' });
      }
    }
    return { inputs, outputs };
  }

  get active() {
    return this.running;
  }

  async start(
    settings: VoiceSettings,
    callbacks: {
      onSend: (codec: number, seq: number, audioBase64: string) => void;
      onLevel: (level01: number, db: number) => void;
      onSpeaking: (speaking: boolean) => void;
      onPeerSpeak: (peerName: string, speaking: boolean) => void;
    }
  ) {
    await this.stop();
    this.settings = { ...settings };
    this.onSend = callbacks.onSend;
    this.onLevel = callbacks.onLevel;
    this.onSpeaking = callbacks.onSpeaking;
    this.onPeerSpeak = callbacks.onPeerSpeak;

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Микрофон недоступен в текущей среде');
    }

    const audioConstraints: MediaTrackConstraints = {
      channelCount: 1,
      echoCancellation: settings.echoCancellation,
      noiseSuppression: settings.noiseSuppression,
      autoGainControl: settings.autoGainControl
    };
    if (settings.inputDeviceId && settings.inputDeviceId !== 'default') {
      audioConstraints.deviceId = { ideal: settings.inputDeviceId };
    }

    const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    this.stream = stream;

    const ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx = ctx;
    if (ctx.state === 'suspended') await ctx.resume();

    if (settings.outputDeviceId && settings.outputDeviceId !== 'default' && typeof (ctx as any).setSinkId === 'function') {
      await (ctx as any).setSinkId(settings.outputDeviceId).catch(() => {});
    }

    const masterOut = ctx.createGain();
    masterOut.gain.value = this.deafened ? 0 : 1;
    masterOut.connect(ctx.destination);
    this.masterOut = masterOut;

    // Input DSP pipeline: Source -> 85Hz High-Pass -> Mic Gain -> Studio Compressor -> Processor
    const source = ctx.createMediaStreamSource(stream);
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 85;
    hp.Q.value = 0.7;

    const micGain = ctx.createGain();
    micGain.gain.value = settings.micGain;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -22;
    comp.knee.value = 18;
    comp.ratio.value = 4;
    comp.attack.value = 0.004;
    comp.release.value = 0.16;

    const proc = ctx.createScriptProcessor(2048, 1, 1);
    const silent = ctx.createGain();
    silent.gain.value = 0;

    source.connect(hp);
    hp.connect(micGain);
    micGain.connect(comp);
    comp.connect(proc);
    proc.connect(silent);
    silent.connect(ctx.destination);

    this.source = source;
    this.hpFilter = hp;
    this.micGainNode = micGain;
    this.compressor = comp;
    this.processor = proc;
    this.silentSink = silent;
    this.sampleQueue = [];
    this.running = true;

    proc.onaudioprocess = (ev) => {
      if (!this.running || !this.ctx) return;
      const input = ev.inputBuffer.getChannelData(0);

      // Compute RMS level & dB
      let sumSq = 0;
      for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
      const rms = Math.sqrt(sumSq / input.length);
      const db = rms > 1e-6 ? 20 * Math.log10(rms) : -96;
      const level01 = Math.max(0, Math.min(1, (db + 65) / 55));
      this.onLevel?.(this.muted ? 0 : level01, this.muted ? -96 : db);

      const now = performance.now();
      let shouldTransmit = false;
      if (!this.muted) {
        if (this.settings.mode === 'ptt') {
          shouldTransmit = this.pttPressed || this.loopback;
        } else {
          if (db >= this.settings.noiseGateDb) {
            this.lastVoiceMs = now;
            shouldTransmit = true;
          } else if (now - this.lastVoiceMs < 280) {
            // Smooth 280ms hold tail so word endings are never clipped!
            shouldTransmit = true;
          }
        }
      }

      if (shouldTransmit !== this.speaking) {
        this.speaking = shouldTransmit;
        this.onSpeaking?.(shouldTransmit);
      }

      if (!shouldTransmit) {
        this.sampleQueue.length = 0;
        return;
      }

      const cfg = codecConfig(this.settings.quality);
      const resampled = resampleLinear(input, this.ctx.sampleRate, cfg.rate);
      for (let i = 0; i < resampled.length; i++) this.sampleQueue.push(resampled[i]);

      while (this.sampleQueue.length >= cfg.frameSamples) {
        const frame = this.sampleQueue.splice(0, cfg.frameSamples);
        const pcm = new Int16Array(cfg.frameSamples);
        for (let i = 0; i < cfg.frameSamples; i++) {
          const s = Math.max(-1, Math.min(1, frame[i]));
          pcm[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
        }

        let payload: Uint8Array;
        if (cfg.codec === CODEC_PCM16_24K) {
          payload = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        } else {
          payload = encodeImaAdpcm(pcm);
        }

        const seq = (this.seq++) & 0xffff;
        const b64 = uint8ToBase64(payload);
        if (this.loopback) {
          this.playIncomingPacket({ from: '__self__', codec: cfg.codec, seq, data: b64 });
        } else {
          this.onSend?.(cfg.codec, seq, b64);
        }
      }
    };
  }

  async stop() {
    this.running = false;
    this.loopback = false;
    if (this.speaking) {
      this.speaking = false;
      this.onSpeaking?.(false);
    }
    this.onLevel?.(0, -96);
    for (const t of this.peerSpeakTimers.values()) clearTimeout(t);
    this.peerSpeakTimers.clear();
    if (this.processor) {
      this.processor.onaudioprocess = null;
      try { this.processor.disconnect(); } catch { /* ignore */ }
      this.processor = undefined;
    }
    for (const node of [this.source, this.hpFilter, this.micGainNode, this.compressor, this.silentSink, this.masterOut]) {
      try { node?.disconnect(); } catch { /* ignore */ }
    }
    this.peers.clear();
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = undefined;
    }
    if (this.ctx) {
      await this.ctx.close().catch(() => {});
      this.ctx = undefined;
    }
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    if (muted && this.speaking) {
      this.speaking = false;
      this.onSpeaking?.(false);
    }
  }

  setDeafened(deafened: boolean) {
    this.deafened = deafened;
    if (this.masterOut && this.ctx) {
      this.masterOut.gain.setTargetAtTime(deafened ? 0 : 1, this.ctx.currentTime, 0.015);
    }
  }

  setPttActive(active: boolean) {
    this.pttPressed = active;
  }

  setLoopback(enabled: boolean) {
    this.loopback = enabled;
  }

  updateLiveSettings(patch: Partial<VoiceSettings>) {
    this.settings = { ...this.settings, ...patch };
    if (this.micGainNode && this.ctx && patch.micGain !== undefined) {
      this.micGainNode.gain.setTargetAtTime(patch.micGain, this.ctx.currentTime, 0.02);
    }
    if (patch.outputDeviceId && this.ctx && typeof (this.ctx as any).setSinkId === 'function') {
      (this.ctx as any).setSinkId(patch.outputDeviceId === 'default' ? '' : patch.outputDeviceId).catch(() => {});
    }
  }

  setPeerVolume(peerName: string, volume: number) {
    const key = peerName.toLowerCase();
    const clamped = Math.max(0, Math.min(2, volume));
    const entry = this.peers.get(key);
    if (entry) {
      entry.volume = clamped;
      if (this.ctx) entry.gain.gain.setTargetAtTime(entry.muted ? 0 : clamped, this.ctx.currentTime, 0.02);
    } else if (this.ctx && this.masterOut) {
      const gain = this.ctx.createGain();
      gain.gain.value = clamped;
      gain.connect(this.masterOut);
      this.peers.set(key, { gain, nextTime: 0, volume: clamped, muted: false, lastHeardAt: 0 });
    }
  }

  setPeerMuted(peerName: string, muted: boolean) {
    const key = peerName.toLowerCase();
    const entry = this.peers.get(key);
    if (entry) {
      entry.muted = muted;
      if (this.ctx) entry.gain.gain.setTargetAtTime(muted ? 0 : entry.volume, this.ctx.currentTime, 0.02);
    } else if (this.ctx && this.masterOut) {
      const gain = this.ctx.createGain();
      gain.gain.value = muted ? 0 : 1;
      gain.connect(this.masterOut);
      this.peers.set(key, { gain, nextTime: 0, volume: 1, muted, lastHeardAt: 0 });
    }
  }

  playIncomingPacket(packet: VoicePacket) {
    if (!this.ctx || !this.masterOut || !this.running) return;
    if (this.deafened && packet.from !== '__self__') return;

    const bytes = base64ToUint8(packet.data);
    let sampleRate = 24000;
    let samples: Float32Array;

    if (packet.codec === CODEC_ADPCM_16K) {
      sampleRate = 16000;
      const count = bytes.length >= 4 ? 1 + (bytes.length - 4) * 2 : 0;
      samples = decodeImaAdpcm(bytes, count);
    } else if (packet.codec === CODEC_ADPCM_24K) {
      sampleRate = 24000;
      const count = bytes.length >= 4 ? 1 + (bytes.length - 4) * 2 : 0;
      samples = decodeImaAdpcm(bytes, count);
    } else if (packet.codec === CODEC_PCM16_24K) {
      sampleRate = 24000;
      const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
      samples = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
    } else {
      return;
    }
    if (!samples.length) return;

    const key = packet.from.toLowerCase();
    let peer = this.peers.get(key);
    if (!peer) {
      const gain = this.ctx.createGain();
      gain.gain.value = 1;
      gain.connect(this.masterOut);
      peer = { gain, nextTime: 0, volume: 1, muted: false, lastHeardAt: 0 };
      this.peers.set(key, peer);
    }

    const buffer = this.ctx.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);

    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(peer.gain);

    // Adaptive jitter buffer: start 45ms ahead on new speech burst, snap back if >220ms drift
    const now = this.ctx.currentTime;
    const targetLead = packet.from === '__self__' ? 0.12 : 0.045;
    if (peer.nextTime < now + 0.008 || peer.nextTime > now + 0.28) {
      peer.nextTime = now + targetLead;
    }
    src.start(peer.nextTime);
    peer.nextTime += buffer.duration;
    peer.lastHeardAt = performance.now();

    if (packet.from !== '__self__') {
      this.onPeerSpeak?.(packet.from, true);
      const prevTimer = this.peerSpeakTimers.get(key);
      if (prevTimer) clearTimeout(prevTimer);
      this.peerSpeakTimers.set(
        key,
        setTimeout(() => {
          this.peerSpeakTimers.delete(key);
          this.onPeerSpeak?.(packet.from, false);
        }, 320)
      );
    }
  }
}
