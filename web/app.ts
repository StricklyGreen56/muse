import {DiscordSDK} from '@discord/embedded-app-sdk';

// ---------- types ----------

type Person = {id: string; name: string; avatar?: string | null};
interface State {
  guild: {id: string; name: string};
  me: {id: string; inVoice: boolean; inBotChannel: boolean};
  voice: {name: string; listeners: Person[]} | null;
  current: null | {
    title: string; artist: string; link: string | null; art: string | null; length: number; position: number;
    paused: boolean; isLive: boolean; rate: number; requestedBy: Person;
  };
  rating: null | {likes: number; mine: -1 | 0 | 1};
  onHold: boolean;
  quizOn: boolean;
  vote: null | {votes: number; needed: number; mine: boolean};
  queue: Array<{position: number; url: string; offset: number; title: string; artist: string; length: number; art: string | null; requestedBy: Person}>;
  queueSize: number;
  volume: number;
  effects: {preset: string; speed: number; bass: number; mid: number; treble: number};
  effectsLabel: string;
  aiMix: boolean;
  elsewhere: Array<{channel: string; title: string}>;
  autoplay: boolean;
  stay: boolean;
  loop: 'off' | 'song' | 'queue';
  canGoBack: boolean;
  currentKey: string | null;
  importStatus: null | {id: number; running: boolean; message: string};
}
interface HistorySong {key: string; query: string; title: string; artist: string; length: number; plays: number; skips: number; lastPlayed: string; by: string; art: string | null}
interface PlaylistInfo {id: string; name: string; songCount: number; by: string; canEdit: boolean}
interface PlaylistDetail {id: string; name: string; canEdit: boolean; songs: Array<{id: string; title: string; artist: string; length: number; art: string | null; query: string}>}
interface Artist {name: string; plays: number; songs: number; art: string | null}
interface Session {id: string; startedAt: string; endedAt: string | null; songs: number; people: string[]; preview: string[]}
interface SearchHit {query: string; title: string; artist: string; duration: string; art: string | null}
interface Lyrics {key: string | null; found: boolean; synced: Array<{time: number; text: string}> | null; plain: string | null; instrumental: boolean}
interface MixJob {id: number; running: boolean; message: string; prompt: string; mix: null | {name: string; missing: number; songs: Array<{title: string; artist: string; query: string; length: number; art: string | null}>}}
interface Status {
  connected: boolean; ping: number; startedAt: string; memoryMb: number;
  ytDlp: {version: string | null; autoUpdate: boolean};
  rooms: Array<{channel: string; song: string | null}>;
  helpers: Array<{name: string; state: string; invite: string | null}>;
  problems: Array<{title: string; reason: string; at: string}>;
}
interface LikedSong {query: string; title: string; artist: string; length: number; art: string | null}
interface BlendPerson {id: string; name: string; plays: number}
interface Blend {match: number; topArtist: string | null; people: string[]; songs: Array<LikedSong & {from: string[]}>}
interface Quiz {
  id: number; phase: 'loading' | 'asking' | 'reveal' | 'over'; round: number; rounds: number; prompt: string; choices: string[];
  answer: number | null; reveal: string | null; mine: number | null; answered: string[]; secondsLeft: number;
  scores: Array<{name: string; points: number; gained: number}>; endReason: string;
}
interface Station {query: string; name: string; country: string; tags: string[]; bitrate: number; art: string | null}
interface Wrapped {
  year: number; mine: boolean; plays: number; uniqueSongs: number; sessions: number; minutes: number; skipRate: number;
  busiestDay: {day: string; plays: number} | null; topSongs: HistorySong[]; topArtists: Array<{artist: string; plays: number}>;
  topDjs: Array<{name: string; plays: number}>; longestSession: {startedAt: string; minutes: number; songs: number} | null;
  mostSkipped: HistorySong | null; mostSkippedDj: {name: string; percent: number} | null; repeat: {song: HistorySong; day: string; plays: number} | null;
}

interface SpTrack {id: string; query: string; title: string; artist: string; artists: string[]; length: number; explicit: boolean; art: string | null; albumId: string | null; number?: number}
interface SpAlbum {id: string; name: string; kind: 'Album' | 'Single' | 'EP' | 'Compilation'; year: string; artist: string; artistId: string | null; art: string | null; total: number; url: string}
interface SpArtist {id: string; name: string; image: string | null; genres: string[]; url: string}
interface ArtistPage {artist: SpArtist | null; top: SpTrack[]; albums: SpAlbum[]; problems?: string[]; spotifyError?: string}
interface ArtistDetail {history: HistorySong[]; spotify: ArtistPage | null; spotifyError: string | null}
interface AlbumDetail {album: SpAlbum | null; tracks: SpTrack[]; spotifyError?: string}

/** A song row anywhere on the page, with where it came from (decides its menu). */
interface Row {
  query: string; title: string; artist: string; art: string | null; length?: number; sub?: string; col?: string; explicit?: boolean;
  ctx: 'queue' | 'playlist' | 'history' | 'search' | 'current' | 'liked';
  position?: number; url?: string; offset?: number; playlistSongId?: string; playing?: boolean; live?: boolean;
}

type View =
  | {name: 'home'} | {name: 'search'} | {name: 'queue'} | {name: 'lyrics'} | {name: 'history'} | {name: 'year'} | {name: 'radio'} | {name: 'status'} | {name: 'party'} | {name: 'mix'} | {name: 'liked'} | {name: 'blend'} | {name: 'quiz'}
  | {name: 'playlist'; id: string} | {name: 'artist'; id: string; sid?: string} | {name: 'session'; id: string} | {name: 'album'; id: string};

// ---------- state ----------

const inActivity = new URLSearchParams(location.search).has('frame_id');
let sessionToken = '';
let guildId = '';
let state: State | null = null;
let stateAt = 0;
let view: View = {name: 'home'};
let libTab: 'playlists' | 'artists' | 'history' | 'sessions' = 'playlists';
let libFilter = '';
let playlists: PlaylistInfo[] = [];
let artists: Artist[] = [];
let sessions: Session[] = [];
let recent: HistorySong[] = [];
let topSongs: HistorySong[] = [];
let detail: unknown = null;
let searchQuery = '';
let searchHits: SearchHit[] = [];
let searchSpotify: {artists: SpArtist[]; albums: SpAlbum[]} = {artists: [], albums: []};
let topExpanded = false;
let radio: {genres: string[]; stations: Station[]} = {genres: [], stations: []};
let radioQuery = '';
let radioGenre = '';
let radioLoading = false;
let mixJob: MixJob | null = null;
let mixPrompt = '';
let seenReaction = 0;
let blendPicked: string[] = [];
let blend: Blend | null = null;
let blendLoading = false;
let quiz: Quiz | null = null;
let quizEnds = 0;
let dragging = false;
let discTab: 'Album' | 'Single' | 'Compilation' = 'Album';
let searching = false;
let lyrics: Lyrics | null = null;
let wrappedMine = false;
let mobileLibrary = false;
let fullPlayer = false;
let lastImportId = 0;
let lastArt = '';
let lastLyricIndex = -2;
let lyricsUserScrolledAt = 0;
let seeking = false;
let otherGuilds: Array<{id: string; name: string}> = [];

// ---------- helpers ----------

type Child = Node | string | null | undefined | false;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') {
      node.className = String(value);
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2), value as EventListener);
    } else if (value !== undefined && value !== false && value !== null) {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }

  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child);
    }
  }

  return node;
};

/** "3:45" or "1:02:03" to seconds; 0 when unknown. */
const clockSeconds = (clock: string) => (clock ?? '').split(':').reduce((total, part) => (total * 60) + (Number(part) || 0), 0);

const time = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
};

const plural = (count: number, word: string) => `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`;
const isPhone = () => window.matchMedia('(max-width: 760px)').matches;
const TILE_COLORS = ['#c9542f', '#3f6e8f', '#7a4f9a', '#2f8f6b', '#b8902f', '#8f3f5e', '#4b5bb5', '#5b8f3f'];
const tileColor = (text: string) => TILE_COLORS[[...text].reduce((sum, c) => sum + c.charCodeAt(0), 0) % TILE_COLORS.length];
const img = (src: string | null | undefined, cls: string, alt = '') => (src ? el('img', {class: cls, src, alt, loading: 'lazy'}) : el('div', {class: cls}));
const tile = (name: string, art?: string | null, round = false) => (art
  ? el('img', {class: `tile${round ? ' round' : ''}`, src: art, alt: '', loading: 'lazy'})
  : el('div', {class: `tile${round ? ' round' : ''}`, style: `background:${tileColor(name)}`}, name.slice(0, 1).toUpperCase()));

let toastTimer = 0;
const toast = (message: string) => {
  const box = document.querySelector<HTMLElement>('#toast')!;
  box.textContent = message;
  box.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => box.classList.remove('show'), 3500);
};

const api = async <T>(path: string, body?: unknown): Promise<T> => {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {...(body === undefined ? {} : {'Content-Type': 'application/json'}), ...(sessionToken ? {'X-Session': sessionToken} : {})},
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await response.json().catch(() => ({})) as T & {error?: string};
  if (!response.ok) {
    throw Object.assign(new Error(data.error ?? `request failed (${response.status})`), {status: response.status});
  }

  return data;
};

const g = (path: string) => `${path}${path.includes('?') ? '&' : '?'}guild=${guildId}`;

const ICON: Record<string, string> = {
  play: 'M7 4l13 8-13 8z',
  pause: 'M7 4h4v16H7zM13 4h4v16h-4z',
  next: 'm5 4 10 8-10 8zM17 4h2v16h-2z',
  prev: 'M19 20 9 12l10-8zM5 4h2v16H5z',
  shuffle: 'M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5',
  loop: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  plus: 'M12 5v14M5 12h14',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.5-3.5',
  home: 'M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  library: 'M4 4v16M9 4v16M14 4l6 16',
  lyrics: 'M4 6h16M4 12h10M4 18h7M17 14v6M17 14l4-1v5',
  queue: 'M4 6h16M4 12h16M4 18h10M18 16v4l3-2z',
  volume: 'M11 5 6 9H3v6h3l5 4zM15.5 8.5a5 5 0 0 1 0 7',
  down: 'M6 9l6 6 6-6',
  spark: 'M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z',
  like: 'M7 11v9H4v-9zM7 11l4-7c1.6 0 2.4 1.2 2 2.8L12.4 10H18a2 2 0 0 1 2 2.4l-1.3 6a2 2 0 0 1-2 1.6H7',
  dislike: 'M17 13V4h3v9zM17 13l-4 7c-1.6 0-2.4-1.2-2-2.8l.6-3.2H6a2 2 0 0 1-2-2.4l1.3-6a2 2 0 0 1 2-1.6H17',
  grip: 'M5 9h14M5 15h14',
  blend: 'M9 5a7 7 0 1 0 0 14A7 7 0 0 0 9 5zM15 5a7 7 0 1 0 0 14 7 7 0 0 0 0-14z',
  quiz: 'M9 9a3 3 0 1 1 4.5 2.6c-1 .6-1.5 1.2-1.5 2.4M12 18h.01',
  party: 'M4 20l5-13 8 8zM14 4v2M19 9h2M17 6l2-2',
  sliders: 'M4 6h10M18 6h2M4 12h2M10 12h10M4 18h8M16 18h4M16 4v4M8 10v4M14 16v4',
  radio: 'M4 9h16v11H4zM7 9l10-5M15 14.5h.01M7 13h4M7 16h4',
};
const svg = (name: string, size = 18, fill = false) => {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: fill ? 'currentColor' : 'none', stroke: fill ? 'none' : 'currentColor', 'stroke-width': name === 'more' ? '3' : '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'})) {
    icon.setAttribute(k, String(v));
  }

  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', ICON[name]);
  icon.append(p);
  return icon;
};

const iconButton = (name: string, label: string, onclick: (event: MouseEvent) => unknown, opts: {on?: boolean; disabled?: boolean; fill?: boolean; cls?: string} = {}) => el('button', {
  class: `icon${opts.on ? ' on' : ''}${opts.cls ? ` ${opts.cls}` : ''}`, 'aria-label': label, title: label, disabled: opts.disabled,
  onclick: (event: MouseEvent) => {
    event.stopPropagation();
    void onclick(event);
  },
}, svg(name, 18, opts.fill));

const anchor = (event: MouseEvent) => (event.currentTarget as HTMLElement).getBoundingClientRect();

// ---------- actions ----------

const act = async (body: Record<string, unknown>, {quiet = false} = {}) => {
  try {
    const result = await api<{message: string; state: State}>(g('/api/action'), body);
    state = result.state;
    stateAt = Date.now();
    if (!quiet) {
      toast(result.message);
    }

    if (String(body.action).startsWith('pl')) {
      await loadPlaylists();
      if (view.name === 'playlist' && body.action !== 'plDelete') {
        await openView(view, {keepScroll: true});
      }
    }

    if (body.action === 'rate' && view.name === 'liked') {
      await openView(view, {keepScroll: true});
    }

    renderAll();
    onStateUpdated();
    return true;
  } catch (error: unknown) {
    toast(`🚫 ${(error as Error).message}`);
    return false;
  }
};

const copyText = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text);
    toast('Link copied');
  } catch {
    showDialog('Copy link', el('input', {type: 'text', value: text, readonly: true, onfocus: (e: Event) => (e.target as HTMLInputElement).select()}));
  }
};

// ---------- menus ----------

let menuEls: HTMLElement[] = [];
const closeMenus = () => {
  menuEls.forEach(node => node.remove());
  menuEls = [];
  document.querySelectorAll('.menu-open').forEach(node => node.classList.remove('menu-open'));
};

interface MenuItem {label: string; run?: () => unknown; submenu?: () => MenuItem[]; danger?: boolean; sep?: boolean; hint?: string}

function showSheet(items: MenuItem[], title?: string) {
  closeMenus();
  const backdrop = el('div', {class: 'sheet-backdrop', onclick: closeMenus});
  const sheet = el('div', {class: 'sheet', role: 'menu'}, el('div', {class: 'grab'}), title ? el('div', {class: 'muted', style: 'padding:0 14px 8px;font-weight:600'}, title) : null);
  for (const item of items) {
    if (item.sep) {
      sheet.append(el('div', {style: 'height:1px;background:#2a2c31;margin:4px 8px'}));
      continue;
    }

    sheet.append(el('button', {role: 'menuitem', class: item.danger ? 'danger' : '', onclick: (event: Event) => {
      event.stopPropagation();
      if (item.submenu) {
        showSheet(item.submenu(), item.label);
        return;
      }

      closeMenus();
      void item.run?.();
    }}, item.label, item.submenu ? el('span', {class: 'muted', style: 'margin-left:auto'}, '▸') : null));
  }

  document.body.append(backdrop, sheet);
  menuEls.push(backdrop, sheet);
}

function showMenu(items: MenuItem[], x: number, y: number, title?: string) {
  closeMenus();
  if (isPhone()) {
    showSheet(items, title);
    return;
  }

  const place = (node: HTMLElement, left: number, top: number, flipRight?: number) => {
    const width = node.offsetWidth;
    const height = node.offsetHeight;
    let px = left;
    if (px + width > window.innerWidth - 8) {
      px = flipRight === undefined ? window.innerWidth - width - 8 : flipRight - width;
    }

    node.style.left = `${Math.max(8, px)}px`;
    node.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`;
  };

  const buildMenu = (list: MenuItem[], depth: number): HTMLElement => {
    const node = el('div', {class: 'menu', role: 'menu'});
    const trim = () => {
      menuEls.slice(depth + 1).forEach(m => m.remove());
      menuEls = menuEls.slice(0, depth + 1);
    };

    for (const item of list) {
      if (item.sep) {
        node.append(el('div', {class: 'sep', role: 'separator'}));
        continue;
      }

      const button = el('button', {role: 'menuitem', class: item.danger ? 'danger' : ''}, el('span', {}, item.label), item.submenu ? el('span', {class: 'muted'}, '▸') : item.hint ? el('span', {class: 'muted'}, item.hint) : null);
      if (item.submenu) {
        const open = (event?: Event) => {
          event?.stopPropagation();
          trim();
          const sub = buildMenu(item.submenu!(), depth + 1);
          document.body.append(sub);
          menuEls.push(sub);
          const rect = button.getBoundingClientRect();
          place(sub, rect.right + 4, rect.top - 4, rect.left - 4);
        };

        button.addEventListener('mouseenter', () => open());
        button.addEventListener('click', open);
      } else {
        button.addEventListener('mouseenter', trim);
        button.addEventListener('click', event => {
          event.stopPropagation();
          closeMenus();
          void item.run?.();
        });
      }

      node.append(button);
    }

    return node;
  };

  const menu = buildMenu(items, 0);
  document.body.append(menu);
  menuEls.push(menu);
  place(menu, x, y);
  menu.querySelector<HTMLButtonElement>('button')?.focus({preventScroll: true});
}

document.addEventListener('click', event => {
  if (!menuEls.some(node => node.contains(event.target as Node))) {
    closeMenus();
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    closeMenus();
    closeDialog();
  }
});
window.addEventListener('blur', closeMenus);
window.addEventListener('resize', closeMenus);

type SongLike = {query: string; title: string; artist: string; length?: number; art?: string | null};
type SongSource = () => SongLike[] | Promise<SongLike[]>;
const saveSongs = async (playlistId: string, songs: SongLike[], quiet = false) => act({
  action: 'plSaveMany', id: playlistId,
  songs: songs.map(song => ({query: song.query, title: song.title, artist: song.artist, length: song.length ?? 0, art: song.art ?? null})),
}, {quiet});

const gather = async (songs: SongSource) => {
  try {
    return await songs();
  } catch (error: unknown) {
    toast(`🚫 ${(error as Error).message}`);
    return [];
  }
};

const saveToItems = (songs: SongSource): MenuItem[] => [
  {label: '+ New playlist', run: async () => {
    const list = await gather(songs);
    if (list.length) {
      newPlaylistDialog(list);
    }
  }},
  ...(playlists.length ? [{label: '', sep: true}] : []),
  ...playlists.map(playlist => ({label: playlist.name, run: async () => {
    const list = await gather(songs);
    if (list.length) {
      await saveSongs(playlist.id, list);
    }
  }})),
];

const albumTracks = async (album: SpAlbum) => {
  const found = await api<AlbumDetail>(g(`/api/spotify/album?id=${album.id}`));
  if (found.spotifyError) {
    throw new Error(`Spotify: ${found.spotifyError}`);
  }

  return found.tracks;
};

function albumMenu(album: SpAlbum): MenuItem[] {
  return [
    {label: 'Open', run: () => openView({name: 'album', id: album.id})},
    {label: 'Add to queue', run: () => act({action: 'add', query: album.url})},
    {label: 'Play next', run: () => act({action: 'add', query: album.url, playNext: true})},
    {label: 'Save to playlist', submenu: () => saveToItems(async () => albumTracks(album))},
    {label: '', sep: true},
    ...(album.artist ? [{label: 'Go to artist', run: () => openView({name: 'artist', id: album.artist, sid: album.artistId ?? undefined})}] : []),
    {label: 'Copy link', run: () => copyText(album.url)},
  ];
}

function songMenu(row: Row): MenuItem[] {
  const items: MenuItem[] = [];
  if (row.ctx === 'current') {
    items.push(
      {label: state?.vote?.mine ? 'Voted to skip ✓' : 'Vote skip', run: () => act({action: 'voteskip'})},
      {label: 'Wrong version?', run: wrongVersionDialog},
      {label: 'Show lyrics', run: () => openView({name: 'lyrics'})},
      {label: 'Sound and modes', run: soundDialog},
    );
  } else if (row.ctx === 'queue' && state?.me.inBotChannel) {
    const index = (row.position ?? 1) - 1;
    items.push(
      {label: 'Play next', run: () => moveInQueue(index, 0)},
      {label: 'Move to the end', run: () => moveInQueue(index, (state?.queue.length ?? 1) - 1)},
      {label: 'Add to queue again', run: () => act({action: 'add', query: row.query})},
    );
  } else {
    if (row.ctx !== 'queue') {
      items.push({label: 'Play now', run: () => act({action: 'playNow', query: row.query})});
    }

    items.push(
      {label: 'Play next', run: () => act({action: 'add', query: row.query, playNext: true})},
      {label: 'Add to queue', run: () => act({action: 'add', query: row.query})},
    );
  }

  const mine = row.ctx === 'current' ? state?.rating?.mine ?? 0 : row.ctx === 'liked' ? 1 : 0;
  if (!row.live && /^https?:/.test(row.query)) {
    const song = {query: row.query, title: row.title, artist: row.artist, length: row.length ?? 0};
    const rate = (value: number) => () => act({action: 'rate', value, ...(row.ctx === 'current' ? {} : {song})});
    items.push(
      {label: '', sep: true},
      {label: mine === 1 ? 'Take back your like' : 'Like', run: rate(mine === 1 ? 0 : 1)},
      {label: mine === -1 ? 'Take back your dislike' : 'Dislike', run: rate(mine === -1 ? 0 : -1)},
      {label: '', sep: true},
    );
  }

  items.push(
    {label: 'Save to playlist', submenu: () => saveToItems(() => [row])},
    {label: '', sep: true},
  );
  if (row.artist && !row.live) {
    items.push({label: 'Go to artist', run: () => openView({name: 'artist', id: row.artist})});
  }

  if (/^https?:/.test(row.query)) {
    items.push({label: 'Copy link', run: () => copyText(row.query)});
  }

  if (row.ctx === 'queue') {
    items.push({label: '', sep: true}, {label: 'Remove from queue', danger: true, run: () => act({action: 'remove', position: row.position, url: row.url, offset: row.offset})});
  }

  const playlist = detail as PlaylistDetail | null;
  if (row.ctx === 'playlist' && playlist?.canEdit) {
    items.push({label: '', sep: true}, {label: 'Remove from this playlist', danger: true, run: () => act({action: 'plRemove', id: playlist.id, songId: row.playlistSongId})});
  }

  return items;
}

// ---------- dialogs ----------

let dialogEls: HTMLElement[] = [];
function closeDialog() {
  dialogEls.forEach(node => node.remove());
  dialogEls = [];
}

function showDialog(title: string, ...body: Child[]) {
  closeDialog();
  closeMenus();
  const backdrop = el('div', {class: 'sheet-backdrop', onclick: closeDialog});
  const dialog = el('div', {class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title}, el('h3', {}, title), ...body);
  document.body.append(backdrop, dialog);
  dialogEls.push(backdrop, dialog);
  dialog.querySelector<HTMLElement>('input,button')?.focus();
  return dialog;
}

const formDialog = (title: string, label: string, value: string, confirm: string, onSubmit: (text: string) => Promise<boolean>) => {
  const input = el('input', {type: 'text', value, maxlength: 400, 'aria-label': label, placeholder: label}) as HTMLInputElement;
  const submit = el('button', {type: 'submit', class: 'pill on'}, confirm) as HTMLButtonElement;
  const form = el('form', {style: 'display:flex;flex-direction:column;gap:14px', onsubmit: async (event: Event) => {
    event.preventDefault();
    if (!input.value.trim()) {
      return;
    }

    submit.disabled = true;
    if (await onSubmit(input.value.trim())) {
      closeDialog();
    } else {
      submit.disabled = false;
    }
  }}, input, el('div', {class: 'row-end'}, el('button', {type: 'button', class: 'pill', onclick: closeDialog}, 'Cancel'), submit));
  showDialog(title, form);
  input.select();
};

function newPlaylistDialog(songs: SongLike[] = [], fromQueue = false, suggested = '') {
  formDialog(fromQueue ? 'Save the queue as a playlist' : 'New playlist', 'Playlist name', suggested, 'Create', async name => {
    const ok = await act({action: 'plCreate', name, fromQueue});
    if (ok && songs.length > 0) {
      const wanted = name.trim().replace(/\s+/g, ' ').toLowerCase();
      const made = playlists.find(p => p.name.toLowerCase() === wanted);
      if (made) {
        await saveSongs(made.id, songs, true);
      }
    }

    return ok;
  });
}

const importDialog = () => formDialog('Import a playlist', 'Spotify, YouTube, SoundCloud or Bandcamp link', '', 'Import', async link => {
  try {
    const result = await api<{message: string; state: State}>(g('/api/action'), {action: 'plImport', link});
    state = result.state;
    lastImportId = result.state.importStatus?.id ?? lastImportId;
    toast(result.message);
    return true;
  } catch (error: unknown) {
    toast(`🚫 ${(error as Error).message}`);
    return false;
  }
});

const PRESETS: Array<[string, string]> = [['off', 'Normal'], ['bass', 'Bass boost'], ['nightcore', 'Nightcore'], ['slowed', 'Slowed + reverb'], ['8d', '8D']];
const SPEEDS = [0.75, 0.9, 1, 1.1, 1.25, 1.5];

/** Effects, EQ, speed, autoplay and 24/7. Redraws itself after each change. */
function soundDialog() {
  const s = state!;
  const can = s.me.inBotChannel;
  const change = async (body: Record<string, unknown>) => {
    await act(body);
    soundDialog();
  };

  const pill = (label: string, on: boolean, run: () => unknown, disabled = !can) => el('button', {type: 'button', class: `pill${on ? ' on' : ''}`, 'aria-pressed': on ? 'true' : 'false', disabled, onclick: run}, label);
  const slider = (key: 'bass' | 'mid' | 'treble', label: string) => {
    const value = el('span', {class: 'eq-value'}, `${s.effects[key] > 0 ? '+' : ''}${s.effects[key]} dB`);
    const range = el('input', {type: 'range', min: -10, max: 10, step: 1, value: s.effects[key], 'aria-label': label, disabled: !can}) as HTMLInputElement;
    range.addEventListener('input', () => {
      value.textContent = `${Number(range.value) > 0 ? '+' : ''}${range.value} dB`;
    });
    range.addEventListener('change', async () => change({action: 'effects', effects: {[key]: Number(range.value)}}));
    return el('label', {class: 'eq-row'}, el('span', {}, label), range, value);
  };

  const live = Boolean(s.current?.isLive);
  showDialog('Sound and modes',
    can ? null : el('p', {class: 'muted', style: 'margin:0'}, 'Join the bot\'s voice channel to change the sound.'),
    el('b', {}, 'Effect'),
    el('div', {class: 'chips'}, ...PRESETS.map(([key, label]) => pill(label, s.effects.preset === key, async () => change({action: 'effects', effects: {preset: key}})))),
    el('b', {}, 'Speed'),
    el('div', {class: 'chips'}, ...SPEEDS.map(speed => pill(`${speed}x`, s.effects.speed === speed, async () => change({action: 'effects', effects: {speed}})))),
    live ? el('p', {class: 'muted', style: 'margin:0'}, 'Speed effects don\'t apply to live radio.') : null,
    el('b', {}, 'EQ'),
    slider('bass', 'Bass'), slider('mid', 'Mids'), slider('treble', 'Treble'),
    el('b', {}, 'Modes'),
    el('div', {class: 'chips'},
      pill(`Autoplay ${s.autoplay ? 'on' : 'off'}`, s.autoplay, async () => change({action: 'autoplay', on: !s.autoplay})),
      pill(`24/7 ${s.stay ? 'on' : 'off'}`, s.stay, async () => change({action: 'stay', on: !s.stay}), s.voice ? !can : !s.me.inVoice)),
    el('p', {class: 'muted', style: 'margin:0'}, 'Autoplay plays similar songs when the queue ends. 24/7 keeps the bot in the voice channel. The sound changes for everyone.'),
    el('div', {class: 'row-end'},
      el('button', {type: 'button', class: 'pill', disabled: !can || !s.effectsLabel, onclick: async () => change({action: 'effects', effects: {preset: 'off', speed: 1, bass: 0, mid: 0, treble: 0}})}, 'Reset sound'),
      el('button', {type: 'button', class: 'pill on', onclick: closeDialog}, 'Done')));
}

async function wrongVersionDialog() {
  const list = el('div', {class: 'tracks'}, el('p', {class: 'muted'}, 'Looking for other versions…'));
  showDialog('Pick the right version', list);
  try {
    const hits = await api<SearchHit[]>(g('/api/alternatives'));
    list.replaceChildren(...(hits.length === 0 ? [el('p', {class: 'muted'}, 'No other versions found.')] : hits.map(hit => el('button', {
      class: 'lib-item', onclick: async () => {
        closeDialog();
        await act({action: 'swap', query: hit.query});
      },
    }, tile(hit.title, hit.art), el('div', {class: 'lib-text'}, el('span', {class: 'lib-name'}, hit.title), el('span', {class: 'lib-meta'}, [hit.artist, hit.duration].filter(Boolean).join(' · ')))))));
  } catch (error: unknown) {
    list.replaceChildren(el('p', {class: 'muted'}, (error as Error).message));
  }
}

// ---------- track list ----------

const playingQuery = (query: string) => {
  const id = /[?&]v=([\w-]{11})/.exec(query)?.[1];
  return Boolean(id && (state?.currentKey ?? '').includes(`|${id}|`));
};

const queueRef = (song: State['queue'][number]) => ({position: song.position, url: song.url, offset: song.offset});

/** Moves a queued song to another place (both counted from 0) and shows it right away. */
async function moveInQueue(from: number, to: number) {
  const before = state?.queue ?? [];
  const song = before[from];
  if (!state || !song || from === to || !before[to]) {
    return;
  }

  const queue = before.filter(item => item !== song);
  const after = to === 0 ? null : queueRef(queue[to - 1]);
  queue.splice(to, 0, song);
  state = {...state, queue: queue.map((item, index) => ({...item, position: index + 1}))};
  renderAll();
  if (!await act({action: 'move', song: queueRef(song), after}, {quiet: true})) {
    state = {...state, queue: before};
    renderAll();
  }
}

/** Lets rows be dragged to a new place: anywhere on the row with a mouse, by the handle with a finger. */
function makeSortable(list: HTMLElement, onMove: (from: number, to: number) => unknown) {
  list.classList.add('sortable');
  list.addEventListener('dragstart', event => event.preventDefault());
  list.addEventListener('pointerdown', event => {
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>('.trow');
    if (!row || dragging || event.button !== 0 || target.closest('.more') || (event.pointerType !== 'mouse' && !target.closest('.grip'))) {
      return;
    }

    const rows = [...list.querySelectorAll<HTMLElement>('.trow')];
    const from = rows.indexOf(row);
    const height = row.offsetHeight;
    const scroller = regions.mainScroll;
    const startTop = scroller.scrollTop;
    let to = from;
    let y = event.clientY;
    let frame = 0;

    const place = () => {
      const moved = (y - event.clientY) + (scroller.scrollTop - startTop);
      const limited = Math.max(-from * height, Math.min((rows.length - 1 - from) * height, moved));
      to = from + Math.round(limited / height);
      rows.forEach((other, index) => {
        const shift = index > from && index <= to ? -height : index < from && index >= to ? height : 0;
        other.style.transform = other === row ? `translateY(${limited}px)` : shift ? `translateY(${shift}px)` : '';
      });
    };

    // Scrolls along when the row is held near the top or bottom.
    const follow = () => {
      const box = scroller.getBoundingClientRect();
      const speed = y < box.top + 60 ? -8 : y > box.bottom - 60 ? 8 : 0;
      if (speed) {
        scroller.scrollTop += speed;
        place();
      }

      frame = window.requestAnimationFrame(follow);
    };

    const move = (next: PointerEvent) => {
      if (next.pointerId !== event.pointerId) {
        return;
      }

      y = next.clientY;
      if (!dragging) {
        if (Math.abs(y - event.clientY) < 5) {
          return;
        }

        dragging = true;
        closeMenus();
        list.classList.add('sorting');
        row.classList.add('dragging');
        frame = window.requestAnimationFrame(follow);
      }

      place();
    };

    const finish = (last: Event) => {
      if (last instanceof PointerEvent && last.pointerId !== event.pointerId) {
        return;
      }

      if (last instanceof KeyboardEvent && last.key !== 'Escape') {
        return;
      }

      window.removeEventListener('pointermove', move);
      for (const type of ['pointerup', 'pointercancel', 'keydown']) {
        window.removeEventListener(type, finish);
      }

      window.cancelAnimationFrame(frame);
      if (!dragging) {
        return;
      }

      dragging = false;
      list.classList.remove('sorting');
      rows.forEach(other => {
        other.style.transform = '';
        other.classList.remove('dragging');
      });
      if (last.type === 'pointerup' && to !== from) {
        onMove(from, to);
      } else {
        renderAll();
      }
    };

    window.addEventListener('pointermove', move);
    for (const type of ['pointerup', 'pointercancel', 'keydown']) {
      window.addEventListener(type, finish);
    }
  });
  list.addEventListener('keydown', event => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('.trow');
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (!row || !event.altKey || !step) {
      return;
    }

    event.preventDefault();
    const from = [...list.querySelectorAll('.trow')].indexOf(row);
    onMove(from, from + step);
    document.querySelectorAll<HTMLElement>('.sortable .trow')[from + step]?.focus();
  });
}

function trackList(rows: Row[], {numbered = true, colTitle = 'Added by', onMove}: {numbered?: boolean; colTitle?: string; onMove?: (from: number, to: number) => unknown} = {}) {
  const list = el('div', {class: 'tracks', role: 'list'}, el('div', {class: 'thead'}, el('span', {style: 'text-align:right'}, '#'), el('span', {}, 'Title'), el('span', {}, colTitle), el('span', {style: 'text-align:right'}, 'Time'), onMove ? el('span', {}) : null, el('span', {})));
  if (onMove) {
    makeSortable(list, onMove);
  }

  rows.forEach((row, index) => {
    const line = el('div', {
      class: `trow${row.playing ? ' playing' : ''}`, role: 'listitem', tabindex: 0,
      title: onMove ? 'Drag to reorder · right-click for more' : row.ctx === 'queue' || row.ctx === 'current' ? 'Right-click for options' : 'Double-click to play now · right-click for more',
    });
    const open = (event: MouseEvent | KeyboardEvent, x?: number, y?: number) => {
      event.preventDefault();
      event.stopPropagation();
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      showMenu(songMenu(row), x ?? rect.right - 240, y ?? rect.bottom, row.title);
      line.classList.add('menu-open');
    };

    line.addEventListener('contextmenu', event => open(event, event.clientX, event.clientY));
    line.addEventListener('dblclick', () => {
      if (row.ctx !== 'queue' && row.ctx !== 'current') {
        void act({action: 'playNow', query: row.query});
      }
    });
    line.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        open(event);
      }
    });
    line.append(
      el('span', {class: 'n'}, numbered ? String(row.position ?? index + 1) : '♪'),
      el('div', {class: 't-main'}, img(row.art, 't-art'), el('div', {class: 't-text'}, el('span', {class: 't-title'}, row.title), el('span', {class: 't-sub'}, row.explicit ? el('span', {class: 'explicit', title: 'Explicit'}, 'E') : null, row.sub ?? row.artist))),
      el('span', {class: 't-col'}, row.col ?? ''),
      el('span', {class: 't-time'}, row.length ? time(row.length) : ''),
      ...(onMove ? [el('span', {class: 'grip', 'aria-hidden': 'true'}, svg('grip'))] : []),
      el('button', {class: 'icon more', 'aria-label': `More options for ${row.title}`, onclick: (event: MouseEvent) => open(event)}, svg('more')),
    );
    list.append(line);
  });
  return list;
}

const fromHistory = (songs: HistorySong[], col: (s: HistorySong) => string = s => s.by): Row[] => songs.map(s => ({
  query: s.query, title: s.title, artist: s.artist, art: s.art, length: s.length, ctx: 'history', col: col(s), playing: playingQuery(s.query),
}));

const queueRows = (): Row[] => (state?.queue ?? []).map(song => ({
  query: /^[\w-]{11}$/.test(song.url) ? `https://www.youtube.com/watch?v=${song.url}` : song.url,
  title: song.title, artist: song.artist, art: song.art, length: song.length, ctx: 'queue', position: song.position, url: song.url, offset: song.offset, col: song.requestedBy.name,
}));

const currentRow = (): Row | null => {
  const current = state?.current;
  return current ? {query: current.link ?? '', title: current.title, artist: current.artist, art: current.art, length: current.length, ctx: 'current', col: current.requestedBy.name, playing: true, live: current.isLive} : null;
};

// ---------- views ----------

async function openView(next: View, {keepScroll = false} = {}) {
  closeMenus();
  const changed = JSON.stringify(next) !== JSON.stringify(view);
  view = next;
  mobileLibrary = false;
  fullPlayer = false;
  try {
    if (next.name === 'playlist') {
      detail = await api<PlaylistDetail>(g(`/api/playlist?id=${encodeURIComponent(next.id)}`));
    } else if (next.name === 'artist') {
      if (changed) {
        topExpanded = false;
        discTab = 'Album';
      }

      const spotifyPath = next.sid ? `/api/spotify/artist?id=${next.sid}` : `/api/spotify/artist?name=${encodeURIComponent(next.id)}`;
      const [history, spotify] = await Promise.all([
        api<HistorySong[]>(g(`/api/history?artist=${encodeURIComponent(next.id)}&sort=top&limit=200`)).catch(() => []),
        api<ArtistPage>(g(spotifyPath)).then(page => ({page, error: null}), (error: Error) => ({page: null, error: error.message})),
      ]);
      detail = {history, spotify: spotify.page, spotifyError: spotify.error} satisfies ArtistDetail;
    } else if (next.name === 'album') {
      detail = await api<AlbumDetail>(g(`/api/spotify/album?id=${encodeURIComponent(next.id)}`));
    } else if (next.name === 'session') {
      if (sessions.length === 0) {
        sessions = await api<Session[]>(g('/api/sessions')).catch(() => []);
      }

      detail = await api<HistorySong[]>(g(`/api/session?id=${encodeURIComponent(next.id)}`));
    } else if (next.name === 'history') {
      detail = await api<HistorySong[]>(g('/api/history?limit=200'));
    } else if (next.name === 'liked') {
      detail = await api<LikedSong[]>(g('/api/liked'));
    } else if (next.name === 'blend') {
      detail = await api<BlendPerson[]>(g('/api/people'));
      if (blendPicked.length === 0 && state && (detail as BlendPerson[]).some(person => person.id === state!.me.id)) {
        blendPicked = [state.me.id];
      }
    } else if (next.name === 'quiz') {
      detail = null;
      await loadQuiz();
    } else if (next.name === 'status') {
      detail = await api<Status>(g('/api/status'));
    } else if (next.name === 'year') {
      detail = await api<Wrapped>(g(`/api/wrapped${wrappedMine ? '?me=1' : ''}`));
    } else {
      detail = null;
      if (next.name === 'mix') {
        void watchMix();
      }

      if (next.name === 'radio' && radio.genres.length === 0) {
        void loadRadio();
      }
    }
  } catch (error: unknown) {
    toast(`🚫 ${(error as Error).message}`);
    detail = null;
  }

  signatures.main = '';
  renderAll();
  if (changed && !keepScroll) {
    regions.mainScroll.scrollTop = 0;
  }
}

const hero = (kind: string, title: string, meta: string, art: Node) => el('header', {class: 'hero'}, art, el('div', {class: 'hero-text'}, el('span', {class: 'hero-kind'}, kind), el('h1', {}, title), el('span', {class: 'hero-meta'}, meta)));
const mosaic = (arts: Array<string | null>, name: string) => {
  const pics = [...new Set(arts.filter(Boolean) as string[])].slice(0, 4);
  if (pics.length < 4) {
    return pics[0] ? el('div', {class: 'hero-art single'}, el('img', {src: pics[0], alt: ''})) : el('div', {class: 'hero-art single', style: `background:${tileColor(name)}`});
  }

  return el('div', {class: 'hero-art'}, ...pics.map(src => el('img', {src, alt: ''})));
};

const playActions = (queries: () => string[], extra: Child[] = []) => el('div', {class: 'actions'},
  el('button', {class: 'play-big', 'aria-label': 'Add all to the queue', title: 'Add all to the queue', disabled: queries().length === 0, onclick: async () => act({action: 'addMany', queries: queries()})}, svg('play', 22, true)),
  iconButton('shuffle', 'Shuffle into the queue', () => act({action: 'addMany', queries: [...queries()].sort(() => Math.random() - 0.5)}), {disabled: queries().length === 0}),
  el('button', {class: 'pill outline', disabled: queries().length === 0, onclick: async () => act({action: 'addMany', queries: queries(), playNext: true})}, 'Play next'),
  ...extra);

function renderMain(): Node[] {
  switch (view.name) {
    case 'search': return searchView();
    case 'queue': return queueView();
    case 'lyrics': return [lyricsPage()];
    case 'playlist': return playlistView();
    case 'artist': return artistView();
    case 'album': return albumView();
    case 'session': return sessionView();
    case 'history': return historyView();
    case 'year': return yearView();
    case 'radio': return radioView();
    case 'status': return statusView();
    case 'party': return partyView();
    case 'mix': return mixView();
    case 'liked': return likedView();
    case 'blend': return blendView();
    case 'quiz': return quizView();
    default: return homeView();
  }
}

function songCards(songs: HistorySong[]) {
  return el('div', {class: 'cards'}, ...songs.slice(0, 12).map(song => el('button', {
    class: 'card', title: `${song.title}: click to add · right-click for more`,
    onclick: async () => act({action: 'add', query: song.query}),
    oncontextmenu: (event: MouseEvent) => {
      event.preventDefault();
      showMenu(songMenu(fromHistory([song])[0]), event.clientX, event.clientY, song.title);
    },
  }, img(song.art, 'cover'), el('b', {}, song.title), el('span', {class: 'muted'}, song.artist))));
}

function homeView(): Node[] {
  const hour = new Date().getHours();
  const greeting = hour < 5 ? 'Late night' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const quick = [
    ...playlists.slice(0, 6).map(p => ({name: p.name, art: null as string | null, open: () => openView({name: 'playlist', id: p.id})})),
    {name: 'Radio', art: null, open: () => openView({name: 'radio'})},
    {name: 'Recently played', art: recent[0]?.art ?? null, open: () => openView({name: 'history'})},
    {name: `Wrapped ${new Date().getFullYear()}`, art: null, open: () => openView({name: 'year'})},
  ];
  return [el('div', {class: 'section'},
    el('h2', {style: 'font-size:28px'}, greeting),
    el('div', {class: 'quick'}, ...quick.map(q => el('button', {onclick: q.open}, tile(q.name, q.art), q.name))),
    state && state.queueSize > 0 ? el('div', {}, el('h2', {}, 'Up next'), trackList(queueRows().slice(0, 5), {colTitle: 'Requested by'}), el('button', {class: 'pill', style: 'margin-top:8px', onclick: () => openView({name: 'queue'})}, 'Open the queue')) : null,
    el('h2', {}, 'Recently played'), recent.length ? songCards(recent) : el('p', {class: 'empty'}, 'Songs show up here after they play.'),
    topSongs.length ? el('h2', {}, 'Most played') : null, topSongs.length ? songCards(topSongs) : null)];
}

function queueView(): Node[] {
  const row = currentRow();
  return [el('div', {class: 'section'},
    el('h2', {style: 'font-size:28px'}, 'Queue'),
    el('h2', {}, 'Now playing'),
    row ? trackList([row], {numbered: false, colTitle: 'Requested by'}) : el('p', {class: 'empty'}, 'Nothing playing.'),
    el('div', {style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap'}, el('h2', {}, `Up next · ${plural(state?.queueSize ?? 0, 'song')}`),
      state?.queueSize ? el('button', {class: 'pill', onclick: () => newPlaylistDialog([], true)}, 'Save queue as playlist') : null),
    queueRows().length ? trackList(queueRows(), {colTitle: 'Requested by', onMove: state?.me.inBotChannel && queueRows().length > 1 ? moveInQueue : undefined}) : el('p', {class: 'empty'}, 'The queue is empty. Add songs from search, history or a playlist.'),
    state?.elsewhere.length ? el('h2', {}, 'Playing in other channels') : null,
    ...(state?.elsewhere ?? []).map(other => el('p', {class: 'muted', style: 'margin:0'}, `${other.channel}: ${other.title}`)),
    state?.elsewhere.length ? el('p', {class: 'credit'}, 'Join a voice channel to see and control the music there.') : null)];
}

function searchView(): Node[] {
  const input = el('input', {type: 'search', placeholder: 'What do you want to play? Song, artist, or a link', 'aria-label': 'Search', value: searchQuery}) as HTMLInputElement;
  const form = el('form', {class: 'topbar', role: 'search', onsubmit: async (event: Event) => {
    event.preventDefault();
    searchQuery = input.value.trim();
    searchHits = [];
    if (!searchQuery || /^https?:\/\//.test(searchQuery)) {
      renderAll();
      return;
    }

    searching = true;
    searchSpotify = {artists: [], albums: []};
    renderAll();
    void api<typeof searchSpotify>(g(`/api/spotify/search?q=${encodeURIComponent(searchQuery)}`)).then(found => {
      searchSpotify = found;
      renderAll();
    }, () => undefined);
    try {
      searchHits = await api<SearchHit[]>(g(`/api/search?q=${encodeURIComponent(searchQuery)}`));
      if (searchHits.length === 0) {
        toast('No songs found');
      }
    } catch (error: unknown) {
      toast(`🚫 ${(error as Error).message}`);
    } finally {
      searching = false;
      renderAll();
    }
  }}, input, el('button', {class: 'pill on', type: 'submit', disabled: searching}, searching ? 'Searching…' : 'Search'));
  window.setTimeout(() => {
    if (!isPhone() && !searchQuery && input.isConnected) {
      input.focus();
    }
  });

  const isLink = /^https?:\/\//.test(searchQuery);
  return [form, el('div', {class: 'section'},
    isLink ? el('div', {class: 'actions', style: 'padding:0'},
      el('button', {class: 'pill on', onclick: async () => act({action: 'add', query: searchQuery})}, 'Add to queue'),
      el('button', {class: 'pill', onclick: async () => act({action: 'add', query: searchQuery, playNext: true})}, 'Play next'),
      el('button', {class: 'pill', onclick: async () => act({action: 'plImport', link: searchQuery})}, 'Import as a playlist')) : null,
    !isLink && searchSpotify.artists.length ? el('h2', {}, 'Artists') : null,
    !isLink && searchSpotify.artists.length ? el('div', {class: 'cards'}, ...searchSpotify.artists.map(artist => el('button', {class: 'card', onclick: () => openView({name: 'artist', id: artist.name, sid: artist.id})},
      artist.image ? el('img', {class: 'cover round', src: artist.image, alt: '', loading: 'lazy'}) : el('div', {class: 'cover round', style: `background:${tileColor(artist.name)}`}, artist.name.slice(0, 1)),
      el('b', {}, artist.name), el('span', {class: 'muted'}, 'Artist')))) : null,
    !isLink && searchSpotify.albums.length ? el('h2', {}, 'Albums') : null,
    !isLink && searchSpotify.albums.length ? albumCards(searchSpotify.albums, a => [a.year, a.artist].filter(Boolean).join(' · ')) : null,
    searchHits.length ? el('div', {}, el('h2', {}, 'Songs'), trackList(searchHits.map(hit => ({query: hit.query, title: hit.title, artist: hit.artist || 'Unknown artist', art: hit.art, ctx: 'search' as const, length: clockSeconds(hit.duration)})), {colTitle: ''})) : null,
    !isLink && !searchHits.length && !searching ? el('p', {class: 'empty'}, 'Searches YouTube Music, then YouTube. Double-click a song to play it now, or right-click it for more. Paste a link to add or import it: YouTube, Spotify, SoundCloud, Bandcamp, Mixcloud, Vimeo, an audio file, or a file posted in Discord.') : null)];
}

const PARTY_EMOJI = ['🔥', '❤️', '😂', '🕺', '😭', '👏', '💀', '🙌'];

/** Everyone in the voice channel sees the same song, lyrics and each other's reactions. */
function partyView(): Node[] {
  const current = state?.current;
  if (!current) {
    return [el('div', {class: 'section'}, el('h2', {style: 'font-size:28px'}, 'Listening party'), el('p', {class: 'empty'}, 'Nothing is playing. Start a song and get everyone in here.'))];
  }

  const can = Boolean(state?.me.inBotChannel);
  const lyricsBox = el('div', {class: 'lyrics-card scroll party-lyrics'});
  fillLyrics(lyricsBox, true);
  return [el('div', {class: 'party'},
    el('div', {class: 'party-song'},
      img(current.art, 'party-art'),
      el('div', {class: 'party-title'}, current.title),
      el('div', {class: 'muted'}, `${current.artist} · queued by ${current.requestedBy.name}`),
      el('div', {class: 'party-people'}, ...(state?.voice?.listeners ?? []).map(person => el('span', {class: 'party-person'}, person.avatar ? el('img', {src: person.avatar, alt: ''}) : null, person.name))),
      can ? el('div', {class: 'party-react'}, ...PARTY_EMOJI.map(emoji => el('button', {type: 'button', 'aria-label': `React ${emoji}`, onclick: async () => {
        await act({action: 'react', emoji}, {quiet: true});
        await checkReactions();
      }}, emoji))) : el('p', {class: 'muted', style: 'margin:0'}, 'Join the bot\'s voice channel to react.')),
    lyricsBox)];
}

function floatEmoji(emoji: string, name: string) {
  const bubble = el('div', {class: 'party-float', 'aria-hidden': 'true', style: `left:${8 + (Math.random() * 78)}%`}, el('span', {}, emoji), el('small', {}, name));
  document.body.append(bubble);
  window.setTimeout(() => bubble.remove(), 3200);
}

async function checkReactions() {
  if (view.name !== 'party' || document.hidden) {
    return;
  }

  const reactions = await api<Array<{id: number; name: string; emoji: string}>>(g('/api/reactions')).catch(() => []);
  for (const {id, name, emoji} of reactions) {
    if (id > seenReaction) {
      seenReaction = id;
      floatEmoji(emoji, name);
    }
  }
}

window.setInterval(() => {
  void checkReactions();
}, 1000);

async function startMix(prompt: string) {
  mixPrompt = prompt;
  if (await act({action: 'mix', prompt}, {quiet: true})) {
    await watchMix();
  }
}

/** Checks on the mix until it's done. */
async function watchMix() {
  try {
    mixJob = await api<MixJob | null>(g('/api/mix'));
  } catch {
    // Try again below.
  }

  renderAll();
  if (mixJob?.running && view.name === 'mix') {
    window.setTimeout(() => {
      void watchMix();
    }, 1500);
  }
}

function mixView(): Node[] {
  const box = el('textarea', {id: 'mix-prompt', rows: 3, maxlength: 300, placeholder: 'Late night drive, 2000s rap, songs like Pink + White, hype for ranked…', 'aria-label': 'What do you want to hear?'}) as HTMLTextAreaElement;
  box.value = mixPrompt;
  box.addEventListener('input', () => {
    mixPrompt = box.value;
  });
  const running = Boolean(mixJob?.running);
  const mix = mixJob?.mix;
  const songs = mix?.songs ?? [];
  return [el('div', {class: 'section'},
    el('h2', {style: 'font-size:28px'}, 'AI Mix'),
    el('p', {class: 'muted', style: 'margin:0'}, 'Describe what you want to hear and get about 25 songs to queue or save.'),
    box,
    el('div', {class: 'chips'},
      el('button', {class: 'pill on', disabled: running, onclick: async () => {
        if (mixPrompt.trim()) {
          await startMix(mixPrompt);
        } else {
          toast('Describe what you want, or use Based on us');
        }
      }}, svg('spark', 16), 'Make a mix'),
      el('button', {class: 'pill', disabled: running, onclick: async () => startMix('')}, 'Based on us')),
    running ? el('p', {class: 'empty', role: 'status'}, `${mixJob!.message} This takes up to a minute.`) : null,
    !running && mixJob?.message ? el('p', {class: 'empty', role: 'alert'}, `🚫 ${mixJob.message}`) : null),
  ...(mix && !running ? [
    el('div', {class: 'section', style: 'padding-bottom:0'}, el('h2', {}, mix.name)),
    playActions(() => songs.map(song => song.query), [
      el('button', {class: 'pill outline', onclick: () => newPlaylistDialog(songs, false, mix.name)}, 'Save as playlist'),
    ]),
    el('div', {class: 'section'}, trackList(songs.map(song => ({...song, ctx: 'search' as const})), {colTitle: ''})),
  ] : [])];
}

function likedView(): Node[] {
  const songs = (detail as LikedSong[] | null) ?? [];
  const rows: Row[] = songs.map(song => ({...song, ctx: 'liked', playing: playingQuery(song.query)}));
  return [
    hero('Playlist', 'Liked songs', `${plural(songs.length, 'song')} · only you see this list`, mosaic(songs.map(song => song.art), 'Liked songs')),
    playActions(() => songs.map(song => song.query), songs.length ? [el('button', {class: 'pill outline', onclick: () => newPlaylistDialog(songs, false, 'Liked songs')}, 'Save as playlist')] : []),
    el('div', {class: 'section'}, rows.length ? trackList(rows, {colTitle: ''}) : el('p', {class: 'empty'}, 'Press the thumbs up on a song and it shows up here. Autoplay uses your likes too.')),
  ];
}

async function makeBlend() {
  blendLoading = true;
  renderAll();
  try {
    blend = await api<Blend>(g(`/api/blend?people=${blendPicked.join(',')}`));
  } catch (error: unknown) {
    toast(`🚫 ${(error as Error).message}`);
  }

  blendLoading = false;
  renderAll();
}

function blendView(): Node[] {
  const people = (detail as BlendPerson[] | null) ?? [];
  const from = (names: string[]) => (blend && names.length === blend.people.length ? (names.length === 2 ? 'Both' : 'Everyone') : names.join(', '));
  return [el('div', {class: 'section'},
    el('h2', {style: 'font-size:28px'}, 'Blend'),
    el('p', {class: 'muted', style: 'margin:0 0 14px'}, 'Pick two or more people for a match score and a playlist: songs you share, plus favorites to introduce to each other.'),
    people.length < 2 ? el('p', {class: 'empty'}, 'A blend needs at least two people who have added songs here.') : el('div', {class: 'chips'}, ...people.map(person => {
      const on = blendPicked.includes(person.id);
      return el('button', {class: `pill${on ? ' on' : ''}`, 'aria-pressed': on ? 'true' : 'false', title: `${plural(person.plays, 'song')} added`, onclick: () => {
        if (!on && blendPicked.length >= 8) {
          toast('Up to 8 people fit in a blend');
          return;
        }

        blendPicked = on ? blendPicked.filter(id => id !== person.id) : [...blendPicked, person.id];
        renderAll();
      }}, person.name);
    })),
    people.length < 2 ? null : el('button', {class: 'pill on', style: 'margin-top:16px', disabled: blendPicked.length < 2 || blendLoading, onclick: makeBlend}, svg('blend', 16), blendLoading ? 'Blending…' : 'Make a blend')),
  ...(blend && !blendLoading ? [
    hero(`${blend.match}% match`, blend.people.join(' + '), blend.topArtist ? `You agree most on ${blend.topArtist}` : 'No artists in common yet, so these are all introductions', mosaic(blend.songs.map(song => song.art), blend.people.join(' '))),
    playActions(() => blend!.songs.map(song => song.query), [
      el('button', {class: 'pill outline', onclick: () => newPlaylistDialog(blend!.songs, false, blend!.people.join(' + ').slice(0, 50))}, 'Save as playlist'),
    ]),
    el('div', {class: 'section'}, trackList(blend.songs.map(song => ({...song, ctx: 'search' as const, col: from(song.from), playing: playingQuery(song.query)})), {colTitle: 'From'})),
  ] : [])];
}

async function loadQuiz() {
  quiz = await api<Quiz | null>(g('/api/quiz')).catch(() => quiz);
  quizEnds = Date.now() + ((quiz?.secondsLeft ?? 0) * 1000);
}

const quizAct = async (body: Record<string, unknown>) => {
  await act(body, {quiet: body.action !== 'quizStart'});
  await loadQuiz();
  renderAll();
};

let quizPolling = false;
window.setInterval(async () => {
  if (view.name !== 'quiz' || document.hidden || quizPolling) {
    return;
  }

  quizPolling = true;
  await loadQuiz();
  quizPolling = false;
  renderAll();
}, 1000);

function quizView(): Node[] {
  const q = quiz;
  const can = Boolean(state?.me.inBotChannel);
  const title = el('h2', {style: 'font-size:28px'}, 'Music quiz');
  const board = q?.scores.length ? el('div', {class: 'quiz-board'}, ...q.scores.map((person, index) => el('p', {class: 'status-line'}, el('b', {}, `${index + 1}. ${person.name}`), el('span', {class: 'muted'}, plural(person.points, 'point')), q.phase === 'reveal' && person.gained ? el('span', {class: 'quiz-gain'}, `+${person.gained}`) : null))) : null;
  if (!q || q.phase === 'over') {
    const [first] = q?.scores ?? [];
    const winners = (q?.scores ?? []).filter(person => person.points === first?.points).map(person => person.name);
    return [el('div', {class: 'section'}, title,
      q ? el('h2', {}, first ? `🏆 ${winners.join(' and ')} ${winners.length > 1 ? 'tied' : 'won'} with ${plural(first.points, 'point')}` : 'Quiz over, nobody scored') : null,
      q?.endReason ? el('p', {class: 'muted'}, q.endReason) : null,
      board,
      el('p', {class: 'muted', style: 'margin:0 0 14px'}, 'I play clips of songs you\'ve added here, and everyone in the voice channel races to name them, here or in Discord. The first right answer gets 3 points, the second 2, everyone else 1. Your queue waits and goes on afterwards.'),
      el('div', {class: 'chips'}, ...[5, 10, 15].map(rounds => el('button', {class: `pill${rounds === 10 ? ' on' : ''}`, disabled: !state?.me.inVoice, onclick: async () => quizAct({action: 'quizStart', rounds})}, `Play ${rounds} songs`))),
      state?.me.inVoice ? null : el('p', {class: 'muted'}, 'Join a voice channel to start one.'))];
  }

  return [el('div', {class: 'section'},
    el('div', {style: 'display:flex;align-items:center;justify-content:space-between;gap:8px'}, title, el('button', {class: 'pill', disabled: !can, onclick: async () => quizAct({action: 'quizStop'})}, 'Stop quiz')),
    q.phase === 'loading' ? el('p', {class: 'empty', role: 'status'}, 'Get ready. The first song is loading…') : el('div', {class: 'quiz'},
      el('div', {class: 'muted'}, `Song ${q.round} of ${q.rounds} · `, el('span', {id: 'quiz-time'}, '')),
      el('div', {class: 'quiz-prompt', role: 'status'}, q.phase === 'reveal' ? q.reveal : q.prompt),
      el('div', {class: 'quiz-choices'}, ...q.choices.map((choice, index) => el('button', {
        class: `quiz-choice${index === q.answer ? ' is-right' : q.answer !== null && index === q.mine ? ' is-wrong' : index === q.mine ? ' is-mine' : ''}`,
        disabled: !can || q.phase !== 'asking' || q.mine !== null, 'aria-pressed': index === q.mine ? 'true' : 'false',
        onclick: async () => quizAct({action: 'quizAnswer', id: q.id, round: q.round, choice: index}),
      }, choice))),
      el('p', {class: 'muted', style: 'margin:0'}, !can ? 'Join the voice channel to play.' : q.answered.length ? `Locked in: ${q.answered.join(', ')}` : 'Nobody has answered yet.')),
    board)];
}

function statusView(): Node[] {
  const s = detail as Status | null;
  if (!s) {
    return [el('p', {class: 'empty section'}, 'Couldn\'t load the status.')];
  }

  const stat = (label: string, value: string) => el('div', {class: 'stat'}, el('span', {}, label), el('b', {}, value));
  const hours = (Date.now() - new Date(s.startedAt).getTime()) / 3_600_000;
  const line = (left: string, right: string) => el('p', {class: 'status-line'}, el('b', {}, left), el('span', {class: 'muted'}, right));
  return [el('div', {class: 'section'},
    el('div', {style: 'display:flex;align-items:center;justify-content:space-between;gap:8px'}, el('h2', {style: 'font-size:28px'}, 'Status'),
      el('button', {class: 'pill', onclick: async () => openView({name: 'status'}, {keepScroll: true})}, 'Refresh')),
    el('div', {class: 'stat-grid'},
      stat('Discord', s.connected ? 'Connected' : 'Reconnecting'),
      stat('Response time', `${s.ping} ms`),
      stat('Running for', hours < 1 ? `${Math.round(hours * 60)} min` : hours < 48 ? `${Math.floor(hours)} h` : `${Math.floor(hours / 24)} days`),
      stat('Memory', `${s.memoryMb} MB`),
      stat('yt-dlp', s.ytDlp.version ?? 'not found'),
      stat('yt-dlp auto-update', s.ytDlp.autoUpdate ? 'On' : 'Off')),
    el('h2', {}, 'Voice channels'),
    ...(s.rooms.length ? s.rooms.map(room => line(room.channel, room.song ?? 'Nothing playing')) : [el('p', {class: 'empty'}, 'Not in a voice channel.')]),
    s.helpers.length ? el('h2', {}, 'Extra bots') : null,
    ...s.helpers.map(bot => el('p', {class: 'status-line'}, el('b', {}, bot.name), el('span', {class: 'muted'}, bot.state), bot.invite ? el('a', {class: 'pill', href: bot.invite, target: '_blank', rel: 'noopener'}, 'Invite') : null)),
    el('h2', {}, 'Songs that couldn\'t play'),
    ...(s.problems.length ? s.problems.map(problem => line(problem.title, `${new Date(problem.at).toLocaleString()} · ${problem.reason}`)) : [el('p', {class: 'empty'}, 'None since the last restart.')]))];
}

async function loadRadio() {
  radioLoading = true;
  renderAll();
  const wanted = JSON.stringify([radioQuery, radioGenre]);
  try {
    const found = await api<typeof radio>(g(`/api/radio?q=${encodeURIComponent(radioQuery)}&genre=${encodeURIComponent(radioGenre)}`));
    if (wanted !== JSON.stringify([radioQuery, radioGenre])) {
      return; // Someone picked another genre meanwhile.
    }

    radio = found;
  } catch (error: unknown) {
    toast(`🚫 ${(error as Error).message}`);
  }

  radioLoading = false;
  renderAll();
}

function radioView(): Node[] {
  const input = el('input', {type: 'search', placeholder: 'Find a station by name', 'aria-label': 'Find a station', value: radioQuery}) as HTMLInputElement;
  const form = el('form', {class: 'topbar', role: 'search', onsubmit: (event: Event) => {
    event.preventDefault();
    radioQuery = input.value.trim();
    radioGenre = '';
    void loadRadio();
  }}, input, el('button', {class: 'pill on', type: 'submit', disabled: radioLoading}, radioLoading ? 'Looking…' : 'Search'));
  const chip = (label: string, value: string) => el('button', {class: `pill${!radioQuery && radioGenre === value ? ' on' : ''}`, onclick: () => {
    radioQuery = '';
    radioGenre = value;
    void loadRadio();
  }}, label);

  return [form, el('div', {class: 'section'},
    el('h2', {style: 'font-size:28px'}, 'Radio'),
    el('div', {class: 'chips'}, chip('Popular', ''), ...radio.genres.map(genre => chip(genre, genre))),
    el('h2', {}, radioQuery ? `Stations matching “${radioQuery}”` : radioGenre || 'Popular stations'),
    radio.stations.length ? el('div', {class: 'cards'}, ...radio.stations.map(station => el('button', {
      class: 'card', title: `${station.name}: click to play · right-click for more`,
      onclick: async () => act({action: 'playNow', query: station.query}),
      oncontextmenu: (event: MouseEvent) => {
        event.preventDefault();
        showMenu(songMenu({query: station.query, title: station.name, artist: 'Radio', art: station.art, ctx: 'search', live: true}), event.clientX, event.clientY, station.name);
      },
    }, stationLogo(station), el('b', {}, station.name), el('span', {class: 'muted'}, [station.country, station.tags[0]].filter(Boolean).join(' · ') || 'Internet radio'))))
      : el('p', {class: 'empty'}, radioLoading ? 'Looking for stations…' : 'No stations found. Try another name or genre.'),
    el('p', {class: 'credit'}, 'Stations from radio-browser.info'))];
}

function stationLogo(station: Station) {
  const blank = () => el('div', {class: 'cover logo', style: `background:${tileColor(station.name)}`}, station.name.slice(0, 1).toUpperCase());
  if (!station.art) {
    return blank();
  }

  const logo = el('img', {class: 'cover logo', src: station.art, alt: '', loading: 'lazy'});
  logo.addEventListener('error', () => logo.replaceWith(blank()));
  return logo;
}

function playlistView(): Node[] {
  const playlist = detail as PlaylistDetail | null;
  if (!playlist) {
    return [el('p', {class: 'empty section'}, 'That playlist couldn\'t be loaded.')];
  }

  const info = playlists.find(p => p.id === playlist.id);
  const total = playlist.songs.reduce((sum, s) => sum + s.length, 0);
  const rows: Row[] = playlist.songs.map(s => ({query: s.query, title: s.title, artist: s.artist, art: s.art, length: s.length, ctx: 'playlist', playlistSongId: s.id, playing: playingQuery(s.query)}));
  const more = iconButton('more', 'Playlist options', event => {
    const r = anchor(event);
    showMenu([
      {label: 'Shuffle play', run: () => act({action: 'plPlay', id: playlist.id, shuffle: true})},
      ...(playlist.canEdit ? [
        {label: '', sep: true},
        {label: 'Rename', run: () => formDialog('Rename playlist', 'Playlist name', playlist.name, 'Save', async name => act({action: 'plRename', id: playlist.id, name}))},
        {label: 'Delete', danger: true, run: () => showDialog(`Delete ${playlist.name}?`, el('p', {class: 'muted'}, `This deletes the playlist and its ${plural(playlist.songs.length, 'song')} for everyone. It can't be undone.`),
          el('div', {class: 'row-end'}, el('button', {class: 'pill', onclick: closeDialog}, 'Cancel'), el('button', {class: 'pill on', style: 'background:var(--danger)', onclick: async () => {
            closeDialog();
            if (await act({action: 'plDelete', id: playlist.id})) {
              await openView({name: 'home'});
            }
          }}, 'Delete')))},
      ] : []),
    ], r.left, r.bottom + 4, playlist.name);
  });
  return [
    hero('Playlist', playlist.name, `${info?.by ?? ''} · ${plural(playlist.songs.length, 'song')}, ${Math.round(total / 60)} min`, mosaic(playlist.songs.map(s => s.art), playlist.name)),
    playActions(() => playlist.songs.map(s => s.query), [more]),
    el('div', {class: 'section'}, rows.length ? trackList(rows, {colTitle: 'Artist'}) : el('p', {class: 'empty'}, 'This playlist is empty. Right-click any song and choose Save to playlist.')),
  ];
}

const spRows = (tracks: SpTrack[], col: (t: SpTrack) => string = t => t.artists.join(', '), numbered = false): Row[] => tracks.map((t, i) => ({
  query: t.query, title: t.title, artist: t.artist, art: t.art, length: t.length, explicit: t.explicit, ctx: 'search', col: col(t),
  position: numbered ? (t.number ?? i + 1) : undefined, playing: state?.current?.link === t.query,
}));

const albumCards = (albums: SpAlbum[], sub: (a: SpAlbum) => string) => el('div', {class: 'cards'}, ...albums.map(album => el('button', {
  class: 'card', title: `${album.name}: click to open · right-click for more`,
  onclick: () => openView({name: 'album', id: album.id}),
  oncontextmenu: (event: MouseEvent) => {
    event.preventDefault();
    showMenu(albumMenu(album), event.clientX, event.clientY, album.name);
  },
}, img(album.art, 'cover'), el('b', {}, album.name), el('span', {class: 'muted'}, sub(album)))));

function artistView(): Node[] {
  const data = detail as ArtistDetail | null;
  const history = data?.history ?? [];
  const page = data?.spotify;
  const artist = page?.artist;
  const name = artist?.name ?? (view.name === 'artist' ? view.id : '');
  const plays = history.reduce((sum, s) => sum + s.plays, 0);
  const top = page?.top ?? [];
  const meta = [artist?.genres.join(', '), plays ? `${plural(plays, 'play')} on this server` : ''].filter(Boolean).join(' · ');
  const art = artist?.image ? el('div', {class: 'hero-art single round'}, el('img', {src: artist.image, alt: ''})) : mosaic([history[0]?.art ?? null], name);
  const queries = () => (top.length ? top.map(t => t.query) : history.map(s => s.query));

  const sections: Child[] = [];
  if (top.length) {
    sections.push(el('h2', {}, 'Popular'), trackList(spRows(top.slice(0, topExpanded ? 10 : 5), t => t.artists.join(', ')), {colTitle: 'Artists'}));
    if (top.length > 5) {
      sections.push(el('button', {class: 'pill', style: 'margin:8px 0 0 4px', onclick: () => {
        topExpanded = !topExpanded;
        renderAll();
      }}, topExpanded ? 'Show less' : 'See more'));
    }
  }

  const albums = page?.albums ?? [];
  if (albums.length) {
    const kinds: Array<[typeof discTab, string, (a: SpAlbum) => boolean]> = [
      ['Album', 'Albums', a => a.kind === 'Album'],
      ['Single', 'Singles and EPs', a => a.kind === 'Single' || a.kind === 'EP'],
      ['Compilation', 'Compilations', a => a.kind === 'Compilation'],
    ];
    const available = kinds.filter(([, , test]) => albums.some(test));
    const active = available.find(([key]) => key === discTab) ?? available[0];
    sections.push(
      el('h2', {}, 'Discography'),
      el('div', {class: 'tabs', role: 'tablist', style: 'padding:0;margin-bottom:14px'}, ...available.map(([key, label]) => el('button', {class: `pill${key === active[0] ? ' on' : ''}`, role: 'tab', 'aria-selected': key === active[0] ? 'true' : 'false', onclick: () => {
        discTab = key;
        renderAll();
      }}, label))),
      albumCards(albums.filter(active[2]), a => [a.year, a.kind === 'Album' ? '' : a.kind].filter(Boolean).join(' · ')),
    );
  }

  const problems = [...(page?.problems ?? []), ...(data?.spotifyError ? [data.spotifyError] : [])];
  if (problems.length) {
    sections.push(el('p', {class: 'empty'}, `Spotify had a problem: ${[...new Set(problems)].join(' · ')}`));
  } else if (!page?.artist) {
    sections.push(el('p', {class: 'empty'}, 'Couldn\'t find this artist on Spotify.'));
  }

  sections.push(el('h2', {}, 'Played on this server'), history.length ? trackList(fromHistory(history, s => plural(s.plays, 'play')), {colTitle: 'Plays'}) : el('p', {class: 'empty'}, 'Nothing by this artist has played here yet.'));

  return [
    hero('Artist', name, meta || ' ', art),
    playActions(queries, artist ? [iconButton('more', 'Artist options', event => {
      const r = anchor(event);
      showMenu([{label: 'Copy Spotify link', run: () => copyText(artist.url)}], r.left, r.bottom + 4, artist.name);
    })] : []),
    el('div', {class: 'section'}, ...sections),
  ];
}

function albumView(): Node[] {
  const data = detail as AlbumDetail | null;
  if (!data?.album) {
    return [el('p', {class: 'empty section'}, `That album couldn't be loaded${data?.spotifyError ? ` (Spotify: ${data.spotifyError})` : ''}.`)];
  }

  const {tracks} = data;
  const {album} = data;
  const total = tracks.reduce((sum, t) => sum + t.length, 0);
  const songs = (): SongLike[] => tracks.map(t => ({query: t.query, title: t.title, artist: t.artist, length: t.length, art: t.art ?? album.art}));
  const more = iconButton('more', 'Album options', event => {
    const r = anchor(event);
    showMenu([
      {label: 'Save to playlist', submenu: () => saveToItems(songs)},
      {label: '', sep: true},
      ...(album.artist ? [{label: 'Go to artist', run: () => openView({name: 'artist', id: album.artist, sid: album.artistId ?? undefined})}] : []),
      {label: 'Copy link', run: () => copyText(album.url)},
    ], r.left, r.bottom + 4, album.name);
  });
  const artistLink = el('button', {class: 'link', onclick: () => openView({name: 'artist', id: album.artist, sid: album.artistId ?? undefined})}, album.artist);
  const header = el('header', {class: 'hero'}, mosaic([album.art], album.name), el('div', {class: 'hero-text'},
    el('span', {class: 'hero-kind'}, album.kind),
    el('h1', {}, album.name),
    el('span', {class: 'hero-meta'}, artistLink, ` · ${[album.year, plural(tracks.length, 'song'), `${Math.round(total / 60)} min`].filter(Boolean).join(' · ')}`)));
  return [
    header,
    el('div', {class: 'actions'},
      el('button', {class: 'play-big', 'aria-label': 'Add the album to the queue', title: 'Add the album to the queue', onclick: async () => act({action: 'add', query: album.url})}, svg('play', 22, true)),
      iconButton('shuffle', 'Shuffle into the queue', () => act({action: 'addMany', queries: tracks.map(t => t.query).sort(() => Math.random() - 0.5)})),
      el('button', {class: 'pill outline', onclick: async () => act({action: 'add', query: album.url, playNext: true})}, 'Play next'),
      el('button', {class: 'pill outline', onclick: (event: MouseEvent) => {
        event.stopPropagation();
        const r = anchor(event);
        showMenu(saveToItems(songs), r.left, r.bottom + 4, 'Save to playlist');
      }}, svg('plus', 16), 'Save to playlist'),
      more),
    el('div', {class: 'section'}, trackList(spRows(tracks, t => t.artists.join(', '), true), {colTitle: 'Artists'})),
  ];
}

const sessionDate = (iso: string) => new Date(iso).toLocaleString(undefined, {weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});

function sessionView(): Node[] {
  const songs = (detail as HistorySong[] | null) ?? [];
  const session = sessions.find(s => view.name === 'session' && s.id === view.id);
  const date = session ? sessionDate(session.startedAt) : 'Session';
  return [
    hero('Listening session', date, `${session ? `${session.people.join(', ')} · ` : ''}${plural(songs.length, 'song')}`, mosaic(songs.map(s => s.art), date)),
    playActions(() => songs.map(s => s.query)),
    el('div', {class: 'section'}, trackList(fromHistory(songs))),
  ];
}

function historyView(): Node[] {
  const songs = (detail as HistorySong[] | null) ?? [];
  return [
    hero('History', 'Recently played', `${plural(songs.length, 'song')} · newest first`, mosaic(songs.map(s => s.art), 'History')),
    el('div', {class: 'section'}, trackList(fromHistory(songs, s => `${s.by} · ${new Date(s.lastPlayed).toLocaleDateString(undefined, {month: 'short', day: 'numeric'})}`), {colTitle: 'Last played by'})),
  ];
}

function yearView(): Node[] {
  const w = detail as Wrapped | null;
  if (!w) {
    return [el('p', {class: 'empty section'}, 'Couldn\'t load the year.')];
  }

  const choose = (mine: boolean) => async () => {
    wrappedMine = mine;
    await openView({name: 'year'}, {keepScroll: true});
  };

  const stat = (label: string, value: string) => el('div', {class: 'stat'}, el('span', {}, label), el('b', {}, value));
  return [
    hero('Wrapped', `${w.mine ? 'Your' : state?.guild.name ?? 'Server'} ${w.year}`, w.plays ? `${plural(w.plays, 'play')} · ${plural(Math.round(w.minutes / 60), 'hour')} of music` : 'Nothing played yet this year', mosaic(w.topSongs.map(s => s.art), 'Wrapped')),
    el('div', {class: 'actions'},
      el('div', {class: 'tabs', style: 'padding:0', role: 'tablist'},
        el('button', {class: `pill${w.mine ? '' : ' on'}`, role: 'tab', 'aria-selected': w.mine ? 'false' : 'true', onclick: choose(false)}, 'Whole server'),
        el('button', {class: `pill${w.mine ? ' on' : ''}`, role: 'tab', 'aria-selected': w.mine ? 'true' : 'false', onclick: choose(true)}, 'Just me')),
      w.topSongs.length ? el('button', {class: 'pill outline', onclick: async () => act({action: 'addMany', queries: w.topSongs.map(s => s.query)})}, 'Queue the top songs') : null),
    el('div', {class: 'section'},
      el('div', {class: 'stat-grid'},
        stat('Songs played', w.plays.toLocaleString()), stat('Different songs', w.uniqueSongs.toLocaleString()), stat('Minutes listened', w.minutes.toLocaleString()),
        stat('Sessions', w.sessions.toLocaleString()), stat('Skip rate', `${w.skipRate}%`), w.busiestDay ? stat('Busiest day', w.busiestDay.day) : null),
      w.topSongs.length ? el('h2', {}, 'Top songs') : null, w.topSongs.length ? trackList(fromHistory(w.topSongs, s => plural(s.plays, 'play')), {colTitle: 'Plays'}) : null,
      w.topArtists.length ? el('h2', {}, 'Top artists') : null,
      w.topArtists.length ? el('div', {class: 'cards'}, ...w.topArtists.map((a, i) => el('button', {class: 'card', onclick: () => openView({name: 'artist', id: a.artist})}, el('div', {class: 'cover', style: `background:${tileColor(a.artist)}`}, `${i + 1}`), el('b', {}, a.artist), el('span', {class: 'muted'}, plural(a.plays, 'play'))))) : null,
      !w.mine && w.topDjs.length ? el('h2', {}, 'Top DJs') : null,
      !w.mine && w.topDjs.length ? el('div', {class: 'stat-grid'}, ...w.topDjs.map((dj, i) => stat(`#${i + 1} · ${plural(dj.plays, 'song')}`, dj.name))) : null,
      w.longestSession || w.repeat || w.mostSkipped ? el('h2', {}, 'Big moments') : null,
      el('div', {class: 'stat-grid'},
        w.longestSession ? stat(`Longest session · ${plural(w.longestSession.songs, 'song')}`, `${Math.round(w.longestSession.minutes / 6) / 10} hrs`) : null,
        w.repeat ? stat(`On repeat · ${w.repeat.day} · ×${w.repeat.plays}`, w.repeat.song.title) : null,
        w.mostSkipped ? stat('Most skipped song', w.mostSkipped.title) : null,
        !w.mine && w.mostSkippedDj ? stat(`Most skipped DJ · ${w.mostSkippedDj.percent}%`, w.mostSkippedDj.name) : null)),
  ];
}

function lyricsPage(): HTMLElement {
  const current = state?.current;
  const page = el('div', {class: 'lyrics-page'}, el('h2', {style: 'margin:0 0 24px;font-size:16px;color:rgba(255,255,255,.85)'}, current ? `${current.title} · ${current.artist}` : 'Lyrics'));
  fillLyrics(page, true);
  return page;
}

function fillLyrics(container: HTMLElement, big: boolean) {
  if (!state?.current) {
    container.append(el('p', {class: big ? 'lyric past' : 'credit'}, 'Nothing is playing.'));
    return;
  }

  if (!lyrics || lyrics.key !== state.currentKey) {
    container.append(el('p', {class: big ? 'lyric past' : 'credit'}, 'Looking for lyrics…'));
    return;
  }

  if (lyrics.instrumental) {
    container.append(el('p', {class: 'lyric now'}, '♪ Instrumental'));
  } else if (lyrics.synced) {
    lyrics.synced.forEach((line, i) => container.append(el(big ? 'p' : 'div', {
      class: 'lyric', 'data-i': i, title: big ? 'Jump here' : undefined,
      onclick: big ? async () => act({action: 'seek', seconds: line.time}, {quiet: true}) : undefined,
    }, line.text || '♪')));
  } else if (lyrics.plain) {
    container.append(el('div', {class: 'lyrics-plain', style: big ? '' : 'font-size:15px'}, lyrics.plain));
  } else {
    container.append(el('p', {class: big ? 'lyric past' : 'credit'}, 'No lyrics found for this song.'));
  }

  if (lyrics.found) {
    container.append(el('p', {class: 'credit', style: 'margin-top:16px'}, 'Lyrics from LRCLIB (community)'));
  }

  lastLyricIndex = -2;
}

// ---------- regions ----------

const regions = {
  app: el('div', {class: 'app'}),
  side: el('nav', {class: 'panel side', 'aria-label': 'Library'}),
  main: el('main', {class: 'panel main'}),
  mainScroll: el('div', {class: 'scroll'}),
  right: el('aside', {class: 'panel right', 'aria-label': 'Now playing'}),
  bar: el('footer', {class: 'bar', 'aria-label': 'Player'}),
  tabbar: el('div', {class: 'tabbar', role: 'tablist'}),
  full: el('div', {class: 'fullplayer', role: 'dialog', 'aria-label': 'Now playing'}),
};
regions.main.append(regions.mainScroll);
for (const scroller of [regions.mainScroll, regions.right]) {
  scroller.addEventListener('wheel', () => {
    lyricsUserScrolledAt = Date.now();
  }, {passive: true, capture: true});
  scroller.addEventListener('touchmove', () => {
    lyricsUserScrolledAt = Date.now();
  }, {passive: true, capture: true});
}

const signatures = {side: '', main: '', right: '', bar: '', tabbar: ''};
const replaceIfChanged = (key: keyof typeof signatures, node: HTMLElement, signature: string, build: () => Child[]) => {
  if (signatures[key] === signature) {
    return false;
  }

  signatures[key] = signature;
  const tops = [...node.querySelectorAll<HTMLElement>('.scroll')].map(s => s.scrollTop);
  const ownTop = node.scrollTop;
  node.replaceChildren(...build().filter(Boolean) as Node[]);
  node.scrollTop = ownTop;
  node.querySelectorAll<HTMLElement>('.scroll').forEach((s, i) => {
    s.scrollTop = tops[i] ?? 0;
  });
  return true;
};

function renderSide(): Child[] {
  const filter = libFilter.toLowerCase();
  const match = (text: string) => !filter || text.toLowerCase().includes(filter);
  const item = (name: string, meta: string, art: Node, active: boolean, open: () => unknown, contextmenu?: (e: MouseEvent) => void) => el('button', {class: `lib-item${active ? ' active' : ''}`, onclick: open, oncontextmenu: contextmenu}, art, el('div', {class: 'lib-text'}, el('span', {class: 'lib-name'}, name), el('span', {class: 'lib-meta'}, meta)));
  let items: Node[] = [];
  if (libTab === 'playlists') {
    items = [
      match('Liked songs') ? item('Liked songs', 'Songs you gave a thumbs up', tile('Liked songs'), view.name === 'liked', () => openView({name: 'liked'})) : null,
      match('Recently played') ? item('Recently played', 'History', tile('Recently played', recent[0]?.art), view.name === 'history', () => openView({name: 'history'})) : null,
      ...playlists.filter(p => match(p.name)).map(p => item(p.name, `Playlist · ${p.by} · ${plural(p.songCount, 'song')}`, tile(p.name), view.name === 'playlist' && view.id === p.id, () => openView({name: 'playlist', id: p.id}), (e: MouseEvent) => {
        e.preventDefault();
        showMenu([
          {label: 'Open', run: () => openView({name: 'playlist', id: p.id})},
          {label: 'Add to queue', run: () => act({action: 'plPlay', id: p.id})},
          {label: 'Play next', run: () => act({action: 'plPlay', id: p.id, playNext: true})},
          {label: 'Shuffle play', run: () => act({action: 'plPlay', id: p.id, shuffle: true})},
        ], e.clientX, e.clientY, p.name);
      })),
    ].filter(Boolean) as Node[];
  } else if (libTab === 'artists') {
    items = artists.filter(a => match(a.name)).map(a => item(a.name, `Artist · ${plural(a.plays, 'play')}`, tile(a.name, a.art, true), view.name === 'artist' && view.id === a.name, () => openView({name: 'artist', id: a.name})));
  } else if (libTab === 'history') {
    items = recent.filter(s => match(`${s.title} ${s.artist}`)).map(s => item(s.title, `${s.artist} · ${s.by}`, tile(s.title, s.art), false, () => act({action: 'add', query: s.query}), (e: MouseEvent) => {
      e.preventDefault();
      showMenu(songMenu(fromHistory([s])[0]), e.clientX, e.clientY, s.title);
    }));
  } else {
    items = sessions.filter(s => match(`${s.people.join(' ')} ${s.preview.join(' ')}`)).map(s => item(sessionDate(s.startedAt), `${plural(s.songs, 'song')} · ${s.people.join(', ')}`, tile('Session', null), view.name === 'session' && view.id === s.id, () => openView({name: 'session', id: s.id})));
  }

  const filterInput = el('input', {class: 'side-search', type: 'search', placeholder: `Filter ${libTab}`, 'aria-label': `Filter ${libTab}`, value: libFilter}) as HTMLInputElement;
  filterInput.addEventListener('input', () => {
    libFilter = filterInput.value;
    renderAll();
    const again = regions.side.querySelector<HTMLInputElement>('.side-search');
    again?.focus();
    again?.setSelectionRange(libFilter.length, libFilter.length);
  });

  const tab = (key: typeof libTab, label: string) => el('button', {class: `pill${libTab === key ? ' on' : ''}`, role: 'tab', 'aria-selected': libTab === key ? 'true' : 'false', onclick: async () => {
    libTab = key;
    libFilter = '';
    if (key === 'artists') {
      artists = await api<Artist[]>(g('/api/artists')).catch(() => artists);
    }

    if (key === 'sessions') {
      sessions = await api<Session[]>(g('/api/sessions')).catch(() => sessions);
    }

    renderAll();
  }}, label);

  return [
    el('div', {class: 'nav-row'},
      el('button', {class: `pill${view.name === 'home' ? ' on' : ''}`, onclick: () => openView({name: 'home'})}, svg('home', 16), 'Home'),
      el('button', {class: `pill${view.name === 'search' ? ' on' : ''}`, onclick: () => openView({name: 'search'})}, svg('search', 16), 'Search'),
      el('button', {class: `pill${view.name === 'year' ? ' on' : ''}`, onclick: () => openView({name: 'year'})}, 'Wrapped'),
      el('button', {class: `pill${view.name === 'radio' ? ' on' : ''}`, onclick: () => openView({name: 'radio'})}, svg('radio', 16), 'Radio'),
      state?.aiMix ? el('button', {class: `pill${view.name === 'mix' ? ' on' : ''}`, onclick: () => openView({name: 'mix'})}, svg('spark', 16), 'AI Mix') : null,
      el('button', {class: `pill${view.name === 'party' ? ' on' : ''}`, onclick: () => openView({name: 'party'})}, svg('party', 16), 'Party'),
      el('button', {class: `pill${view.name === 'blend' ? ' on' : ''}`, onclick: () => openView({name: 'blend'})}, svg('blend', 16), 'Blend'),
      el('button', {class: `pill${view.name === 'quiz' ? ' on' : ''}`, onclick: () => openView({name: 'quiz'})}, svg('quiz', 16), 'Quiz')),
    otherGuilds.length > 1 ? el('select', {class: 'side-search', 'aria-label': 'Server', onchange: (e: Event) => {
      try {
        window.localStorage.setItem('guild', (e.target as HTMLSelectElement).value);
      } catch {}

      location.reload();
    }}, ...otherGuilds.map(gd => el('option', {value: gd.id, selected: gd.id === guildId}, gd.name))) : null,
    el('div', {class: 'side-head'}, el('b', {}, 'Library'), el('button', {class: 'pill', onclick: (e: MouseEvent) => {
      e.stopPropagation();
      const r = anchor(e);
      showMenu([
        {label: 'New playlist', run: () => newPlaylistDialog()},
        {label: 'Save the queue as a playlist', run: () => newPlaylistDialog([], true)},
        {label: 'Import a playlist link', run: importDialog},
      ], r.left, r.bottom + 4, 'Create');
    }}, svg('plus', 16), 'Create')),
    el('div', {class: 'tabs', role: 'tablist'}, tab('playlists', 'Playlists'), tab('artists', 'Artists'), tab('history', 'History'), tab('sessions', 'Sessions')),
    filterInput,
    el('div', {class: 'scroll'}, ...(items.length ? items : [el('p', {class: 'empty'}, libTab === 'playlists' ? 'No playlists yet. Use Create.' : 'Nothing here yet.')])),
    el('button', {class: `status-link${view.name === 'status' ? ' on' : ''}`, onclick: () => openView({name: 'status'})}, 'Bot status'),
  ];
}

/** Thumbs for the current song. */
function rateButtons(which: Array<'like' | 'dislike'> = ['like', 'dislike']): Node[] {
  const rating = state?.rating;
  return rating ? which.map(name => {
    const value = name === 'like' ? 1 : -1;
    const on = rating.mine === value;
    const label = on ? `Take back your ${name}` : name === 'like' ? `Like${rating.likes ? ` (${rating.likes} so far)` : ''}` : 'Dislike: autoplay will avoid it';
    return iconButton(name, label, () => act({action: 'rate', value: on ? 0 : value}), {on, fill: on});
  }) : [];
}

function renderRight(): Node[] {
  const current = state?.current;
  if (!current) {
    return [el('b', {}, 'Now playing'), el('p', {class: 'muted'}, 'Nothing is playing. Search for a song or open a playlist to start.')];
  }

  const card = el('div', {class: 'lyrics-card scroll', style: 'max-height:280px;cursor:pointer;flex:none', title: 'Open full lyrics', onclick: () => openView({name: 'lyrics'})}, el('b', {style: 'color:#fff'}, 'Lyrics'));
  fillLyrics(card, false);
  return [el('div', {class: 'scroll', style: 'display:flex;flex-direction:column;gap:14px'},
    el('b', {}, state?.voice ? `Playing in ${state.voice.name}` : 'Now playing'),
    img(current.art, 'np-art'),
    el('div', {style: 'display:flex;align-items:flex-start;justify-content:space-between;gap:8px'},
      el('div', {style: 'min-width:0'}, el('div', {class: 'np-title'}, current.title), el('div', {class: 'muted'}, `${current.artist} · queued by ${current.requestedBy.name}`)),
      el('div', {style: 'display:flex;flex:none'}, ...rateButtons(), iconButton('more', 'Song options', event => {
        const r = anchor(event);
        showMenu(songMenu(currentRow()!), r.left - 200, r.bottom + 4, current.title);
      }))),
    card,
    state?.voice ? el('div', {}, el('b', {}, `${state.voice.listeners.length} ${state.voice.listeners.length === 1 ? 'person' : 'people'} listening`), el('div', {class: 'people', style: 'margin-top:8px'}, ...state.voice.listeners.map(p => el('span', {class: 'person'}, img(p.avatar, ''), p.name)))) : null,
    state && state.queueSize > 0 ? el('div', {}, el('b', {}, 'Next in queue'), el('div', {style: 'margin:6px 0'}, ...queueRows().slice(0, 3).map(row => el('div', {class: 'lib-item', style: 'cursor:default'}, tile(row.title, row.art), el('div', {class: 'lib-text'}, el('span', {class: 'lib-name', style: 'font-size:14px'}, row.title), el('span', {class: 'lib-meta'}, row.artist))))),
      el('button', {class: 'pill', onclick: () => openView({name: 'queue'})}, 'Open the queue')) : null)];
}

function renderBar(): Node[] {
  const s = state;
  const current = s?.current;
  const can = Boolean(s?.me.inBotChannel);
  const loopNext = s?.loop === 'off' ? 'queue' : s?.loop === 'queue' ? 'song' : 'off';
  const seek = el('input', {type: 'range', min: 0, max: Math.max(1, Math.floor(current?.length ?? 1)), step: 1, value: 0, id: 'seek', 'aria-label': 'Seek', disabled: !can || !current || current.isLive}) as HTMLInputElement;
  seek.addEventListener('input', () => {
    seeking = true;
    document.querySelector('#elapsed')!.textContent = time(Number(seek.value));
  });
  seek.addEventListener('change', async () => {
    seeking = false;
    await act({action: 'seek', seconds: Number(seek.value)}, {quiet: true});
  });
  const volume = el('input', {type: 'range', min: 0, max: 100, step: 1, value: s?.volume ?? 100, 'aria-label': 'Volume', title: 'Volume', disabled: !can}) as HTMLInputElement;
  volume.addEventListener('change', async () => act({action: 'volume', level: Number(volume.value)}, {quiet: true}));
  const notInVoice = !can ? 'Join the bot\'s voice channel to control the music' : undefined;

  return [
    el('div', {class: 'bar-song', onclick: () => {
      if (isPhone() && current) {
        fullPlayer = true;
        renderAll();
      }
    }},
    current ? img(current.art, '') : null,
    current ? el('div', {class: 'lib-text'}, el('span', {class: 'lib-name', style: 'font-size:14px'}, current.title), el('span', {class: 'lib-meta'}, current.artist)) : el('span', {class: 'muted'}, s?.me.inVoice ? 'Nothing playing' : 'Join a voice channel to start'),
    ...(current ? rateButtons(['like']) : []),
    current ? el('button', {class: 'pill outline vote', disabled: !can, title: notInVoice, 'aria-pressed': s?.vote?.mine ? 'true' : 'false', onclick: async (e: Event) => {
      e.stopPropagation();
      await act({action: 'voteskip'});
    }}, `Vote skip${s?.vote && s.vote.votes > 0 ? ` ${s.vote.votes}/${s.vote.needed}` : ''}`) : null),
    el('div', {class: 'bar-mid', title: notInVoice},
      el('div', {class: 'bar-buttons'},
        iconButton('shuffle', 'Shuffle the queue', () => act({action: 'shuffle'}), {disabled: !can || (s?.queueSize ?? 0) < 2}),
        iconButton('prev', 'Previous song', () => act({action: 'previous'}, {quiet: true}), {disabled: !can || !s?.canGoBack, fill: true}),
        el('button', {class: 'bar-play', 'aria-label': current?.paused ? 'Play' : 'Pause', disabled: !can || !current, onclick: async (e: Event) => {
          e.stopPropagation();
          await act({action: current?.paused ? 'resume' : 'pause'}, {quiet: true});
        }}, svg(current?.paused || !current ? 'play' : 'pause', 18, true)),
        iconButton('next', 'Skip (counts as your vote)', () => act({action: 'voteskip'}), {disabled: !can || !current, fill: true}),
        iconButton('loop', s?.loop === 'song' ? 'Looping this song' : s?.loop === 'queue' ? 'Looping the queue' : 'Loop is off', () => act({action: 'loop', mode: loopNext}), {disabled: !can, on: s?.loop !== 'off'})),
      el('div', {class: 'seek'}, el('span', {id: 'elapsed'}, '0:00'), seek, el('span', {}, current ? (current.isLive ? 'LIVE' : time(current.length)) : '0:00'))),
    el('div', {class: 'bar-right'},
      iconButton('sliders', s?.effectsLabel ? `Sound: ${s.effectsLabel}` : 'Sound and modes', soundDialog, {on: Boolean(s?.effectsLabel) || Boolean(s?.autoplay) || Boolean(s?.stay)}),
      iconButton('lyrics', 'Lyrics', () => openView(view.name === 'lyrics' ? {name: 'home'} : {name: 'lyrics'}), {on: view.name === 'lyrics', disabled: !current}),
      iconButton('queue', 'Queue', () => openView(view.name === 'queue' ? {name: 'home'} : {name: 'queue'}), {on: view.name === 'queue'}),
      el('span', {class: 'icon', 'aria-hidden': 'true'}, svg('volume')), volume),
  ];
}

function renderTabbar(): Node[] {
  const tab = (icon: string, label: string, on: boolean, run: () => unknown) => el('button', {class: on ? 'on' : '', role: 'tab', 'aria-selected': on ? 'true' : 'false', onclick: run}, svg(icon, 22), label);
  return [
    tab('home', 'Home', !mobileLibrary && view.name === 'home', () => openView({name: 'home'})),
    tab('search', 'Search', !mobileLibrary && view.name === 'search', () => openView({name: 'search'})),
    tab('library', 'Library', mobileLibrary, () => {
      mobileLibrary = true;
      renderAll();
    }),
    tab('queue', 'Queue', !mobileLibrary && view.name === 'queue', () => openView({name: 'queue'})),
  ];
}

function renderFullPlayer(): Node[] {
  const current = state?.current;
  if (!current) {
    return [];
  }

  const can = Boolean(state?.me.inBotChannel);
  const card = el('div', {class: 'lyrics-card', style: 'background:rgba(0,0,0,.25);max-height:55vh;overflow-y:auto;flex:none'}, el('b', {}, 'Lyrics'));
  fillLyrics(card, false);
  const seekFull = el('input', {type: 'range', min: 0, max: Math.max(1, Math.floor(current.length)), value: 0, id: 'seek-full', 'aria-label': 'Seek', disabled: !can || current.isLive}) as HTMLInputElement;
  seekFull.addEventListener('change', async () => act({action: 'seek', seconds: Number(seekFull.value)}, {quiet: true}));
  return [
    el('div', {style: 'display:flex;align-items:center;justify-content:space-between'},
      iconButton('down', 'Close', () => {
        fullPlayer = false;
        renderAll();
      }),
      el('b', {style: 'font-size:13px'}, state?.voice ? `Playing in ${state.voice.name}` : 'Now playing'),
      iconButton('more', 'Song options', () => showSheet(songMenu(currentRow()!), current.title))),
    img(current.art, 'np-art'),
    el('div', {style: 'display:flex;align-items:flex-start;justify-content:space-between;gap:8px'},
      el('div', {style: 'min-width:0'}, el('div', {class: 'np-title'}, current.title), el('div', {style: 'color:#dfe1e5'}, `${current.artist} · queued by ${current.requestedBy.name}`)),
      el('div', {style: 'display:flex;flex:none'}, ...rateButtons())),
    el('div', {class: 'seek', style: 'color:#dfe1e5'}, el('span', {id: 'elapsed-full'}, '0:00'), seekFull, el('span', {}, current.isLive ? 'LIVE' : time(current.length))),
    el('div', {style: 'display:flex;align-items:center;justify-content:space-around'},
      iconButton('prev', 'Previous song', () => act({action: 'previous'}, {quiet: true}), {fill: true, disabled: !can || !state?.canGoBack}),
      el('button', {class: 'bar-play', style: 'width:64px;height:64px', 'aria-label': current.paused ? 'Play' : 'Pause', disabled: !can, onclick: async () => act({action: current.paused ? 'resume' : 'pause'}, {quiet: true})}, svg(current.paused ? 'play' : 'pause', 24, true)),
      iconButton('next', 'Skip (counts as your vote)', () => act({action: 'voteskip'}), {fill: true, disabled: !can})),
    el('button', {class: 'pill outline', style: 'align-self:center', disabled: !can, onclick: async () => act({action: 'voteskip'})}, `Vote skip${state?.vote && state.vote.votes > 0 ? ` ${state.vote.votes}/${state.vote.needed}` : ''}`),
    el('button', {class: 'pill outline', style: 'align-self:center', onclick: soundDialog}, svg('sliders', 16), state?.effectsLabel ? state.effectsLabel : 'Sound and modes'),
    card,
  ];
}

let fullSignature = '';
function renderAll() {
  if (!state) {
    return;
  }

  if (!regions.app.isConnected) {
    regions.app.replaceChildren(regions.side, regions.main, regions.right, regions.bar, regions.tabbar);
    document.querySelector('#app')!.replaceChildren(regions.app);
  }

  applyAccent(state.current?.art ?? null);
  regions.app.classList.toggle('show-library', mobileLibrary);
  const s = state;
  const dynamic = JSON.stringify({cur: s.current ? {...s.current, position: 0} : null, vote: s.vote, voice: s.voice, me: s.me, q: s.queue.map(q => q.url + q.position), else: s.elsewhere, qs: s.queueSize, loop: s.loop, vol: s.volume, fx: s.effectsLabel, eq: s.effects, auto: s.autoplay, stay: s.stay, rate: s.rating, hold: s.onHold, back: s.canGoBack, key: s.currentKey, lyr: lyrics?.key ?? null, pls: playlists.length});
  replaceIfChanged('side', regions.side, JSON.stringify([libTab, libFilter, playlists, artists.map(a => a.name + a.plays), sessions.map(x => x.id), recent.map(r => r.key), view]), renderSide);
  // Pages that show live data rebuild when it changes; the rest only when their own data does.
  const live = ['home', 'queue', 'lyrics', 'party'].includes(view.name) ? dynamic : JSON.stringify([s.currentKey, s.me.inBotChannel]);
  if (!dragging) { // Rebuilding the page would drop the song being dragged.
    replaceIfChanged('main', regions.mainScroll, JSON.stringify([blendPicked, blend, blendLoading, view.name === 'quiz' ? {...quiz, secondsLeft: 0, inVoice: s.me.inVoice} : null, view, detail, searchHits, searchSpotify, searching, searchQuery, topExpanded, discTab, radio.stations.map(x => x.query), radio.genres.length, radioQuery, radioGenre, radioLoading, mixJob, playlists, recent.map(r => r.key), topSongs.map(r => r.key), live, lyrics?.key ?? null]), renderMain);
  }

  replaceIfChanged('right', regions.right, dynamic, renderRight);
  replaceIfChanged('bar', regions.bar, JSON.stringify([dynamic, view.name]), renderBar);
  replaceIfChanged('tabbar', regions.tabbar, JSON.stringify([view.name, mobileLibrary]), renderTabbar);
  if (fullPlayer && state.current) {
    if (fullSignature !== dynamic || !regions.full.isConnected) {
      fullSignature = dynamic;
      const top = regions.full.scrollTop;
      regions.full.replaceChildren(...renderFullPlayer());
      document.body.append(regions.full);
      regions.full.scrollTop = top;
    }
  } else {
    regions.full.remove();
    fullSignature = '';
  }

  lastLyricIndex = -2;
  tick();
}

// ---------- album-art accent color ----------

function applyAccent(art: string | null) {
  if (!art || art === lastArt) {
    return;
  }

  lastArt = art;
  const image = new Image();
  image.onload = () => {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 16;
      canvas.height = 16;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0, 16, 16);
      const pixels = context.getImageData(0, 0, 16, 16).data;
      let best = {score: -1, r: 224, g: 162, b: 58};
      for (let i = 0; i < pixels.length; i += 4) {
        const [r, gr, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
        const max = Math.max(r, gr, b);
        const score = (max - Math.min(r, gr, b)) * (max > 60 ? 1 : 0.2);
        if (score > best.score) {
          best = {score, r, g: gr, b};
        }
      }

      const lift = (value: number) => Math.round(value + ((255 - value) * 0.25));
      document.documentElement.style.setProperty('--accent', best.score < 40 ? '#e0a23a' : `rgb(${lift(best.r)}, ${lift(best.g)}, ${lift(best.b)})`);
    } catch {
      // Keep the current color.
    }
  };

  image.src = art;
}

// ---------- clock: progress and synced lyrics ----------

function tick() {
  const current = state?.current;
  const position = current ? (current.paused ? current.position : current.position + (((Date.now() - stateAt) / 1000) * current.rate)) : 0;
  const shown = current ? Math.min(position, current.length || position) : 0;
  for (const id of ['elapsed', 'elapsed-full']) {
    const label = document.getElementById(id);
    if (label && !(seeking && id === 'elapsed')) {
      label.textContent = time(shown);
    }
  }

  for (const id of ['seek', 'seek-full']) {
    const range = document.getElementById(id) as HTMLInputElement | null;
    if (range && !(seeking && id === 'seek') && document.activeElement !== range) {
      range.value = String(Math.floor(shown));
    }
  }

  const quizTime = document.getElementById('quiz-time');
  if (quizTime) {
    const seconds = Math.max(0, Math.ceil((quizEnds - Date.now()) / 1000));
    quizTime.textContent = quiz?.phase === 'reveal' ? (quiz.round === quiz.rounds ? 'last one' : seconds ? `next in ${seconds}` : 'next one is loading') : plural(seconds, 'second');
  }

  if (!lyrics?.synced || lyrics.key !== state?.currentKey) {
    return;
  }

  let index = -1;
  for (let i = 0; i < lyrics.synced.length && lyrics.synced[i].time <= position + 0.3; i++) {
    index = i;
  }

  if (index === lastLyricIndex) {
    return;
  }

  lastLyricIndex = index;
  document.querySelectorAll<HTMLElement>('.lyric[data-i]').forEach(line => {
    const i = Number(line.dataset.i);
    line.classList.toggle('now', i === index);
    line.classList.toggle('past', i < index);
  });
  // Keep the current line in view unless someone has just scrolled the lyrics themselves.
  if (Date.now() - lyricsUserScrolledAt < 5000) {
    return;
  }

  document.querySelectorAll<HTMLElement>(`.lyric.now[data-i="${index}"]`).forEach(line => {
    const box = line.closest<HTMLElement>('.lyrics-card') ?? line.closest<HTMLElement>('.scroll') ?? line.closest<HTMLElement>('.fullplayer');
    if (!box) {
      return;
    }

    const lineTop = line.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    box.scrollTo({top: Math.max(0, lineTop - (box.clientHeight / 3)), behavior: 'smooth'});
  });
}

window.setInterval(tick, 250);

// ---------- data loading ----------

async function loadPlaylists() {
  playlists = await api<PlaylistInfo[]>(g('/api/playlists')).catch(() => playlists);
}

async function loadLibrary() {
  const [nextRecent, nextTop] = await Promise.all([
    api<HistorySong[]>(g('/api/history?limit=50')).catch(() => recent),
    api<HistorySong[]>(g('/api/history?sort=top&limit=12')).catch(() => topSongs),
    loadPlaylists(),
  ]);
  recent = nextRecent;
  topSongs = nextTop;
  if (libTab === 'artists') {
    artists = await api<Artist[]>(g('/api/artists')).catch(() => artists);
  }

  if (libTab === 'sessions') {
    sessions = await api<Session[]>(g('/api/sessions')).catch(() => sessions);
  }

  renderAll();
}

let lyricsLoading: string | null = null;
async function loadLyrics() {
  const key = state?.currentKey ?? null;
  if (!key || lyrics?.key === key || lyricsLoading === key) {
    return;
  }

  lyricsLoading = key;
  lyrics = null;
  let found: Lyrics;
  try {
    found = await api<Lyrics>(g('/api/lyrics'));
  } catch {
    found = {key, found: false, synced: null, plain: null, instrumental: false};
  }

  if (lyricsLoading === key) {
    lyricsLoading = null;
  }

  if (found.key === state?.currentKey) {
    lyrics = found;
    renderAll();
  } else {
    // The song changed while we were looking; look up the new one.
    void loadLyrics();
  }
}

let seenKey: string | null | undefined;
/** Call after every state update: loads lyrics and refreshes the library when the song changes, whatever changed it. */
function onStateUpdated() {
  if (state && state.currentKey !== seenKey) {
    const first = seenKey === undefined;
    seenKey = state.currentKey;
    void loadLyrics();
    if (!first) {
      void loadLibrary();
    }
  }
}

async function poll() {
  try {
    const next = await api<State>(g('/api/state'));
    if (next.importStatus && next.importStatus.id !== lastImportId) {
      if (!next.importStatus.running) {
        if (lastImportId !== 0) {
          toast(next.importStatus.message);
          void loadPlaylists().then(renderAll);
        }

        lastImportId = next.importStatus.id;
      }
    }

    if (next.quizOn && state && !state.quizOn && view.name !== 'quiz') {
      toast('A music quiz is starting. Open Quiz to play');
    }

    state = next;
    stateAt = Date.now();
    renderAll();
    onStateUpdated();
  } catch (error: unknown) {
    if ((error as {status?: number}).status === 401) {
      showLogin();
      return;
    }
  }

  window.setTimeout(() => {
    void poll();
  }, document.hidden ? 8000 : 2000);
}

// ---------- login ----------

const showMessage = (title: string, text: string, ...extra: Child[]) => {
  document.querySelector('#app')!.replaceChildren(el('div', {class: 'center'}, el('h1', {}, title), el('p', {class: 'muted'}, text), ...extra));
};

function showLogin() {
  showMessage('🎶 Strickly Music', 'Control the music, browse playlists and replay anything you\'ve played.', el('a', {href: '/login'}, el('span', {class: 'pill on', style: 'height:44px;padding:0 22px'}, 'Log in with Discord')));
}

const start = async () => {
  const config = await api<{clientId: string}>('/api/config');
  if (inActivity) {
    const sdk = new DiscordSDK(config.clientId);
    await sdk.ready();
    const {code} = await sdk.commands.authorize({client_id: config.clientId, response_type: 'code', state: '', prompt: 'none', scope: ['identify']});
    const token = await api<{access_token: string; session: string}>('/api/token', {code});
    sessionToken = token.session;
    await sdk.commands.authenticate({access_token: token.access_token});
    if (!sdk.guildId) {
      showMessage('Open this in a server', 'Strickly Music works in a server voice channel, not in DMs.');
      return;
    }

    guildId = sdk.guildId;
  } else {
    let me: {guilds: Array<{id: string; name: string}>};
    try {
      me = await api('/api/me');
    } catch {
      showLogin();
      return;
    }

    if (me.guilds.length === 0) {
      showMessage('No shared servers', 'You\'re not in any server that has Strickly Music.');
      return;
    }

    let saved: string | null = null;
    try {
      saved = window.localStorage.getItem('guild');
    } catch {
      // Storage can be blocked; the first server is fine.
    }

    guildId = me.guilds.find(guild => guild.id === saved)?.id ?? me.guilds[0].id;
    otherGuilds = me.guilds;
  }

  await poll();
  await loadLibrary();
  window.setInterval(() => {
    void loadLibrary();
  }, 60_000);
};

start().catch((error: unknown) => {
  showMessage('Couldn\'t load Strickly Music', (error as Error).message);
});
