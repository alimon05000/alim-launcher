import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { Check, Compass, Copy, Layers, Mountain, RefreshCw, RotateCcw, Search, ShieldAlert, Shuffle, Sparkles, Trash2, Undo2, ZoomIn, ZoomOut } from 'lucide-react';
import { api, formatBytes } from './api';
import { javaSeedHash, seedCatalog, seedCategories, type SeedCategory, type SeedEntry, type SeedPoi } from './seedData';
import type { Profile } from '../electron/types';
import type { BackupEntry, PruneOptions, WorldAnalysis } from '../electron/worldTools';

// Fast deterministic 2D value/gradient noise for seed terrain preview
function hash2(ix: number, iz: number, seedNum: number) {
  let n = Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seedNum, 1442695041);
  n = (n ^ (n >>> 13)) | 0;
  n = Math.imul(n, 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function smoothNoise(x: number, z: number, seedNum: number) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz, seedNum);
  const b = hash2(ix + 1, iz, seedNum);
  const c = hash2(ix, iz + 1, seedNum);
  const d = hash2(ix + 1, iz + 1, seedNum);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm(x: number, z: number, seedNum: number, octaves = 4) {
  let val = 0;
  let amp = 0.5;
  let freq = 1;
  for (let i = 0; i < octaves; i++) {
    val += smoothNoise(x * freq, z * freq, seedNum + i * 1013) * amp;
    freq *= 2.05;
    amp *= 0.5;
  }
  return val;
}

function seedToInt32(seedStr: string) {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h | 0;
}

function sampleSeedPoint(nx: number, nz: number, seedInt: number, profile?: SeedEntry['profile']) {
  const dist = Math.hypot(nx, nz);
  const cont = fbm(nx * 2.1 + 4.2, nz * 2.1 - 3.7, seedInt, 4);
  const ridge = 1 - Math.abs(fbm(nx * 3.8 - 1.3, nz * 3.8 + 2.4, seedInt + 997, 3) * 2 - 1);
  const temp = fbm(nx * 1.4 + 11.1, nz * 1.4 + 5.7, seedInt + 4321, 3);
  const humid = fbm(nx * 1.5 - 7.3, nz * 1.5 - 9.1, seedInt + 8765, 3);

  let h = 50 + cont * 44 + Math.pow(ridge, 2.2) * 34;

  if (profile === 'cherry_crater' || profile === 'ring_peaks') {
    const ring = Math.exp(-Math.pow((dist - 0.52) / 0.2, 2));
    const bowl = Math.exp(-Math.pow(dist / 0.34, 2));
    h = 64 + ring * 78 + ridge * 26 - bowl * 10 + (cont - 0.5) * 22;
  } else if (profile === 'island') {
    h = 38 + Math.exp(-Math.pow(dist / 0.38, 2)) * 52 + cont * 16;
  } else if (profile === 'archipelago') {
    const islands = Math.max(
      Math.exp(-Math.pow(Math.hypot(nx, nz) / 0.26, 2)),
      Math.exp(-Math.pow(Math.hypot(nx - 0.45, nz + 0.35) / 0.22, 2)),
      Math.exp(-Math.pow(Math.hypot(nx + 0.48, nz - 0.32) / 0.24, 2))
    );
    h = 40 + islands * 56 + cont * 18;
  } else if (profile === 'mesa_canyon') {
    const canyon = Math.abs(Math.sin(nx * 4.5 + cont * 2.5));
    h = 64 + Math.floor(canyon * 5) * 9 + ridge * 18;
  } else if (profile === 'snow_peaks') {
    h = 66 + Math.pow(ridge, 1.6) * 78 + cont * 28;
  } else if (profile === 'mushroom') {
    const mainIsl = Math.exp(-Math.pow(Math.hypot(nx - 0.2, nz + 0.15) / 0.36, 2));
    h = 42 + mainIsl * 46 + cont * 26;
  }

  let biome = 'Равнина';
  let color = '#64a84d';

  if (h < 58) {
    biome = h < 48 ? 'Глубокий океан' : 'Океан';
    color = h < 48 ? '#11445c' : '#1b6d8a';
  } else if (h < 63) {
    biome = 'Пляж';
    color = '#dfd095';
  } else if (profile === 'cherry_crater' && dist < 0.42 && h < 105) {
    biome = 'Вишнёвая роща';
    color = '#e68bb5';
  } else if (profile === 'mushroom' && Math.hypot(nx - 0.2, nz + 0.15) < 0.36) {
    biome = 'Грибной остров';
    color = '#936e8a';
  } else if (profile === 'mesa_canyon' && h > 72) {
    biome = 'Бесплодные земли';
    color = h > 95 ? '#d98a4a' : '#c4673b';
  } else if (profile === 'jungle_coast' && humid > 0.4) {
    biome = 'Джунгли';
    color = '#2b8a36';
  } else if (h > 118) {
    biome = 'Снежные пики';
    color = '#e3eff5';
  } else if (h > 96) {
    biome = profile === 'snow_peaks' ? 'Ледяные склоны' : 'Каменные горы';
    color = profile === 'snow_peaks' ? '#a9d7e8' : '#859194';
  } else if (temp > 0.66 && humid < 0.42) {
    biome = 'Пустыня';
    color = '#dec378';
  } else if (temp < 0.35) {
    biome = humid > 0.5 ? 'Снежная тайга' : 'Тайга';
    color = humid > 0.5 ? '#87b0a8' : '#3a6e56';
  } else if (humid > 0.6) {
    biome = temp > 0.55 ? 'Джунгли' : 'Тёмный лес';
    color = temp > 0.55 ? '#2d8a39' : '#2c6137';
  } else if (humid > 0.45) {
    biome = 'Берёзовый лес';
    color = '#4d964b';
  }

  return { h, biome, color };
}

interface TerrainMapProps {
  seed: string;
  profile?: SeedEntry['profile'];
  pois: SeedPoi[];
  realWorld?: WorldAnalysis | null;
  title: string;
}

function TerrainMap3D({ seed, profile, pois, realWorld, title }: TerrainMapProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1.25);
  const [viewMode, setViewMode] = useState<'auto' | '2d' | '3d'>('auto');
  const [hoverInfo, setHoverInfo] = useState<{ x: number; z: number; y: number; biome: string } | null>(null);

  const zoomRef = useRef(zoom);
  const modeRef = useRef(viewMode);
  zoomRef.current = zoom;
  modeRef.current = viewMode;

  const is3DNow = viewMode === '3d' || (viewMode === 'auto' && zoom > 1.75);

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const width = container.clientWidth || 720;
    const height = container.clientHeight || 420;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#071813');
    scene.fog = new THREE.FogExp2('#071813', 0.0045);

    const camera = new THREE.PerspectiveCamera(42, width / height, 0.5, 400);
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    // Lighting for rich emerald-daylight 3D shading
    const ambient = new THREE.AmbientLight(0xdaf7ec, 0.72);
    scene.add(ambient);
    const sun = new THREE.DirectionalLight(0xfff5de, 1.05);
    sun.position.set(60, 95, 45);
    scene.add(sun);
    const rim = new THREE.DirectionalLight(0x4cf0b8, 0.35);
    rim.position.set(-50, 30, -55);
    scene.add(rim);

    const GRID = 112;
    const SIZE = 96;
    const geom = new THREE.PlaneGeometry(SIZE, SIZE, GRID, GRID);
    geom.rotateX(-Math.PI / 2);

    const pos = geom.attributes.position as THREE.BufferAttribute;
    const colors = new Float32Array(pos.count * 3);
    const baseElev = new Float32Array(pos.count);
    const metaGrid: { y: number; biome: string }[] = new Array(pos.count);

    const seedInt = seedToInt32(seed);
    const tmpColor = new THREE.Color();

    // If realWorld is provided and has chunks, map actual .mca chunk heightmaps & biomes onto the grid!
    let worldLookup: Map<string, { height: number; color: string; biome: string; status: string }> | null = null;
    let minCx = -16, maxCx = 16, minCz = -16, maxCz = 16;
    if (realWorld && realWorld.chunks.length > 0) {
      const ow = realWorld.chunks.filter((c) => c.dim === 'overworld');
      const src = ow.length ? ow : realWorld.chunks;
      worldLookup = new Map();
      minCx = Infinity; maxCx = -Infinity; minCz = Infinity; maxCz = -Infinity;
      for (const c of src) {
        if (c.cx < minCx) minCx = c.cx;
        if (c.cx > maxCx) maxCx = c.cx;
        if (c.cz < minCz) minCz = c.cz;
        if (c.cz > maxCz) maxCz = c.cz;
        worldLookup.set(`${c.cx},${c.cz}`, { height: c.height, color: c.color, biome: c.biome, status: c.status });
      }
      const pad = 2;
      minCx -= pad; maxCx += pad; minCz -= pad; maxCz += pad;
    }

    for (let i = 0; i < pos.count; i++) {
      const px = pos.getX(i);
      const pz = pos.getZ(i);
      const nx = px / (SIZE * 0.5);
      const nz = pz / (SIZE * 0.5);

      let elev = 62;
      let biome = 'Не исследовано';
      let hex = '#0c241d';

      if (worldLookup) {
        const cx = Math.round(minCx + ((nx + 1) / 2) * (maxCx - minCx));
        const cz = Math.round(minCz + ((nz + 1) / 2) * (maxCz - minCz));
        const hit = worldLookup.get(`${cx},${cz}`);
        if (hit) {
          elev = hit.height;
          biome = hit.biome;
          hex = hit.color;
        } else {
          elev = 54;
          hex = '#0b221b';
        }
      } else {
        const sample = sampleSeedPoint(nx, nz, seedInt, profile);
        elev = sample.h;
        biome = sample.biome;
        hex = sample.color;
      }

      const relY = Math.max(-2.5, (elev - 62) * 0.24);
      baseElev[i] = relY;
      metaGrid[i] = { y: Math.round(elev), biome };
      tmpColor.set(hex);
      // Add tiny topographic contour tint for sharp 2D readability
      const contour = Math.abs((elev % 10) - 5) < 0.55 ? 0.92 : 1.0;
      colors[i * 3] = tmpColor.r * contour;
      colors[i * 3 + 1] = tmpColor.g * contour;
      colors[i * 3 + 2] = tmpColor.b * contour;
    }

    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.84,
      metalness: 0.06,
      flatShading: true
    });
    const terrain = new THREE.Mesh(geom, mat);
    scene.add(terrain);

    // Subtle reflective turquoise water plane at sea level (y = 0)
    const waterGeom = new THREE.PlaneGeometry(SIZE, SIZE);
    waterGeom.rotateX(-Math.PI / 2);
    const waterMat = new THREE.MeshStandardMaterial({
      color: '#1b859e',
      transparent: true,
      opacity: 0.62,
      roughness: 0.2,
      metalness: 0.25
    });
    const water = new THREE.Mesh(waterGeom, waterMat);
    water.position.y = -0.05;
    scene.add(water);

    // Subtle coordinate grid overlay
    const grid = new THREE.GridHelper(SIZE, 16, 0x4ae8b0, 0x2a6653);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.22;
    grid.position.y = 0.06;
    scene.add(grid);

    // 3D glowing POI beacons
    const poiGroup = new THREE.Group();
    const poiColors: Record<SeedPoi['kind'], number> = {
      spawn: 0x4cf7b8,
      village: 0xffd25a,
      structure: 0xff70a6,
      biome: 0x62d4ff
    };
    const poiList: SeedPoi[] = realWorld
      ? [{ label: 'Спавн мира', x: realWorld.spawnX, z: realWorld.spawnZ, kind: 'spawn' }]
      : pois;

    for (const p of poiList) {
      const gx = realWorld
        ? (((p.x / 16 - minCx) / Math.max(1, maxCx - minCx)) * 2 - 1) * (SIZE * 0.48)
        : Math.max(-SIZE * 0.44, Math.min(SIZE * 0.44, (p.x / 200) * (SIZE * 0.45)));
      const gz = realWorld
        ? (((p.z / 16 - minCz) / Math.max(1, maxCz - minCz)) * 2 - 1) * (SIZE * 0.48)
        : Math.max(-SIZE * 0.44, Math.min(SIZE * 0.44, (p.z / 200) * (SIZE * 0.45)));

      const pinMat = new THREE.MeshBasicMaterial({ color: poiColors[p.kind] });
      const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 12, 8), new THREE.MeshBasicMaterial({ color: poiColors[p.kind], transparent: true, opacity: 0.45 }));
      beam.position.set(gx, 6, gz);
      const orb = new THREE.Mesh(new THREE.OctahedronGeometry(1.15, 0), pinMat);
      orb.position.set(gx, 12.5, gz);
      poiGroup.add(beam, orb);
    }
    scene.add(poiGroup);

    // Interactive orbit / pan / zoom state
    let yaw = 0.42;
    let targetX = 0;
    let targetZ = 0;
    let curRelief = 0.08;
    let curPitch = 1.54; // radians (~88 deg top-down 2D)
    let curDist = 115;
    let dragging = false;
    let lastX = 0;
    let lastY = 0;

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setZoom((z) => {
        const next = Math.max(1.0, Math.min(4.8, Number((z - e.deltaY * 0.0016).toFixed(2))));
        return next;
      });
    };

    const onDown = (e: PointerEvent) => {
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
      renderer.domElement.setPointerCapture(e.pointerId);
    };

    const onMove = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

      if (dragging) {
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        const in3D = modeRef.current === '3d' || (modeRef.current === 'auto' && zoomRef.current > 1.75);
        if (in3D && !e.shiftKey) {
          yaw -= dx * 0.0075;
        } else {
          const panScale = 0.14 / Math.max(0.6, zoomRef.current * 0.5);
          targetX = Math.max(-35, Math.min(35, targetX - (dx * Math.cos(yaw) + dy * Math.sin(yaw)) * panScale));
          targetZ = Math.max(-35, Math.min(35, targetZ - (-dx * Math.sin(yaw) + dy * Math.cos(yaw)) * panScale));
        }
        return;
      }

      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObject(terrain);
      if (hits[0]) {
        const pt = hits[0].point;
        const col = Math.max(0, Math.min(GRID, Math.round(((pt.x / SIZE) + 0.5) * GRID)));
        const row = Math.max(0, Math.min(GRID, Math.round(((pt.z / SIZE) + 0.5) * GRID)));
        const cell = metaGrid[row * (GRID + 1) + col];
        if (cell) {
          const wx = realWorld
            ? Math.round((minCx + (col / GRID) * (maxCx - minCx)) * 16)
            : Math.round((pt.x / (SIZE * 0.45)) * 200);
          const wz = realWorld
            ? Math.round((minCz + (row / GRID) * (maxCz - minCz)) * 16)
            : Math.round((pt.z / (SIZE * 0.45)) * 200);
          setHoverInfo({ x: wx, z: wz, y: cell.y, biome: cell.biome });
        }
      }
    };

    const onUp = () => { dragging = false; };

    renderer.domElement.addEventListener('wheel', onWheel, { passive: false });
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointermove', onMove);
    renderer.domElement.addEventListener('pointerup', onUp);
    renderer.domElement.addEventListener('pointercancel', onUp);

    const ro = new ResizeObserver((entries) => {
      const { width: w, height: h } = entries[0].contentRect;
      if (w > 10 && h > 10) {
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      }
    });
    ro.observe(container);

    let raf = 0;
    const animate = () => {
      raf = requestAnimationFrame(animate);
      const zVal = zoomRef.current;
      const mode = modeRef.current;

      // Smooth 2D -> 3D transition curve as user zooms in!
      let t3d = 0;
      if (mode === '3d') t3d = 1;
      else if (mode === '2d') t3d = 0;
      else {
        const raw = Math.max(0, Math.min(1, (zVal - 1.55) / 1.45));
        t3d = raw * raw * (3 - 2 * raw); // smoothstep
      }

      const targetRelief = 0.05 + t3d * 0.74;
      const targetPitch = 1.54 - t3d * 0.84; // 88° (2D top-down) -> 40° (epic 3D aerial view over peaks & valleys)
      const targetDist = Math.max(46, 128 / Math.pow(zVal, 0.42));

      curRelief += (targetRelief - curRelief) * 0.14;
      curPitch += (targetPitch - curPitch) * 0.12;
      curDist += (targetDist - curDist) * 0.14;

      if (!dragging && t3d > 0.35) yaw += 0.0022 * t3d;

      // Update vertex elevations smoothly during 2D <-> 3D transition
      let dirty = false;
      for (let i = 0; i < pos.count; i++) {
        const want = baseElev[i] * curRelief;
        if (Math.abs(pos.getY(i) - want) > 0.002) {
          pos.setY(i, want);
          dirty = true;
        }
      }
      if (dirty) {
        pos.needsUpdate = true;
        geom.computeVertexNormals();
      }

      poiGroup.scale.y = 0.25 + t3d * 0.9;
      const horiz = Math.cos(curPitch) * curDist;
      const vert = Math.sin(curPitch) * curDist;
      camera.position.set(
        targetX + Math.sin(yaw) * horiz,
        Math.max(14, vert),
        targetZ + Math.cos(yaw) * horiz
      );
      camera.lookAt(targetX, t3d * 5.2, targetZ);
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener('wheel', onWheel);
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointermove', onMove);
      renderer.domElement.removeEventListener('pointerup', onUp);
      renderer.domElement.removeEventListener('pointercancel', onUp);
      geom.dispose();
      mat.dispose();
      waterGeom.dispose();
      waterMat.dispose();
      renderer.dispose();
    };
  }, [seed, profile, pois, realWorld]);

  return (
    <div className="map3d-shell glass">
      <div className="map3d-topbar">
        <div className="map3d-title">
          <Compass size={16} />
          <b>{title}</b>
          <span className={`tag ${is3DNow ? 'live-3d' : ''}`}>
            {is3DNow ? '3D РЕЛЬЕФ' : '2D КАРТА'} · {zoom.toFixed(1)}×
          </span>
        </div>
        <div className="map3d-controls">
          <div className="tabs">
            <button type="button" className={viewMode === 'auto' ? 'selected' : ''} onClick={() => setViewMode('auto')}>Авто 2D→3D</button>
            <button type="button" className={viewMode === '2d' ? 'selected' : ''} onClick={() => { setViewMode('2d'); setZoom(1.2); }}>2D</button>
            <button type="button" className={viewMode === '3d' ? 'selected' : ''} onClick={() => { setViewMode('3d'); setZoom(3.0); }}>3D</button>
          </div>
          <button type="button" className="icon-btn" title="Отдалить (2D)" onClick={() => setZoom((z) => Math.max(1.0, Number((z - 0.5).toFixed(2))))}><ZoomOut size={15} /></button>
          <button type="button" className="icon-btn" title="Приблизить (в 3D)" onClick={() => setZoom((z) => Math.min(4.8, Number((z + 0.5).toFixed(2))))}><ZoomIn size={15} /></button>
          <button type="button" className="icon-btn" title="Сбросить вид" onClick={() => { setViewMode('auto'); setZoom(1.25); }}><RotateCcw size={14} /></button>
        </div>
      </div>

      <div className="map3d-canvas" ref={hostRef} aria-label="Интерактивная 2D/3D карта сида и мира" />

      <div className="map3d-foot">
        <span>Колёсико мыши: приближай для плавного перехода <b>2D → 3D</b> · Тяни мышью для вращения</span>
        {hoverInfo && (
          <span className="map3d-coords">
            X: <b>{hoverInfo.x}</b> · Z: <b>{hoverInfo.z}</b> · Y: <b>{hoverInfo.y}</b> · {hoverInfo.biome}
          </span>
        )}
      </div>
    </div>
  );
}

interface SeedAndWorldToolsProps {
  profile?: Profile;
  locked: boolean;
  initialSection?: 'seeds' | 'worldmap' | 'pruner';
  initialWorld?: string;
  action: (fn: () => Promise<any>, success?: string) => Promise<any>;
  notify: (text: string, error?: boolean) => void;
}

export default function SeedMapAndPruner({ profile, locked, initialSection = 'seeds', initialWorld = '', action, notify }: SeedAndWorldToolsProps) {
  const [section, setSection] = useState<'seeds' | 'worldmap' | 'pruner'>(initialSection);
  const [category, setCategory] = useState<SeedCategory>('all');
  const [search, setSearch] = useState('');
  const [selectedSeed, setSelectedSeed] = useState<SeedEntry>(seedCatalog[0]);
  const [customSeedInput, setCustomSeedInput] = useState('');
  const [activeCustomSeed, setActiveCustomSeed] = useState<string | null>(null);
  const [copiedSeed, setCopiedSeed] = useState(false);

  // Worlds & Anvil Chunk Pruner state
  const [worlds, setWorlds] = useState<{ folder: string; name: string; version: string }[]>([]);
  const [selectedWorld, setSelectedWorld] = useState(initialWorld);
  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);
  useEffect(() => {
    if (initialWorld) setSelectedWorld(initialWorld);
  }, [initialWorld]);
  const [analysis, setAnalysis] = useState<WorldAnalysis | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [pruneOpts, setPruneOpts] = useState<PruneOptions>({
    minSeconds: 30,
    protectBaseBlocks: true,
    protectSpawn: true,
    keepBuffer: true,
    includeNether: false,
    includeEnd: false
  });
  const chunkCanvasRef = useRef<HTMLCanvasElement>(null);

  const loadWorlds = async () => {
    if (!profile) return;
    try {
      const [w, b] = await Promise.all([
        api.call<{ folder: string; name: string; version: string }[]>('maps.list', profile.id),
        api.call<BackupEntry[]>('world.backups', profile.id)
      ]);
      setWorlds(w);
      setBackups(b);
      if (w.length && !w.some((x) => x.folder === selectedWorld)) {
        setSelectedWorld(w[0].folder);
      }
    } catch (e: any) {
      notify(e.message, true);
    }
  };

  useEffect(() => {
    loadWorlds();
  }, [profile?.id]);

  const runAnalyze = async (folder = selectedWorld, opts = pruneOpts) => {
    if (!profile || !folder) return;
    setAnalyzing(true);
    try {
      const res = await api.call<WorldAnalysis>('world.analyze', { id: profile.id, folder, options: opts });
      setAnalysis(res);
    } catch (e: any) {
      notify(e.message, true);
    } finally {
      setAnalyzing(false);
    }
  };

  useEffect(() => {
    if ((section === 'pruner' || section === 'worldmap') && profile && selectedWorld) {
      runAnalyze(selectedWorld, pruneOpts);
    }
  }, [section, selectedWorld, profile?.id]);

  // Render 2D Anvil chunk status map (green=keep, amber=buffer, red=prune)
  useEffect(() => {
    const canvas = chunkCanvasRef.current;
    if (!canvas || !analysis) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#061914';
    ctx.fillRect(0, 0, w, h);

    const ow = analysis.chunks.filter((c) => c.dim === 'overworld');
    const list = ow.length ? ow : analysis.chunks;
    if (!list.length) return;

    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const c of list) {
      if (c.cx < minX) minX = c.cx;
      if (c.cx > maxX) maxX = c.cx;
      if (c.cz < minZ) minZ = c.cz;
      if (c.cz > maxZ) maxZ = c.cz;
    }
    const spanX = Math.max(8, maxX - minX + 1);
    const spanZ = Math.max(8, maxZ - minZ + 1);
    const cellSize = Math.max(2, Math.floor(Math.min((w - 24) / spanX, (h - 24) / spanZ)));
    const offX = Math.floor((w - spanX * cellSize) / 2);
    const offZ = Math.floor((h - spanZ * cellSize) / 2);

    for (const c of list) {
      const px = offX + (c.cx - minX) * cellSize;
      const pz = offZ + (c.cz - minZ) * cellSize;
      ctx.fillStyle =
        c.status === 'keep' ? '#3ef0ac' : c.status === 'buffer' ? '#f0c451' : '#e05865';
      ctx.fillRect(px, pz, Math.max(1, cellSize - 1), Math.max(1, cellSize - 1));
    }
  }, [analysis]);

  const filteredSeeds = useMemo(() => {
    const q = search.trim().toLowerCase();
    return seedCatalog.filter((s) => {
      if (category !== 'all' && s.category !== category) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.seed.includes(q) ||
        s.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [category, search]);

  const activeSeedValue = activeCustomSeed || selectedSeed.seed;

  const copySeed = async (val: string) => {
    await navigator.clipboard.writeText(val);
    setCopiedSeed(true);
    notify(`Сид ${val} скопирован! Вставьте его при создании мира в Minecraft.`);
    setTimeout(() => setCopiedSeed(false), 2000);
  };

  const pickRandomSeed = () => {
    const rnd = String(Math.floor((Math.random() - 0.5) * 9e15));
    setCustomSeedInput(rnd);
    setActiveCustomSeed(rnd);
  };

  return (
    <div className="seed-tools-wrap">
      {section !== 'pruner' && (
        <div className="toolbar" style={{ marginBottom: 4 }}>
          <div className="tabs">
            <button type="button" className={section === 'seeds' ? 'selected' : ''} onClick={() => setSection('seeds')}>
              <Sparkles size={14} /> Подбор сидов и 3D-карта
            </button>
            <button type="button" className={section === 'worldmap' ? 'selected' : ''} onClick={() => setSection('worldmap')}>
              <Mountain size={14} /> 3D-карта моего мира (без модов)
            </button>
          </div>
        </div>
      )}

      {section === 'seeds' && (
        <>
          <TerrainMap3D
            seed={activeSeedValue}
            profile={activeCustomSeed ? undefined : selectedSeed.profile}
            pois={activeCustomSeed ? [{ label: 'Спавн', x: 0, z: 0, kind: 'spawn' }] : selectedSeed.pois}
            title={activeCustomSeed ? `Пользовательский сид · ${activeCustomSeed}` : `${selectedSeed.name} · ${selectedSeed.seed}`}
          />

          <div className="seed-selected-bar glass">
            <div>
              <span className="eyebrow">{activeCustomSeed ? 'СВОЙ СИД' : `${selectedSeed.versions} · ${selectedSeed.tags.join(' · ')}`}</span>
              <h3>{activeCustomSeed ? `Сид: ${activeCustomSeed}` : selectedSeed.name}</h3>
              <p>{activeCustomSeed ? 'Интерактивная 2D/3D карта рельефа и биомов. Приблизьте колёсиком мыши для 3D-обзора!' : selectedSeed.description}</p>
            </div>
            <div className="seed-selected-actions">
              <code className="seed-code-pill">{activeSeedValue}</code>
              <button type="button" className="primary" onClick={() => copySeed(activeSeedValue)}>
                {copiedSeed ? <Check size={15} /> : <Copy size={15} />}
                {copiedSeed ? 'Скопировано' : 'Копировать сид'}
              </button>
            </div>
          </div>

          <search className="seed-controls-row">
            <label className="search-input" style={{ flex: 1, margin: 0 }}>
              <Search size={17} />
              <input
                type="search"
                autoCorrect="off"
                spellCheck={false}
                placeholder="Поиск сидов (вишня, горы, деревня, остров…)"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
            <select aria-label="Категория сидов" value={category} onChange={(e) => setCategory(e.target.value as SeedCategory)}>
              {seedCategories.map(([id, label]) => <option value={id} key={id}>{label}</option>)}
            </select>
            <div className="custom-seed-box">
              <input
                type="text"
                autoCorrect="off"
                spellCheck={false}
                placeholder="Свой сид или слово…"
                value={customSeedInput}
                onChange={(e) => setCustomSeedInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && customSeedInput.trim()) setActiveCustomSeed(javaSeedHash(customSeedInput)); }}
              />
              <button type="button" onClick={() => customSeedInput.trim() && setActiveCustomSeed(javaSeedHash(customSeedInput))}>Показать</button>
              <button type="button" title="Случайный сид" onClick={pickRandomSeed}><Shuffle size={15} /></button>
            </div>
          </search>

          <div className="seed-grid">
            {filteredSeeds.map((item) => {
              const active = !activeCustomSeed && selectedSeed.id === item.id;
              return (
                <article
                  key={item.id}
                  className={`glass seed-card ${active ? 'selected' : ''}`}
                  onClick={() => { setActiveCustomSeed(null); setSelectedSeed(item); }}
                >
                  <div className="seed-card-head">
                    <h4>{item.name}</h4>
                    <span className="tag">{item.versions.split('/')[0].trim()}</span>
                  </div>
                  <p>{item.description}</p>
                  <div className="seed-tags">
                    {item.tags.map((t) => <span key={t}>{t}</span>)}
                  </div>
                  <div className="seed-card-foot">
                    <code>{item.seed}</code>
                    <button
                      type="button"
                      className="primary small"
                      onClick={(e) => { e.stopPropagation(); setActiveCustomSeed(null); setSelectedSeed(item); copySeed(item.seed); }}
                    >
                      <Copy size={13} /> Сид
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </>
      )}

      {section === 'worldmap' && (
        <>
          {!profile || !worlds.length ? (
            <p className="notice">В выбранной сборке пока нет сохранённых миров. Создайте мир в Minecraft или скачайте карту, чтобы увидеть её в 2D/3D без модов.</p>
          ) : (
            <>
              <div className="world-picker-bar glass">
                <label>
                  <span>Выберите мир для карты без модов:</span>
                  <select value={selectedWorld} onChange={(e) => setSelectedWorld(e.target.value)}>
                    {worlds.map((w) => <option value={w.folder} key={w.folder}>{w.name} ({w.version || 'Java'})</option>)}
                  </select>
                </label>
                <button type="button" disabled={analyzing} onClick={() => runAnalyze(selectedWorld, pruneOpts)}>
                  <RefreshCw size={15} className={analyzing ? 'spin' : ''} /> Обновить карту
                </button>
                {analysis?.seed && (
                  <button type="button" onClick={() => copySeed(analysis.seed)}>
                    <Copy size={14} /> Сид: {analysis.seed}
                  </button>
                )}
              </div>

              {analysis && (
                <TerrainMap3D
                  seed={analysis.seed || '0'}
                  pois={[{ label: 'Спавн', x: analysis.spawnX, z: analysis.spawnZ, kind: 'spawn' }]}
                  realWorld={analysis}
                  title={`Реальная карта мира «${analysis.name}» (${analysis.totalChunks} чанков · без модов)`}
                />
              )}
              <p className="notice">
                Карта читает реальные Anvil-файлы (<code>.mca</code>) вашего мира напрямую — никаких модов в сборку ставить не нужно. Приближайте колёсиком мыши, чтобы карта плавно перешла в 3D-рельеф!
              </p>
            </>
          )}
        </>
      )}

      {section === 'pruner' && (
        <>
          {!profile || !worlds.length ? (
            <p className="notice">В выбранной сборке нет миров для обновления. Сначала выберите сборку с вашим миром.</p>
          ) : (
            <>
              <div className="pruner-layout">
                <section className="glass pruner-controls">
                  <span className="eyebrow">ОБНОВЛЕНИЕ СТАРОГО МИРА ПОД НОВУЮ ВЕРСИЮ</span>
                  <h3>Очистка нетронутых чанков</h3>
                  <p className="muted">
                    Удаляет только те чанки, где вы не строили и почти не были. При входе на новой версии Minecraft эти территории перегенерируются с новыми биомами, пещерами и структурами, а все ваши постройки останутся нетронутыми!
                  </p>

                  <label className="mp-field">
                    <span>Мир для обновления</span>
                    <select value={selectedWorld} onChange={(e) => setSelectedWorld(e.target.value)}>
                      {worlds.map((w) => <option value={w.folder} key={w.folder}>{w.name} ({w.version || 'Java'})</option>)}
                    </select>
                  </label>

                  <label className="mp-field">
                    <span>Сохранять чанки, где вы были дольше: <b>{pruneOpts.minSeconds} сек</b></span>
                    <input
                      type="range"
                      min={5}
                      max={300}
                      step={5}
                      value={pruneOpts.minSeconds}
                      onChange={(e) => setPruneOpts((o) => ({ ...o, minSeconds: Number(e.target.value) }))}
                    />
                  </label>

                  <div className="pruner-checks">
                    <label className="check-row"><input type="checkbox" checked={pruneOpts.protectBaseBlocks} onChange={(e) => setPruneOpts((o) => ({ ...o, protectBaseBlocks: e.target.checked }))} />Защищать чанки с сундуками, печами, кроватями и табличками</label>
                    <label className="check-row"><input type="checkbox" checked={pruneOpts.keepBuffer} onChange={(e) => setPruneOpts((o) => ({ ...o, keepBuffer: e.target.checked }))} />Защищать буфер +1 чанк вокруг построек (гладкие границы)</label>
                    <label className="check-row"><input type="checkbox" checked={pruneOpts.protectSpawn} onChange={(e) => setPruneOpts((o) => ({ ...o, protectSpawn: e.target.checked }))} />Всегда сохранять спавн и позицию игрока</label>
                    <label className="check-row"><input type="checkbox" checked={pruneOpts.includeNether} onChange={(e) => setPruneOpts((o) => ({ ...o, includeNether: e.target.checked }))} />Также обновить Незер (DIM-1)</label>
                    <label className="check-row"><input type="checkbox" checked={pruneOpts.includeEnd} onChange={(e) => setPruneOpts((o) => ({ ...o, includeEnd: e.target.checked }))} />Также обновить Энд (DIM1)</label>
                  </div>

                  <div className="button-row" style={{ marginTop: 14 }}>
                    <button type="button" disabled={analyzing} onClick={() => runAnalyze(selectedWorld, pruneOpts)}>
                      <RefreshCw size={15} className={analyzing ? 'spin' : ''} /> Пересчитать превью
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={locked || analyzing || !analysis || analysis.pruneCount === 0}
                      onClick={() => action(async () => {
                        const res = await api.call('world.prune', { id: profile.id, folder: selectedWorld, options: pruneOpts });
                        await loadWorlds();
                        await runAnalyze(selectedWorld, pruneOpts);
                        notify(`Готово! Очищено ${res.prunedChunks} чанков (освобождено ${formatBytes(res.freedBytes)}). Резервная копия создана автоматически.`);
                      })}
                    >
                      <Trash2 size={15} /> Обновить мир ({analysis?.pruneCount || 0} чанков)
                    </button>
                  </div>
                </section>

                <section className="glass pruner-preview">
                  <div className="pruner-preview-head">
                    <h4><Layers size={16} /> Карта чанков мира</h4>
                    {analysis && <span className="tag">{analysis.totalChunks} чанков</span>}
                  </div>
                  <canvas ref={chunkCanvasRef} width={440} height={320} className="chunk-canvas" />
                  <div className="chunk-legend">
                    <span><i style={{ background: '#3ef0ac' }} /> Сохранятся (база): <b>{analysis?.keepCount ?? 0}</b></span>
                    <span><i style={{ background: '#f0c451' }} /> Буфер границ: <b>{analysis?.bufferCount ?? 0}</b></span>
                    <span><i style={{ background: '#e05865' }} /> Обновятся под новую версию: <b>{analysis?.pruneCount ?? 0}</b></span>
                  </div>
                  {analysis && (
                    <div className="pruner-stats">
                      <span>Освободится: <b>{formatBytes(analysis.reclaimBytes)}</b> из {formatBytes(analysis.totalBytes)}</span>
                      <span><ShieldAlert size={13} /> Полный бэкап создаётся автоматически</span>
                    </div>
                  )}
                </section>
              </div>

              {backups.length > 0 && (
                <section className="glass pruner-backups">
                  <h4><Undo2 size={16} /> Резервные копии миров (откат в 1 клик)</h4>
                  <div className="file-list">
                    {backups.map((b) => (
                      <div key={b.id}>
                        <Layers size={18} />
                        <span>
                          <b>{b.worldName}</b>
                          <small>{new Date(b.createdAt).toLocaleString('ru')} · {formatBytes(b.sizeBytes)} · было очищено {b.prunedChunks} чанков</small>
                        </span>
                        <button
                          type="button"
                          disabled={locked}
                          onClick={() => action(async () => {
                            await api.call('world.restoreBackup', { id: profile.id, backupId: b.id });
                            await runAnalyze(selectedWorld, pruneOpts);
                          }, `Мир «${b.worldName}» восстановлен из резервной копии`)}
                        >
                          <Undo2 size={14} /> Восстановить
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
