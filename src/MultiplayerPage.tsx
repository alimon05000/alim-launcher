import { useEffect, useState } from 'react';
import { Check, Copy, Link2, LoaderCircle, Power, Radio, ShieldCheck, Users, Wifi } from 'lucide-react';
import { api } from './api';
import type { MultiplayerState } from '../electron/types';

interface Props {
  mp: MultiplayerState;
  accountName?: string;
  notify: (text: string, error?: boolean) => void;
  onSync: (next: MultiplayerState) => void;
}

export function MultiplayerPage({ mp, accountName, notify, onSync }: Props) {
  const [joinCode, setJoinCode] = useState('');
  const [portInput, setPortInput] = useState(mp.hostPort ? String(mp.hostPort) : '');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<'code' | 'addr' | null>(null);

  useEffect(() => {
    api.call<MultiplayerState>('mp.scan').then(onSync).catch(() => {});
  }, [onSync]);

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

  const stopSession = () => {
    run(() => api.call<MultiplayerState>('mp.stop'), mp.mode === 'host' ? 'Комната закрыта' : 'Отключено от комнаты');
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

  return (
    <>
      <div className="page-title">
        <span className="eyebrow">ПРЯМОЕ СОЕДИНЕНИЕ P2P · БЕЗ RADMIN И HAMACHI</span>
        <h1>Игра с друзьями</h1>
        <p>Подключайтесь напрямую через Lim Launcher — без сторонних VPN, серверов и лишних программ. Весь трафик шифруется.</p>
      </div>

      {!accountName && (
        <p className="notice">Совет: задайте себе уникальный ник в разделе «Аккаунт», чтобы у вас с друзьями были разные имена в мире.</p>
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
            <p className="mp-desc">Создайте приватную комнату с кодом доступа. Друзья подключатся напрямую к вашему миру Minecraft.</p>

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
              <li>Друзья вставляют код у себя и сразу заходят в ваш мир.</li>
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
            <p className="mp-desc">Введите код комнаты, который прислал хост. Мир появится прямо в «Сетевой игре» вашего Minecraft.</p>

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
              <li>Запустите ту же версию Minecraft (и моды, если они есть).</li>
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

            <div className="mp-hero-actions">
              <span className="mp-shield"><ShieldCheck size={15} /> Без Radmin VPN, без Hamachi, без сторонних серверов</span>
              <button type="button" className="danger" disabled={busy} onClick={stopSession}>
                <Power size={15} /> Закрыть комнату
              </button>
            </div>
          </section>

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
                    <div className="mp-peer-dot" />
                    <div>
                      <b>{peer.name}</b>
                      <small>{peer.activeConns > 0 ? 'В мире Minecraft' : 'Подключён к комнате'}</small>
                    </div>
                    <span className="tag">{peer.pingMs ? `${peer.pingMs} мс` : 'P2P'}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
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

            <div className="mp-hero-actions">
              <span className="mp-shield"><ShieldCheck size={15} /> Прямое шифрованное соединение P2P · лаунчер держите открытым во время игры</span>
              <button type="button" className="danger" disabled={busy} onClick={stopSession}>
                <Power size={15} /> Отключиться
              </button>
            </div>
          </section>
        </div>
      )}

      <p className="notice">
        Прямое P2P-соединение устанавливается напрямую между лаунчерами игроков через децентрализованный проброс NAT (без Radmin VPN, Hamachi и центральных серверов). Убедитесь, что у всех игроков выбрана одна версия Minecraft и одинаковые моды.
      </p>
    </>
  );
}
