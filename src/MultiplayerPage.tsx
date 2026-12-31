import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  HeadphoneOff,
  Headphones,
  Link2,
  LoaderCircle,
  Mic,
  MicOff,
  PackageCheck,
  Power,
  Radio,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  Users,
  Volume2,
  VolumeX,
  Wifi
} from 'lucide-react';
import { api, formatBytes } from './api';
import {
  DEFAULT_VOICE_SETTINGS,
  VoiceEngine,
  type AudioDeviceInfo,
  type VoiceQuality,
  type VoiceSettings
} from './voiceEngine';
import type { MultiplayerState, Profile, VoicePacket } from '../electron/types';

interface Props {
  mp: MultiplayerState;
  profile?: Profile;
  accountName?: string;
  notify: (text: string, error?: boolean) => void;
  onSync: (next: MultiplayerState) => void;
}

const VOICE_STORAGE_KEY = 'lim_voice_settings_v2';
const PTT_HOTKEYS = ['F8', 'F9', 'Alt+V', 'Alt+T', 'Insert', 'ScrollLock'];

function loadVoiceSettings(): VoiceSettings {
  try {
    const parsed = JSON.parse(localStorage.getItem(VOICE_STORAGE_KEY) || '{}');
    return { ...DEFAULT_VOICE_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_VOICE_SETTINGS };
  }
}

export function MultiplayerPage({ mp, profile, accountName, notify, onSync }: Props) {
  const [joinCode, setJoinCode] = useState('');
  const [portInput, setPortInput] = useState(mp.hostPort ? String(mp.hostPort) : '');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<'code' | 'addr' | null>(null);

  // Voice Chat state
  const engineRef = useRef<VoiceEngine | null>(null);
  const [voiceJoined, setVoiceJoined] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [pttActive, setPttActive] = useState(false);
  const [loopback, setLoopback] = useState(false);
  const [showVoiceSettings, setShowVoiceSettings] = useState(false);
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings>(() => loadVoiceSettings());
  const [devices, setDevices] = useState<{ inputs: AudioDeviceInfo[]; outputs: AudioDeviceInfo[] }>({ inputs: [], outputs: [] });
  const [micLevel, setMicLevel] = useState(0);
  const [micDb, setMicDb] = useState(-96);
  const [selfSpeaking, setSelfSpeaking] = useState(false);
  const [peerSpeaking, setPeerSpeaking] = useState<Record<string, boolean>>({});
  const [peerVolumes, setPeerVolumes] = useState<Record<string, number>>({});
  const [peerMutedMap, setPeerMutedMap] = useState<Record<string, boolean>>({});

  // World Handoff state
  const [worlds, setWorlds] = useState<{ folder: string; name: string; version: string }[]>([]);
  const [handoffWorld, setHandoffWorld] = useState('');
  const [handoffPeer, setHandoffPeer] = useState('all');
  const [handoffBusy, setHandoffBusy] = useState(false);

  const isRoomActive = (mp.mode === 'host' && mp.status === 'online') || (mp.mode === 'client' && mp.status === 'connected');

  useEffect(() => {
    api.call<MultiplayerState>('mp.scan').then(onSync).catch(() => {});
  }, [onSync]);

  // Load profile worlds for Host World Handoff
  useEffect(() => {
    if (!profile || mp.mode !== 'host') return;
    api.call<{ folder: string; name: string; version: string }[]>('maps.list', profile.id)
      .then((list) => {
        setWorlds(list);
        if (list.length && !list.some((w) => w.folder === handoffWorld)) {
          setHandoffWorld(list[0].folder);
        }
      })
      .catch(() => {});
  }, [profile?.id, mp.mode]);

  // Load available microphones & speakers
  const refreshDevices = async () => {
    const found = await VoiceEngine.listDevices();
    setDevices(found);
  };

  useEffect(() => {
    refreshDevices();
  }, [showVoiceSettings, voiceJoined]);

  // Persist voice settings
  useEffect(() => {
    try {
      localStorage.setItem(VOICE_STORAGE_KEY, JSON.stringify(voiceSettings));
    } catch { /* ignore */ }
  }, [voiceSettings]);

  // Stop voice chat cleanly if room closes or component unmounts
  useEffect(() => {
    if (!isRoomActive && voiceJoined) {
      engineRef.current?.stop().catch(() => {});
      setVoiceJoined(false);
      setLoopback(false);
      setPttActive(false);
      api.call('mp.pttHotkey', { enabled: false }).catch(() => {});
    }
  }, [isRoomActive, voiceJoined]);

  useEffect(() => {
    return () => {
      engineRef.current?.stop().catch(() => {});
      api.call('mp.pttHotkey', { enabled: false }).catch(() => {});
    };
  }, []);

  // Subscribe to incoming P2P voice frames & global Push-to-Talk hotkey events
  useEffect(() => {
    const unsubVoice = api.on('voice', (pkt: VoicePacket) => {
      engineRef.current?.playIncomingPacket(pkt);
    });
    const unsubPtt = api.on('ptt', (ev: { active?: boolean; toggle?: boolean }) => {
      if (!engineRef.current?.active) return;
      setPttActive((prev) => {
        const next = ev.toggle ? !prev : Boolean(ev.active);
        engineRef.current?.setPttActive(next);
        return next;
      });
    });
    return () => {
      unsubVoice();
      unsubPtt();
    };
  }, []);

  // Register global PTT shortcut when voice is active in PTT mode
  useEffect(() => {
    if (voiceJoined && voiceSettings.mode === 'ptt') {
      api.call('mp.pttHotkey', { enabled: true, accelerator: voiceSettings.pttHotkey }).catch(() => {});
    } else {
      api.call('mp.pttHotkey', { enabled: false }).catch(() => {});
      setPttActive(false);
      engineRef.current?.setPttActive(false);
    }
  }, [voiceJoined, voiceSettings.mode, voiceSettings.pttHotkey]);

  const startVoice = async (customSettings = voiceSettings) => {
    setVoiceBusy(true);
    try {
      if (!engineRef.current) engineRef.current = new VoiceEngine();
      await engineRef.current.start(customSettings, {
        onSend: (codec, seq, audioBase64) => {
          api.call('mp.voiceSend', { codec, seq, data: audioBase64 }).catch(() => {});
        },
        onLevel: (lvl, db) => {
          setMicLevel(lvl);
          setMicDb(Math.round(db));
        },
        onSpeaking: (sp) => {
          setSelfSpeaking(sp);
          api.call('mp.voiceState', { muted, speaking: sp }).catch(() => {});
        },
        onPeerSpeak: (peerName, sp) => {
          setPeerSpeaking((prev) => (prev[peerName] === sp ? prev : { ...prev, [peerName]: sp }));
        }
      });
      engineRef.current.setMuted(muted);
      engineRef.current.setDeafened(deafened);
      setVoiceJoined(true);
      await refreshDevices();
      notify('Голосовой чат подключён напрямую по P2P!');
    } catch (e: any) {
      notify(e?.message || 'Не удалось получить доступ к микрофону', true);
    } finally {
      setVoiceBusy(false);
    }
  };

  const stopVoice = async () => {
    await engineRef.current?.stop();
    setVoiceJoined(false);
    setLoopback(false);
    setSelfSpeaking(false);
    setMicLevel(0);
    setMicDb(-96);
    api.call('mp.voiceState', { muted: true, speaking: false }).catch(() => {});
    api.call('mp.pttHotkey', { enabled: false }).catch(() => {});
  };

  const updateVoiceSetting = <K extends keyof VoiceSettings>(key: K, value: VoiceSettings[K]) => {
    const next = { ...voiceSettings, [key]: value };
    setVoiceSettings(next);
    const needsRestart = ['inputDeviceId', 'echoCancellation', 'noiseSuppression', 'autoGainControl'].includes(key);
    if (voiceJoined) {
      if (needsRestart) {
        void startVoice(next);
      } else {
        engineRef.current?.updateLiveSettings({ [key]: value });
      }
    }
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    engineRef.current?.setMuted(next);
    api.call('mp.voiceState', { muted: next, speaking: false }).catch(() => {});
  };

  const toggleDeafen = () => {
    const next = !deafened;
    setDeafened(next);
    engineRef.current?.setDeafened(next);
    if (next && !muted) {
      setMuted(true);
      engineRef.current?.setMuted(true);
      api.call('mp.voiceState', { muted: true, speaking: false }).catch(() => {});
    }
  };

  const toggleLoopback = () => {
    const next = !loopback;
    setLoopback(next);
    engineRef.current?.setLoopback(next);
  };

  const setPeerVol = (name: string, pct: number) => {
    setPeerVolumes((prev) => ({ ...prev, [name]: pct }));
    engineRef.current?.setPeerVolume(name, pct / 100);
  };

  const togglePeerMute = (name: string) => {
    const next = !peerMutedMap[name];
    setPeerMutedMap((prev) => ({ ...prev, [name]: next }));
    engineRef.current?.setPeerMuted(name, next);
  };

  // All peers known in voice (Host sees mp.peers; Client sees mp.hostName + any relayed speakers)
  const voiceParticipants = useMemo(() => {
    const names = new Set<string>();
    if (mp.mode === 'host') {
      for (const p of mp.peers) names.add(p.name);
    } else if (mp.mode === 'client') {
      if (mp.hostName) names.add(mp.hostName);
      for (const k of Object.keys(peerSpeaking)) names.add(k);
    }
    return [...names];
  }, [mp.mode, mp.peers, mp.hostName, peerSpeaking]);

  const copyText = async (text: string, kind: 'code' | 'addr', label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      notify(label);
      setTimeout(() => setCopied((cur) => (cur === kind ? null : cur)), 2000);
    } catch {
      notify('Не удалось скопировать в буфер обмена', true);
    }
  };

  const run = async (fn: () => Promise<MultiplayerState>, okMsg?: string) => {
    setBusy(true);
    try {
      const next = await fn();
      onSync(next);
      if (okMsg) notify(okMsg);
    } catch (e: any) {
      notify(e.message || 'Ошибка P2P-соединения', true);
    } finally {
      setBusy(false);
    }
  };

  const startHost = () => {
    const trimmed = portInput.trim();
    const parsedPort = trimmed ? Number(trimmed) : undefined;
    if (trimmed && (!Number.isInteger(parsedPort) || parsedPort! < 1024 || parsedPort! > 65535)) {
      notify('Укажите корректный порт от 1024 до 65535 или оставьте поле пустым', true);
      return;
    }
    run(() => api.call<MultiplayerState>('mp.host', { port: parsedPort }), 'Комната создана! Отправьте код друзьям.');
  };

  const applyPort = () => {
    const trimmed = portInput.trim();
    const parsedPort = trimmed ? Number(trimmed) : 0;
    if (trimmed && (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535)) {
      notify('Укажите порт от 1024 до 65535 или очистите поле для автопоиска', true);
      return;
    }
    run(() => api.call<MultiplayerState>('mp.setPort', parsedPort), parsedPort ? `Порт установлен: ${parsedPort}` : 'Включён автопоиск LAN-мира');
  };

  const startJoin = () => {
    if (!joinCode.trim()) {
      notify('Введите код комнаты друга', true);
      return;
    }
    run(() => api.call<MultiplayerState>('mp.join', joinCode.trim()), 'Подключено к комнате друга!');
  };

  const stopSession = async () => {
    await stopVoice();
    await run(() => api.call<MultiplayerState>('mp.stop'), mp.mode === 'host' ? 'Комната закрыта' : 'Отключено от комнаты');
  };

  const sendWorldHandoff = async () => {
    if (!profile || !handoffWorld) {
      notify('Выберите мир для передачи другу', true);
      return;
    }
    setHandoffBusy(true);
    try {
      await api.call('mp.sendWorld', {
        profileId: profile.id,
        folder: handoffWorld,
        peerId: handoffPeer === 'all' ? undefined : handoffPeer
      });
      notify('Предложение передачи мира отправлено! Ждём подтверждения друга.');
    } catch (e: any) {
      notify(e?.message || 'Не удалось отправить мир', true);
    } finally {
      setHandoffBusy(false);
    }
  };

  const respondWorldOffer = async (accept: boolean) => {
    setHandoffBusy(true);
    try {
      const next = await api.call<MultiplayerState>('mp.respondWorld', { accept, profileId: profile?.id });
      onSync(next);
      if (accept) notify('Принимаем мир от друга…');
    } catch (e: any) {
      notify(e?.message || 'Ошибка приёма мира', true);
    } finally {
      setHandoffBusy(false);
    }
  };

  const statusLabels: Record<MultiplayerState['status'], string> = {
    idle: 'Не активно',
    starting: 'Запуск P2P-сети…',
    online: 'Комната активна · прямое соединение',
    connecting: 'Поиск комнаты и проброс NAT…',
    connected: 'Подключено напрямую',
    reconnecting: 'Переподключение к другу…',
    error: 'Ошибка подключения'
  };

  const gatePct = Math.max(0, Math.min(100, ((voiceSettings.noiseGateDb + 65) / 55) * 100));

  const renderVoiceCard = () => (
    <section className="glass voice-card">
      <div className="voice-head">
        <div>
          <span className="eyebrow">ВСТРОЕННЫЙ ГОЛОСОВОЙ ЧАТ · P2P ШИФРОВАНИЕ</span>
          <h3><Mic size={17} /> Голосовая связь с друзьями</h3>
        </div>
        <div className="voice-head-actions">
          <button
            type="button"
            className={showVoiceSettings ? 'selected' : ''}
            onClick={() => setShowVoiceSettings((v) => !v)}
          >
            <Settings2 size={15} /> Настройки голоса
          </button>
          {!voiceJoined ? (
            <button type="button" className="primary" disabled={voiceBusy} onClick={() => startVoice()}>
              {voiceBusy ? <LoaderCircle size={15} className="spin" /> : <Mic size={15} />}
              Войти в голос
            </button>
          ) : (
            <button type="button" className="danger" onClick={stopVoice}>
              <MicOff size={15} /> Выйти из голоса
            </button>
          )}
        </div>
      </div>

      {voiceJoined && (
        <>
          <div className="voice-bar">
            <div className="voice-quick-btns">
              <button type="button" className={muted ? 'danger' : 'selected'} onClick={toggleMute}>
                {muted ? <MicOff size={15} /> : <Mic size={15} />}
                {muted ? 'Микрофон выкл' : 'Микрофон вкл'}
              </button>
              <button type="button" className={deafened ? 'danger' : ''} onClick={toggleDeafen}>
                {deafened ? <HeadphoneOff size={15} /> : <Headphones size={15} />}
                {deafened ? 'Звук выкл' : 'Слышу друзей'}
              </button>
              {voiceSettings.mode === 'ptt' && (
                <button
                  type="button"
                  className={pttActive ? 'primary' : ''}
                  onClick={() => {
                    const next = !pttActive;
                    setPttActive(next);
                    engineRef.current?.setPttActive(next);
                  }}
                >
                  <Radio size={14} />
                  {pttActive ? `Передача идёт (${voiceSettings.pttHotkey})` : `Нажми ${voiceSettings.pttHotkey} для речи`}
                </button>
              )}
            </div>

            <div className="voice-meter-box">
              <div className="voice-meter-labels">
                <span className={selfSpeaking ? 'voice-speaking-label' : ''}>
                  {selfSpeaking ? '● В эфире' : voiceSettings.mode === 'ptt' ? `PTT: ${voiceSettings.pttHotkey}` : 'Тишина'}
                </span>
                <small>{micDb > -90 ? `${micDb} дБ` : '—'} · {voiceSettings.quality === 'studio' ? 'Студия 24 кГц' : voiceSettings.quality === 'hd' ? 'HD 24 кГц' : 'Эконом 16 кГц'}</small>
              </div>
              <div className="voice-meter-track">
                <i style={{ width: `${Math.round(micLevel * 100)}%` }} className={selfSpeaking ? 'active' : ''} />
                {voiceSettings.mode === 'vad' && (
                  <b className="voice-gate-mark" style={{ left: `${gatePct}%` }} title={`Порог шума: ${voiceSettings.noiseGateDb} дБ`} />
                )}
              </div>
            </div>
          </div>

          {voiceParticipants.length > 0 && (
            <div className="voice-peers">
              {voiceParticipants.map((name) => {
                const speaking = Boolean(peerSpeaking[name] || mp.peers.find((p) => p.name === name)?.voiceSpeaking);
                const vol = peerVolumes[name] ?? 100;
                const pMuted = Boolean(peerMutedMap[name]);
                return (
                  <div key={name} className={`voice-peer-row ${speaking ? 'speaking' : ''}`}>
                    <span className={`voice-avatar-dot ${speaking ? 'speaking' : ''}`} />
                    <b>{name}</b>
                    <small>{speaking ? 'Говорит…' : 'В голосе'}</small>
                    <input
                      type="range"
                      aria-label={`Громкость ${name}`}
                      min={0}
                      max={200}
                      step={5}
                      value={pMuted ? 0 : vol}
                      onChange={(e) => setPeerVol(name, Number(e.target.value))}
                    />
                    <span className="voice-vol-pct">{pMuted ? '0%' : `${vol}%`}</span>
                    <button type="button" className="icon-btn" title={pMuted ? 'Включить звук друга' : 'Заглушить друга'} onClick={() => togglePeerMute(name)}>
                      {pMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {showVoiceSettings && (
        <div className="voice-settings-panel">
          <div className="form-row">
            <label>
              Микрофон
              <select value={voiceSettings.inputDeviceId} onChange={(e) => updateVoiceSetting('inputDeviceId', e.target.value)}>
                <option value="default">Системный по умолчанию</option>
                {devices.inputs.map((d) => <option value={d.deviceId} key={d.deviceId}>{d.label}</option>)}
              </select>
            </label>
            <label>
              Наушники / динамики
              <select value={voiceSettings.outputDeviceId} onChange={(e) => updateVoiceSetting('outputDeviceId', e.target.value)}>
                <option value="default">Системный по умолчанию</option>
                {devices.outputs.map((d) => <option value={d.deviceId} key={d.deviceId}>{d.label}</option>)}
              </select>
            </label>
          </div>

          <div className="form-row">
            <label>
              Качество голоса
              <select value={voiceSettings.quality} onChange={(e) => updateVoiceSetting('quality', e.target.value as VoiceQuality)}>
                <option value="balanced">Эконом · 16 кГц (минимум трафика)</option>
                <option value="hd">HD Чёткий · 24 кГц (рекомендуется)</option>
                <option value="studio">Студия · PCM 24 кГц (максимальная чёткость)</option>
              </select>
            </label>
            <label>
              Режим активации
              <select value={voiceSettings.mode} onChange={(e) => updateVoiceSetting('mode', e.target.value as 'vad' | 'ptt')}>
                <option value="vad">По голосу (с порогом шума)</option>
                <option value="ptt">По кнопке (Push-to-Talk в игре)</option>
              </select>
            </label>
            {voiceSettings.mode === 'ptt' && (
              <label>
                Клавиша PTT (работает в Minecraft)
                <select value={voiceSettings.pttHotkey} onChange={(e) => updateVoiceSetting('pttHotkey', e.target.value)}>
                  {PTT_HOTKEYS.map((k) => <option value={k} key={k}>{k}</option>)}
                </select>
              </label>
            )}
          </div>

          <div className="form-row">
            <label>
              Порог шума (Noise Gate): <b>{voiceSettings.noiseGateDb} дБ</b>
              <input
                type="range"
                min={-65}
                max={-15}
                step={1}
                value={voiceSettings.noiseGateDb}
                onChange={(e) => updateVoiceSetting('noiseGateDb', Number(e.target.value))}
              />
            </label>
            <label>
              Усиление микрофона: <b>{Math.round(voiceSettings.micGain * 100)}%</b>
              <input
                type="range"
                min={0.5}
                max={2.5}
                step={0.05}
                value={voiceSettings.micGain}
                onChange={(e) => updateVoiceSetting('micGain', Number(e.target.value))}
              />
            </label>
          </div>

          <div className="voice-dsp-row">
            <label className="check-row"><input type="checkbox" checked={voiceSettings.noiseSuppression} onChange={(e) => updateVoiceSetting('noiseSuppression', e.target.checked)} />Шумоподавление (убирает клавиатуру и шум)</label>
            <label className="check-row"><input type="checkbox" checked={voiceSettings.echoCancellation} onChange={(e) => updateVoiceSetting('echoCancellation', e.target.checked)} />Эхоподавление</label>
            <label className="check-row"><input type="checkbox" checked={voiceSettings.autoGainControl} onChange={(e) => updateVoiceSetting('autoGainControl', e.target.checked)} />Авто-выравнивание громкости (AGC)</label>
          </div>

          <div className="voice-test-row">
            <button type="button" className={loopback ? 'primary' : ''} disabled={!voiceJoined} onClick={toggleLoopback}>
              <Headphones size={15} /> {loopback ? 'Остановить тест микрофона' : 'Проверить микрофон (услышать себя)'}
            </button>
            {!voiceJoined && <small>Сначала нажмите «Войти в голос», чтобы протестировать микрофон.</small>}
          </div>
        </div>
      )}
    </section>
  );

  const renderSkinsBanner = () => (
    <div className="mp-skins-banner">
      <Sparkles size={15} />
      <div>
        <b>Синхронизация скинов друзей включена автоматически</b>
        <small>
          {mp.syncedSkins?.length
            ? `Загружены скины друзей: ${mp.syncedSkins.join(', ')}. Друзья видят ваш скин из редактора в игре без сторонних серверов!`
            : 'Как только друзья подключатся к комнате, их скины из редактора Lim Launcher автоматически появятся у всех участников (на Fabric/Forge/NeoForge/Quilt).'}
        </small>
      </div>
    </div>
  );

  const renderTransferProgress = () => {
    const tr = mp.transfer;
    if (!tr) return null;
    const pct = tr.total > 0 ? Math.min(100, Math.round((tr.sent / tr.total) * 100)) : 0;
    const stateText: Record<typeof tr.status, string> = {
      offering: 'Ожидание подтверждения друга…',
      transferring: tr.direction === 'send' ? `Отправка мира: ${pct}%` : `Загрузка мира: ${pct}%`,
      extracting: 'Проверка SHA-256 и распаковка в сохранения…',
      done: tr.direction === 'send' ? 'Мир успешно передан другу!' : 'Мир сохранён! Откройте «Одиночная игра» в Minecraft — можно играть в соло!',
      error: tr.error || 'Ошибка передачи мира'
    };
    return (
      <div className={`handoff-progress ${tr.status === 'error' ? 'error-text' : ''}`}>
        <div className="handoff-progress-head">
          <b><PackageCheck size={15} /> {tr.worldName}</b>
          <small>{stateText[tr.status]} {tr.total > 0 ? `(${formatBytes(tr.sent)} / ${formatBytes(tr.total)})` : ''}</small>
        </div>
        {['transferring', 'extracting'].includes(tr.status) && (
          <div className="progress-track"><i style={{ width: `${tr.status === 'extracting' ? 100 : pct}%` }} /></div>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="page-title">
        <span className="eyebrow">ПРЯМОЕ СОЕДИНЕНИЕ P2P · ГОЛОСОВОЙ ЧАТ · СКИНЫ · ПЕРЕДАЧА МИРА</span>
        <h1>Игра с друзьями</h1>
        <p>Подключайтесь напрямую без Radmin VPN и Hamachi, общайтесь в встроенном голосовом чате, видьте скины друг друга и передавайте мир другу для продолжения в соло.</p>
      </div>

      {!accountName && (
        <p className="notice">Совет: задайте себе уникальный ник в разделе «Аккаунт», чтобы у вас с друзьями были разные имена и скины в мире.</p>
      )}

      {mp.error && <p className="notice error-text">{mp.error}</p>}

      {mp.mode === 'idle' && (
        <div className="mp-grid">
          <section className="glass mp-card">
            <div className="mp-card-head">
              <div className="mp-icon"><Radio size={22} /></div>
              <div>
                <span className="eyebrow">ДЛЯ ХОСТА</span>
                <h2>Открыть свой мир</h2>
              </div>
            </div>
            <p className="mp-desc">Создайте приватную P2P-комнату с голосовым чатом, синхронизацией скинов и передачей мира друзьям.</p>

            {mp.lanWorlds.length > 0 ? (
              <div className="mp-lan-found">
                <Wifi size={15} />
                <div>
                  <b>Обнаружен мир: {mp.lanWorlds[0].motd}</b>
                  <small>Порт {mp.lanWorlds[0].port} — подхватится автоматически</small>
                </div>
              </div>
            ) : (
              <div className="mp-lan-wait">
                <Wifi size={15} />
                <span>Автопоиск: откройте мир в Minecraft → «Открыть для сети»</span>
              </div>
            )}

            <label className="mp-field">
              <span>Порт мира <small>(необязательно — определяется сам)</small></span>
              <input
                type="text"
                inputMode="numeric"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="Автоопределение (например, 54321)"
                value={portInput}
                onChange={(e) => setPortInput(e.target.value.replace(/[^\d]/g, '').slice(0, 5))}
              />
            </label>

            <button type="button" className="primary mp-cta" disabled={busy} onClick={startHost}>
              {busy ? <LoaderCircle size={17} className="spin" /> : <Radio size={17} />}
              Создать комнату
            </button>

            <ol className="mp-steps">
              <li>Зайдите в мир Minecraft и нажмите <b>Esc → Открыть для сети</b>.</li>
              <li>Нажмите <b>Создать комнату</b> и отправьте код друзьям.</li>
              <li>Общайтесь в встроенном голосовом чате и делитесь миром в 1 клик.</li>
            </ol>
          </section>

          <section className="glass mp-card">
            <div className="mp-card-head">
              <div className="mp-icon"><Link2 size={22} /></div>
              <div>
                <span className="eyebrow">ДЛЯ ДРУГА</span>
                <h2>Подключиться к другу</h2>
              </div>
            </div>
            <p className="mp-desc">Введите код комнаты, который прислал хост. Мир, голосовой чат и скины друзей подключатся напрямую.</p>

            <label className="mp-field">
              <span>Код комнаты</span>
              <input
                type="text"
                className="mp-code-input"
                autoCorrect="off"
                autoCapitalize="characters"
                spellCheck={false}
                placeholder="LIM-XXXX-XXXX-XXXX"
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !busy && joinCode.trim()) startJoin();
                }}
              />
            </label>

            <button type="button" className="primary mp-cta" disabled={busy || !joinCode.trim()} onClick={startJoin}>
              {busy ? <LoaderCircle size={17} className="spin" /> : <Link2 size={17} />}
              Подключиться к комнате
            </button>

            <ol className="mp-steps">
              <li>Вставьте код комнаты и нажмите <b>Подключиться</b>.</li>
              <li>Запустите ту же версию Minecraft (для скинов друзей — Fabric/Forge/NeoForge).</li>
              <li>Откройте <b>Сетевая игра</b> — мир друга появится в списке сам.</li>
            </ol>
          </section>
        </div>
      )}

      {mp.mode === 'host' && (
        <div className="mp-active">
          <section className="glass mp-hero">
            <div className="mp-hero-top">
              <div>
                <span className="eyebrow">КОМНАТА ХОСТА · P2P ШИФРОВАНИЕ</span>
                <h2>Код комнаты для друзей</h2>
              </div>
              <span className={`tag mp-status-tag ${mp.status === 'online' ? 'live' : ''}`}>
                <span className="dot" />
                {statusLabels[mp.status]}
              </span>
            </div>

            <div className="mp-code-box">
              <code>{mp.code}</code>
              <button
                type="button"
                className="primary"
                onClick={() => mp.code && copyText(mp.code, 'code', 'Код комнаты скопирован')}
              >
                {copied === 'code' ? <Check size={16} /> : <Copy size={16} />}
                {copied === 'code' ? 'Скопировано' : 'Копировать код'}
              </button>
            </div>

            <div className="mp-target-row">
              {mp.portReady && mp.hostPort ? (
                <div className="mp-lan-found">
                  <Wifi size={16} />
                  <div>
                    <b>Мир готов к входу: {mp.worldName || `порт ${mp.hostPort}`}</b>
                    <small>Локальный порт Minecraft: {mp.hostPort} ({mp.autoPort ? 'автоопределение' : 'указан вручную'})</small>
                  </div>
                </div>
              ) : (
                <div className="mp-lan-wait">
                  <LoaderCircle size={16} className="spin" />
                  <span>Ожидание мира: в Minecraft нажмите <b>Esc → Открыть для сети</b>, либо укажите порт вручную</span>
                </div>
              )}

              <div className="mp-port-override">
                <input
                  type="text"
                  inputMode="numeric"
                  placeholder="Порт (пусто = авто)"
                  value={portInput}
                  onChange={(e) => setPortInput(e.target.value.replace(/[^\d]/g, '').slice(0, 5))}
                />
                <button type="button" disabled={busy} onClick={applyPort}>Применить</button>
              </div>
            </div>

            {renderSkinsBanner()}

            <div className="mp-hero-actions">
              <span className="mp-shield"><ShieldCheck size={15} /> Без Radmin VPN, без Hamachi, без сторонних серверов</span>
              <button type="button" className="danger" disabled={busy} onClick={stopSession}>
                <Power size={15} /> Закрыть комнату
              </button>
            </div>
          </section>

          {renderVoiceCard()}

          <div className="mp-dual-row">
            <section className="glass mp-peers-card">
              <div className="mp-peers-head">
                <h3><Users size={17} /> Подключённые друзья</h3>
                <span className="tag">{mp.peers.length} онлайн</span>
              </div>
              {mp.peers.length === 0 ? (
                <div className="empty-inline">Пока никого нет. Отправьте код комнаты друзьям — они появятся здесь сразу после подключения.</div>
              ) : (
                <div className="mp-peers-list">
                  {mp.peers.map((peer) => (
                    <div className="mp-peer-row" key={peer.id}>
                      <div className={`mp-peer-dot ${peer.voiceSpeaking ? 'speaking' : ''}`} />
                      <div>
                        <b>{peer.name}</b>
                        <small>
                          {peer.activeConns > 0 ? 'В мире Minecraft' : 'Подключён к комнате'}
                          {peer.hasSkin ? ' · Скин синхронизирован' : ''}
                        </small>
                      </div>
                      <span className="tag">{peer.pingMs ? `${peer.pingMs} мс` : 'P2P'}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="glass handoff-card">
              <div className="mp-peers-head">
                <h3><Send size={17} /> Передать мир другу</h3>
                <span className="tag">Для игры в соло</span>
              </div>
              <p className="mp-desc">Если вы уходите, передайте ваш мир другу напрямую по P2P — он сохранится у него в «Одиночной игре» и он сможет продолжить играть один или открыть комнату сам.</p>

              <div className="handoff-controls">
                <label className="mp-field">
                  <span>Мир из сборки «{profile?.name || 'не выбрана'}»</span>
                  <select value={handoffWorld} onChange={(e) => setHandoffWorld(e.target.value)} disabled={!worlds.length}>
                    {!worlds.length && <option value="">Нет сохранённых миров</option>}
                    {worlds.map((w) => <option value={w.folder} key={w.folder}>{w.name} ({w.version || 'Java'})</option>)}
                  </select>
                </label>

                <label className="mp-field">
                  <span>Кому передать</span>
                  <select value={handoffPeer} onChange={(e) => setHandoffPeer(e.target.value)} disabled={!mp.peers.length}>
                    <option value="all">Всем друзьям в комнате ({mp.peers.length})</option>
                    {mp.peers.map((p) => <option value={p.id} key={p.id}>{p.name}</option>)}
                  </select>
                </label>

                <button
                  type="button"
                  className="primary"
                  disabled={handoffBusy || !worlds.length || !mp.peers.length}
                  onClick={sendWorldHandoff}
                >
                  {handoffBusy ? <LoaderCircle size={15} className="spin" /> : <Send size={15} />}
                  Передать мир по P2P
                </button>
              </div>
              {renderTransferProgress()}
            </section>
          </div>
        </div>
      )}

      {mp.mode === 'client' && (
        <div className="mp-active">
          <section className="glass mp-hero">
            <div className="mp-hero-top">
              <div>
                <span className="eyebrow">ПОДКЛЮЧЕНИЕ К ДРУГУ · {mp.code}</span>
                <h2>{mp.worldName || (mp.hostName ? `Мир игрока ${mp.hostName}` : 'Подключение к комнате…')}</h2>
              </div>
              <span className={`tag mp-status-tag ${mp.status === 'connected' ? 'live' : ''}`}>
                <span className="dot" />
                {statusLabels[mp.status]}
                {mp.pingMs ? ` · ${mp.pingMs} мс` : ''}
              </span>
            </div>

            {mp.localAddress && (
              <div className="mp-code-box">
                <div>
                  <small className="mp-addr-label">АДРЕС ДЛЯ MINECRAFT → СЕТЕВАЯ ИГРА</small>
                  <code>{mp.localAddress}</code>
                </div>
                <button
                  type="button"
                  className="primary"
                  onClick={() => mp.localAddress && copyText(mp.localAddress, 'addr', 'Адрес скопирован! Вставьте в «Сетевая игра»')}
                >
                  {copied === 'addr' ? <Check size={16} /> : <Copy size={16} />}
                  {copied === 'addr' ? 'Скопировано' : 'Копировать адрес'}
                </button>
              </div>
            )}

            {mp.status === 'connected' && mp.portReady && (
              <div className="mp-lan-found">
                <Wifi size={16} />
                <div>
                  <b>Готово! Можно заходить в Minecraft</b>
                  <small>Откройте «Сетевая игра» — мир друга автоматически появится в локальной сети, либо подключитесь по адресу {mp.localAddress}</small>
                </div>
              </div>
            )}

            {mp.status === 'connected' && !mp.portReady && (
              <p className="notice">Вы подключены к комнате игрока <b>{mp.hostName || 'хоста'}</b>, но мир ещё не открыт для сети. Попросите друга нажать в Minecraft «Открыть для сети».</p>
            )}

            {renderSkinsBanner()}

            <div className="mp-hero-actions">
              <span className="mp-shield"><ShieldCheck size={15} /> Прямое шифрованное соединение P2P · лаунчер держите открытым во время игры</span>
              <button type="button" className="danger" disabled={busy} onClick={stopSession}>
                <Power size={15} /> Отключиться
              </button>
            </div>
          </section>

          {mp.incomingOffer && (
            <section className="glass handoff-offer">
              <div>
                <span className="eyebrow">ВХОДЯЩАЯ ПЕРЕДАЧА МИРА</span>
                <h3><PackageCheck size={18} /> Игрок {mp.incomingOffer.from} передаёт вам мир «{mp.incomingOffer.worldName}»</h3>
                <p className="mp-desc">
                  Размер: <b>{formatBytes(mp.incomingOffer.size)}</b> · Версия {mp.incomingOffer.mcVersion || 'Java'}.
                  Мир сохранится в вашу сборку <b>{profile?.name || 'выбранную'}</b> — вы сможете продолжить играть в него в соло!
                </p>
              </div>
              <div className="button-row">
                <button type="button" disabled={handoffBusy} onClick={() => respondWorldOffer(false)}>Отклонить</button>
                <button type="button" className="primary" disabled={handoffBusy || !profile} onClick={() => respondWorldOffer(true)}>
                  <Check size={15} /> Принять и сохранить мир
                </button>
              </div>
            </section>
          )}

          {mp.transfer && <section className="glass handoff-card">{renderTransferProgress()}</section>}

          {renderVoiceCard()}
        </div>
      )}

      <p className="notice">
        Прямое P2P-соединение, голосовой чат, обмен скинами и передача миров работают напрямую между лаунчерами игроков через децентрализованный проброс NAT — без Radmin VPN, Hamachi и сторонних серверов.
      </p>
    </>
  );
}
