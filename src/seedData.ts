export type SeedCategory =
  | 'all'
  | 'cherry'
  | 'mountains'
  | 'villages'
  | 'islands'
  | 'structures'
  | 'biomes';

export interface SeedPoi {
  label: string;
  x: number;
  z: number;
  kind: 'spawn' | 'village' | 'structure' | 'biome';
}

export interface SeedEntry {
  id: string;
  seed: string;
  name: string;
  category: Exclude<SeedCategory, 'all'>;
  versions: string;
  description: string;
  tags: string[];
  /** Terrain archetype hint for deterministic visual preview alongside seed hash */
  profile: 'cherry_crater' | 'ring_peaks' | 'island' | 'archipelago' | 'valley_village' | 'mesa_canyon' | 'jungle_coast' | 'snow_peaks' | 'mushroom' | 'coastal_castle';
  pois: SeedPoi[];
}

export const seedCategories: [SeedCategory, string][] = [
  ['all', 'Все категории'],
  ['cherry', 'Вишнёвые рощи'],
  ['mountains', 'Горы и пики'],
  ['villages', 'Деревни у спавна'],
  ['islands', 'Острова'],
  ['structures', 'Структуры и лут'],
  ['biomes', 'Редкие биомы']
];

export const seedCatalog: SeedEntry[] = [
  {
    id: 'cherry-ring',
    seed: '1691256543523180978',
    name: 'Вишнёвый кратер',
    category: 'cherry',
    versions: '1.20+ / 1.21+ / 26.x',
    description: 'Гигантское кольцо заснеженных гор, внутри которого цветёт вишнёвая долина с озером и деревней прямо у спавна.',
    tags: ['Вишнёвая роща', 'Кольцо гор', 'Деревня', 'Озеро'],
    profile: 'cherry_crater',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Вишнёвая долина', x: 45, z: -30, kind: 'biome' },
      { label: 'Деревня в кратере', x: -85, z: 60, kind: 'village' },
      { label: 'Древний город (снизу)', x: 110, z: 95, kind: 'structure' }
    ]
  },
  {
    id: 'cherry-peaks',
    seed: '9065479248748140566',
    name: 'Сакура на вершинах',
    category: 'cherry',
    versions: '1.20+ / 1.21+',
    description: 'Живописный склон с розовыми рощами, водопадами и выходом к лесному особняку неподалёку.',
    tags: ['Вишнёвая роща', 'Особняк', 'Водопады'],
    profile: 'cherry_crater',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Лесной особняк', x: 140, z: -110, kind: 'structure' },
      { label: 'Розовая роща', x: -60, z: -45, kind: 'biome' }
    ]
  },
  {
    id: 'frozen-citadel',
    seed: '8624896',
    name: 'Ледяная цитадель',
    category: 'mountains',
    versions: '1.18+ / 1.20+ / 1.21+',
    description: 'Мощнейшие зубчатые и ледяные пики вокруг зелёного луга — идеальное место для замка или базы с друзьями.',
    tags: ['Зубчатые пики', 'Долина', 'Для замка'],
    profile: 'ring_peaks',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Главный пик (Y=235)', x: 95, z: -70, kind: 'biome' },
      { label: 'Горная деревня', x: -120, z: 80, kind: 'village' }
    ]
  },
  {
    id: 'alpine-basin',
    seed: '460628901',
    name: 'Альпийская чаша',
    category: 'mountains',
    versions: '1.19+ / 1.20+ / 1.21+',
    description: 'Закрытая зелёная долина со скалистым хребтом по периметру и глубокими пышными пещерами прямо под ногами.',
    tags: ['Горы', 'Пышные пещеры', 'Выживание'],
    profile: 'snow_peaks',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Снежный хребет', x: -90, z: -85, kind: 'biome' },
      { label: 'Аванпост', x: 130, z: 75, kind: 'structure' }
    ]
  },
  {
    id: 'triple-village',
    seed: '3486402387930056386',
    name: 'Три деревни у спавна',
    category: 'villages',
    versions: '1.20+ / 1.21+',
    description: 'Старт прямо между тремя деревнями с кузницами — быстрый лут, торговля и отличная база для коопа.',
    tags: ['3 деревни', 'Кузница', 'Быстрый старт'],
    profile: 'valley_village',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Деревня #1 (кузница)', x: 55, z: 35, kind: 'village' },
      { label: 'Деревня #2', x: -95, z: -50, kind: 'village' },
      { label: 'Деревня #3', x: 115, z: -105, kind: 'village' }
    ]
  },
  {
    id: 'coastal-haven',
    seed: '-6537256334104833826',
    name: 'Прибрежная бухта',
    category: 'villages',
    versions: '1.20+ / 1.21+',
    description: 'Уютная деревня на берегу тёплой бухты с коралловым рифом и затонувшим кораблём рядом с берегом.',
    tags: ['Бухта', 'Деревня', 'Корабль', 'Кораллы'],
    profile: 'coastal_castle',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Прибрежная деревня', x: 70, z: 45, kind: 'village' },
      { label: 'Затонувший корабль', x: -80, z: 110, kind: 'structure' }
    ]
  },
  {
    id: 'survival-island',
    seed: '-1654510255',
    name: 'Классический остров выживания',
    category: 'islands',
    versions: '1.19+ / 1.20+ / 1.21+',
    description: 'Уединённый зелёный остров посреди бескрайнего океана с одним деревом, скрытым кладом и подводной крепостью.',
    tags: ['Остров', 'Океан', 'Монумент', 'Хардкор'],
    profile: 'island',
    pois: [
      { label: 'Спавн на острове', x: 0, z: 0, kind: 'spawn' },
      { label: 'Подводная крепость', x: 125, z: 85, kind: 'structure' },
      { label: 'Клад на пляже', x: -35, z: 25, kind: 'structure' }
    ]
  },
  {
    id: 'tropical-archipelago',
    seed: '777777777772255373',
    name: 'Тропический архипелаг',
    category: 'islands',
    versions: '1.20+ / 1.21+',
    description: 'Группа островов с джунглями, песчаными лагунами и деревней прямо на воде — идеально для постройки мостов.',
    tags: ['Архипелаг', 'Джунгли', 'Лагуна'],
    profile: 'archipelago',
    pois: [
      { label: 'Главный остров', x: 0, z: 0, kind: 'spawn' },
      { label: 'Островная деревня', x: 95, z: -65, kind: 'village' },
      { label: 'Храм в джунглях', x: -110, z: 70, kind: 'structure' }
    ]
  },
  {
    id: 'mansion-island',
    seed: '2374522903531219544',
    name: 'Особняк у спавна',
    category: 'structures',
    versions: '1.20+ / 1.21+',
    description: 'Редчайший спавн в прямой видимости от огромного лесного особняка, аванпоста разбойников и разрушенного портала.',
    tags: ['Особняк', 'Аванпост', 'Портал'],
    profile: 'coastal_castle',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Лесной особняк', x: 80, z: -55, kind: 'structure' },
      { label: 'Аванпост', x: -75, z: 85, kind: 'structure' },
      { label: 'Разрушенный портал', x: 35, z: 95, kind: 'structure' }
    ]
  },
  {
    id: 'speedrun-stronghold',
    seed: '2059666523504992',
    name: 'Спидран-старт + Крепость',
    category: 'structures',
    versions: '1.20+ / 1.21+',
    description: 'Деревня, разрушенный портал в Незер и короткий путь к крепости Края — мечта для быстрого прохождения.',
    tags: ['Спидран', 'Портал', 'Крепость', 'Деревня'],
    profile: 'valley_village',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Разрушенный портал', x: 40, z: -35, kind: 'structure' },
      { label: 'Деревня с кузницей', x: -65, z: 50, kind: 'village' },
      { label: 'Направление к крепости', x: 145, z: 110, kind: 'structure' }
    ]
  },
  {
    id: 'mushroom-paradise',
    seed: '1083719637794',
    name: 'Грибной континент',
    category: 'biomes',
    versions: '1.19+ / 1.20+ / 1.21+',
    description: 'Огромный безопасный грибной остров без враждебных мобов рядом с обычным материком и лесами.',
    tags: ['Грибной остров', 'Без мобов', 'Редкий'],
    profile: 'mushroom',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Грибной остров', x: 65, z: -40, kind: 'biome' },
      { label: 'Подводные руины', x: -100, z: -75, kind: 'structure' }
    ]
  },
  {
    id: 'mesa-canyon',
    seed: '-2429048941',
    name: 'Каньон бесплодных земель',
    category: 'biomes',
    versions: '1.18+ / 1.20+ / 1.21+',
    description: 'Терракотовые каньоны с открытыми золотыми шахтами, оазисом и пустынным храмом в паре минут ходьбы.',
    tags: ['Меса', 'Золотые шахты', 'Храм'],
    profile: 'mesa_canyon',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Каньон Месы', x: 80, z: 40, kind: 'biome' },
      { label: 'Пустынный храм', x: -95, z: 65, kind: 'structure' }
    ]
  },
  {
    id: 'jungle-bay',
    seed: '4031384495743822299',
    name: 'Бамбуковый залив',
    category: 'biomes',
    versions: '1.19+ / 1.20+ / 1.21+',
    description: 'Густые бамбуковые джунгли с пандами, древним храмом и тёплым океаном с коралловыми рифами.',
    tags: ['Бамбук', 'Панды', 'Храм', 'Риф'],
    profile: 'jungle_coast',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Бамбуковый лес', x: -55, z: -45, kind: 'biome' },
      { label: 'Храм джунглей', x: 100, z: 65, kind: 'structure' }
    ]
  },
  {
    id: 'ice-spikes-kingdom',
    seed: '-1251937210',
    name: 'Королевство ледяных шипов',
    category: 'biomes',
    versions: '1.18+ / 1.20+ / 1.21+',
    description: 'Фантастический лес ледяных шпилей, иглу с подвалом и снежная деревня в одном экране от старта.',
    tags: ['Ледяные шипы', 'Иглу', 'Снежная деревня'],
    profile: 'snow_peaks',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Ледяные шипы', x: 75, z: -60, kind: 'biome' },
      { label: 'Снежная деревня', x: -85, z: 55, kind: 'village' }
    ]
  },
  {
    id: 'trial-valley',
    seed: '57182934651029384',
    name: 'Долина Дворца испытаний',
    category: 'structures',
    versions: '1.21+ / 26.x',
    description: 'Стартовая равнина с деревней прямо над огромным Дворцом испытаний (Trial Chambers) и аметистовой жеодой.',
    tags: ['Trial Chambers', '1.21+', 'Деревня'],
    profile: 'valley_village',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Дворец испытаний (вниз)', x: 50, z: -40, kind: 'structure' },
      { label: 'Деревня', x: -70, z: 40, kind: 'village' }
    ]
  },
  {
    id: 'twin-peaks-lake',
    seed: '7029481652301948',
    name: 'Два пика и изумрудное озеро',
    category: 'mountains',
    versions: '1.20+ / 1.21+ / 26.x',
    description: 'Две симметричные скалистые вершины, возвышающиеся над чистым озером — выглядит невероятно с шейдерами.',
    tags: ['Пики', 'Озеро', 'Под шейдеры'],
    profile: 'ring_peaks',
    pois: [
      { label: 'Спавн', x: 0, z: 0, kind: 'spawn' },
      { label: 'Северный пик', x: -65, z: -90, kind: 'biome' },
      { label: 'Южный пик', x: 85, z: 80, kind: 'biome' }
    ]
  }
];

export function javaSeedHash(input: string): string {
  const trimmed = input.trim();
  if (/^-?\d{1,20}$/.test(trimmed)) return trimmed;
  let hash = 0;
  for (let i = 0; i < trimmed.length; i++) {
    hash = (Math.imul(31, hash) + trimmed.charCodeAt(i)) | 0;
  }
  return String(hash);
}
