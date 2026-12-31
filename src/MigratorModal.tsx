import { useEffect, useId, useRef, useState } from 'react';
import { ArrowDownToLine, Check, FolderOpen, Layers, LoaderCircle, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { api, formatBytes } from './api';
import type { DetectedInstance } from '../electron/migrator';
import type { Loader, Profile } from '../electron/types';

interface Props {
  profiles: Profile[];
  close: () => void;
  action: (fn: () => Promise<any>, success?: string) => Promise<any>;
  notify: (text: string, error?: boolean) => void;
}

const loaders: Loader[] = ['Vanilla', 'Fabric', 'Forge', 'NeoForge', 'Quilt', 'OptiFine', 'Forge + OptiFine'];

export function MigratorModal({ profiles, close, action, notify }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [loading, setLoading] = useState(true);
  const [found, setFound] = useState<DetectedInstance[]>([]);
  const [selected, setSelected] = useState<DetectedInstance | null>(null);

  const [targetMode, setTargetMode] = useState<'new' | 'existing'>('new');
  const [targetProfileId, setTargetProfileId] = useState(profiles[0]?.id || '');
  const [profileName, setProfileName] = useState('');
  const [minecraft, setMinecraft] = useState('1.20.1');
  const [loader, setLoader] = useState<Loader>('Vanilla');
  const [include, setInclude] = useState({
    saves: true,
    mods: true,
    resourcepacks: true,
    shaderpacks: true,
    configs: true
  });
  const [migrating, setMigrating] = useState(false);

  const selectInstance = (inst: DetectedInstance) => {
    setSelected(inst);
    setProfileName(inst.name);
    setMinecraft(inst.minecraft || '1.20.1');
    setLoader(inst.loader || 'Vanilla');
  };

  const scan = async () => {
    setLoading(true);
    try {
      const list = await api.call<DetectedInstance[]>('migrator.detect');
      setFound(list);
      if (list.length) selectInstance(list[0]);
    } catch (e: any) {
      notify(e?.message || 'Ошибка поиска лаунчеров', true);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (!dlg.open) dlg.showModal();

    const onClose = () => {
      dlg.returnValue = '';
      close();
    };
    dlg.addEventListener('close', onClose);

    // Light-dismiss fallback when closedby="any" is unsupported
    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onDown = (e: PointerEvent) => { pressedOutside = isOutside(e); };
    const onUp = (e: PointerEvent) => { if (pressedOutside && isOutside(e)) dlg.close(); };
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      dlg.addEventListener('pointerdown', onDown);
      dlg.addEventListener('pointerup', onUp);
    }

    scan();

    return () => {
      dlg.removeEventListener('close', onClose);
      dlg.removeEventListener('pointerdown', onDown);
      dlg.removeEventListener('pointerup', onUp);
    };
  }, []);

  const chooseCustomFolder = async () => {
    try {
      const dir = await api.call<string | null>('migrator.chooseFolder');
      if (!dir) return;
      const inst = await api.call<DetectedInstance>('migrator.inspect', dir);
      setFound((prev) => [inst, ...prev.filter((x) => x.dir !== inst.dir)]);
      selectInstance(inst);
      notify(`Найдена сборка «${inst.name}»`);
    } catch (e: any) {
      notify(e?.message || 'Не удалось прочитать папку сборки', true);
    }
  };

  const runMigrate = async () => {
    if (!selected) return;
    setMigrating(true);
    try {
      const res = await action(async () => {
        return api.call('migrator.migrate', {
          sourceDir: selected.dir,
          profileName: profileName.trim() || selected.name,
          minecraft: minecraft.trim() || '1.20.1',
          loader,
          loaderVersion: selected.loaderVersion || '',
          targetProfileId: targetMode === 'existing' ? targetProfileId : undefined,
          include
        });
      });
      if (res) {
        notify(`Перенос завершён! Миров: ${res.stats.saves}, модов: ${res.stats.mods}, текстур: ${res.stats.resourcepacks}, шейдеров: ${res.stats.shaderpacks}`);
        dialogRef.current?.close();
      }
    } finally {
      setMigrating(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as any)}
      aria-labelledby={titleId}
      className="native-modal migrator-modal glass"
    >
      <button type="button" className="modal-close icon-btn" onClick={() => dialogRef.current?.close()} aria-label="Закрыть">
        <X />
      </button>
      <span className="eyebrow">ПЕРЕНОС С ПРОШЛЫХ ЛАУНЧЕРОВ</span>
      <h1 id={titleId} className="modal-h1">Перенести сборку в Lim Launcher</h1>
      <p>Импортируйте миры, моды, текстурпаки, шейдеры и настройки из TLauncher, Prism, MultiMC, Modrinth App, CurseForge, ATLauncher или любой папки.</p>

      <div className="migrator-top-bar">
        <button type="button" disabled={loading || migrating} onClick={scan}>
          <RefreshCw size={15} className={loading ? 'spin' : ''} /> Найти лаунчеры
        </button>
        <button type="button" disabled={migrating} onClick={chooseCustomFolder}>
          <FolderOpen size={15} /> Выбрать папку вручную
        </button>
      </div>

      {loading ? (
        <p className="muted"><LoaderCircle size={14} className="spin" /> Поиск сборок на компьютере…</p>
      ) : !found.length ? (
        <p className="notice">Автоматически старые лаунчеры не найдены. Нажмите <b>«Выбрать папку вручную»</b> и укажите папку <code>.minecraft</code> или папку вашей сборки.</p>
      ) : (
        <div className="migrator-list">
          {found.map((inst) => (
            <button
              type="button"
              key={inst.id}
              className={`migrator-item ${selected?.id === inst.id ? 'selected' : ''}`}
              onClick={() => selectInstance(inst)}
            >
              <Layers size={18} />
              <div>
                <b>{inst.name}</b>
                <small>{inst.source} · {inst.minecraft} {inst.loader} · {formatBytes(inst.sizeBytes)}</small>
                <small>Миров: {inst.counts.saves} · Модов: {inst.counts.mods} · Текстур: {inst.counts.resourcepacks} · Шейдеров: {inst.counts.shaderpacks}</small>
              </div>
              {selected?.id === inst.id && <Check size={16} />}
            </button>
          ))}
        </div>
      )}

      {selected && (
        <div className="migrator-config">
          <div className="tabs" style={{ marginBottom: 14 }}>
            <button type="button" className={targetMode === 'new' ? 'selected' : ''} onClick={() => setTargetMode('new')}>Создать новую сборку</button>
            <button type="button" disabled={!profiles.length} className={targetMode === 'existing' ? 'selected' : ''} onClick={() => setTargetMode('existing')}>Добавить в существующую</button>
          </div>

          {targetMode === 'new' ? (
            <div className="form-row">
              <label>Название сборки<input autoFocus value={profileName} maxLength={60} onChange={(e) => setProfileName(e.target.value)} /></label>
              <label>Версия Minecraft<input value={minecraft} onChange={(e) => setMinecraft(e.target.value)} placeholder="1.20.1" /></label>
              <label>Загрузчик<select value={loader} onChange={(e) => setLoader(e.target.value as Loader)}>{loaders.map((l) => <option key={l}>{l}</option>)}</select></label>
            </div>
          ) : (
            <label>
              Куда перенести
              <select value={targetProfileId} onChange={(e) => setTargetProfileId(e.target.value)}>
                {profiles.map((p) => <option value={p.id} key={p.id}>{p.name} ({p.minecraft} · {p.loader})</option>)}
              </select>
            </label>
          )}

          <div className="migrator-checks">
            <label className="check-row"><input type="checkbox" checked={include.saves} onChange={(e) => setInclude((x) => ({ ...x, saves: e.target.checked }))} />Миры ({selected.counts.saves})</label>
            <label className="check-row"><input type="checkbox" checked={include.mods} onChange={(e) => setInclude((x) => ({ ...x, mods: e.target.checked }))} />Моды ({selected.counts.mods})</label>
            <label className="check-row"><input type="checkbox" checked={include.resourcepacks} onChange={(e) => setInclude((x) => ({ ...x, resourcepacks: e.target.checked }))} />Текстурпаки ({selected.counts.resourcepacks})</label>
            <label className="check-row"><input type="checkbox" checked={include.shaderpacks} onChange={(e) => setInclude((x) => ({ ...x, shaderpacks: e.target.checked }))} />Шейдеры ({selected.counts.shaderpacks})</label>
            <label className="check-row"><input type="checkbox" checked={include.configs} onChange={(e) => setInclude((x) => ({ ...x, configs: e.target.checked }))} />Настройки, серверы и конфиги</label>
          </div>
        </div>
      )}

      <p className="notice"><ShieldCheck size={14} style={{ verticalAlign: '-2px', marginRight: 6 }} />Файлы бережно копируются — исходный лаунчер, ваши старые миры и сборки остаются полностью нетронутыми.</p>

      <div className="modal-actions">
        <button type="button" onClick={() => dialogRef.current?.close()}>Отмена</button>
        <button
          type="button"
          className="primary"
          disabled={!selected || migrating || (targetMode === 'new' && !profileName.trim())}
          onClick={runMigrate}
        >
          {migrating ? <LoaderCircle size={15} className="spin" /> : <ArrowDownToLine size={15} />}
          {migrating ? 'Переносим…' : 'Перенести сборку'}
        </button>
      </div>
    </dialog>
  );
}
