import {DiscordSDK} from '@discord/embedded-app-sdk';

type Person = {id: string; name: string; avatar?: string | null};
interface State {
  guild: {id: string; name: string};
  me: {id: string; inVoice: boolean; inBotChannel: boolean};
  voice: {name: string; listeners: Person[]} | null;
  current: null | {
    title: string; artist: string; link: string | null; art: string | null; length: number; position: number;
    paused: boolean; isLive: boolean; requestedBy: Person;
  };
  vote: null | {votes: number; needed: number; mine: boolean};
  queue: Array<{position: number; url: string; offset: number; title: string; artist: string; length: number; art: string | null; requestedBy: Person}>;
  queueSize: number;
  importStatus: null | {id: number; running: boolean; message: string};
}
interface Song {query: string; title: string; artist: string; art: string | null; duration?: string; plays?: number; by?: string; length?: number}
interface PlaylistInfo {id: string; name: string; songCount: number; by: string; canEdit: boolean}
interface PlaylistDetail {id: string; name: string; canEdit: boolean; songs: Array<{id: string; title: string; artist: string; length: number; art: string | null; query: string}>}

const app = document.querySelector<HTMLElement>('#app')!;
const toastBox = document.querySelector<HTMLElement>('#toast')!;
const inActivity = new URLSearchParams(location.search).has('frame_id');
let sessionToken = '';
let guildId = '';
let state: State | null = null;
let stateAt = 0;
let playNext = false;
let searchResults: Song[] = [];
let history: Song[] = [];
let searching = false;
let lastArt = '';
let playlists: PlaylistInfo[] = [];
let openPlaylist: PlaylistDetail | null = null;
let saveTarget = '';
let confirmDeleteId = '';
let lastImportId = 0;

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

const time = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
};

let toastTimer = 0;
const toast = (message: string) => {
  toastBox.textContent = message;
  toastBox.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastBox.classList.remove('show'), 3500);
};

const api = async <T>(path: string, body?: unknown): Promise<T> => {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
      ...(sessionToken ? {'X-Session': sessionToken} : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await response.json().catch(() => ({})) as T & {error?: string};
  if (!response.ok) {
    throw Object.assign(new Error(data.error ?? `request failed (${response.status})`), {status: response.status});
  }

  return data;
};

const svg = (path: string) => {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  icon.setAttribute('width', '18');
  icon.setAttribute('height', '18');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '2');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  icon.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', path);
  icon.append(p);
  return icon;
};

const ICONS = {
  play: 'M6 4l14 8-14 8z',
  pause: 'M8 5v14M16 5v14',
  skip: 'M5 4l10 8-10 8zM19 5v14',
  shuffle: 'M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5',
  trash: 'M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14',
  save: 'M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  plus: 'M12 5v14M5 12h14',
};

// ---------- album-art accent color ----------

const applyAccent = (art: string | null) => {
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
      let best = {score: -1, r: 59, g: 209, b: 111};
      for (let i = 0; i < pixels.length; i += 4) {
        const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const score = (max - min) * (max > 60 ? 1 : 0.2); // vivid, not too dark
        if (score > best.score) {
          best = {score, r, g, b};
        }
      }

      // Lift dark picks so text on the accent stays readable.
      const lift = (value: number) => Math.round(value + ((255 - value) * 0.25));
      document.documentElement.style.setProperty('--accent', best.score < 40 ? '#3bd16f' : `rgb(${lift(best.r)}, ${lift(best.g)}, ${lift(best.b)})`);
    } catch {
      // Keep the default color.
    }
  };

  image.src = art;
};

// ---------- actions ----------

const act = async (body: Record<string, unknown>) => {
  try {
    const result = await api<{message: string; state: State}>(`/api/action?guild=${guildId}`, body);
    state = result.state;
    stateAt = Date.now();
    toast(result.message);
    if (String(body.action).startsWith('pl')) {
      await loadPlaylists();
    }

    render();
  } catch (error: unknown) {
    toast(`🚫 ${(error as Error).message}`);
  }
};

const search = async (query: string) => {
  if (/^https?:\/\//.test(query)) {
    await act({action: 'add', query, playNext});
    return;
  }

  searching = true;
  render();
  try {
    searchResults = await api<Song[]>(`/api/search?guild=${guildId}&q=${encodeURIComponent(query)}`);
    if (searchResults.length === 0) {
      toast('No results. Try different words, or paste a link.');
    }
  } catch (error: unknown) {
    toast(`🚫 ${(error as Error).message}`);
  } finally {
    searching = false;
    render();
  }
};

// ---------- rendering ----------

const saveButton = (song: Song) => el('button', {
  class: 'icon ghost',
  disabled: !saveTarget,
  'aria-label': `Save ${song.title} to a playlist`,
  title: saveTarget ? `Save to ${playlists.find(p => p.id === saveTarget)?.name ?? 'playlist'}` : 'Pick a playlist under Playlists first',
  onclick: async () => act({action: 'plSave', id: saveTarget, query: song.query, title: song.title, artist: song.artist, length: song.length ?? 0}),
}, svg(ICONS.save));

const songRow = (song: Song, extra: Child) => el('div', {class: 'row'},
  el('img', {src: song.art ?? '', alt: '', loading: 'lazy'}),
  el('div', {class: 't'}, el('b', {}, song.title), el('span', {}, [song.artist, song.duration, song.plays && song.plays > 1 ? `${song.plays} plays` : '', song.by ? `last by ${song.by}` : ''].filter(Boolean).join(' · '))),
  extra,
);

const queueButton = (song: Song) => el('button', {
  class: 'icon',
  'aria-label': `${playNext ? 'Play next' : 'Add to queue'}: ${song.title}`,
  title: playNext ? 'Play next' : 'Add to queue',
  onclick: async () => act({action: 'add', query: song.query, playNext}),
}, svg(ICONS.plus));

const nowPlaying = (s: State) => {
  const current = s.current;
  if (!current) {
    return el('section', {class: 'card'},
      el('h2', {}, 'Nothing playing'),
      el('p', {class: 'sub'}, s.me.inVoice ? 'Add a song below to start the music.' : 'Join a voice channel, then add a song below to start the music.'));
  }

  const elapsed = current.paused ? current.position : current.position + ((Date.now() - stateAt) / 1000);
  const percent = current.length > 0 ? Math.min(100, (elapsed / current.length) * 100) : 0;
  const canControl = s.me.inBotChannel;
  const vote = s.vote;

  return el('section', {class: 'card now', 'aria-label': 'Now playing'},
    el('img', {class: 'art', src: current.art ?? '', alt: ''}),
    el('div', {class: 'info'},
      el('div', {},
        current.link
          ? el('a', {class: 'title', href: current.link, target: '_blank', rel: 'noopener', style: 'color:inherit;text-decoration:none'}, current.title)
          : el('div', {class: 'title'}, current.title),
        el('div', {class: 'sub'}, `${current.artist} · requested by ${current.requestedBy.name}`)),
      current.isLive ? el('div', {class: 'sub'}, '🔴 Live') : el('div', {class: 'bar'},
        el('span', {id: 'elapsed'}, time(elapsed)),
        el('div', {class: 'track', role: 'progressbar', 'aria-label': 'Song progress', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(percent)},
          el('div', {class: 'fill', id: 'fill', style: `width:${percent}%`})),
        el('span', {}, time(current.length))),
      el('div', {class: 'controls'},
        el('button', {
          class: 'icon primary', disabled: !canControl, 'aria-label': current.paused ? 'Resume' : 'Pause',
          onclick: async () => act({action: current.paused ? 'resume' : 'pause'}),
        }, svg(current.paused ? ICONS.play : ICONS.pause)),
        el('button', {
          disabled: !canControl, 'aria-pressed': vote?.mine ? 'true' : 'false',
          onclick: async () => act({action: 'voteskip'}),
        }, svg(ICONS.skip), ` Vote skip${vote && vote.votes > 0 ? ` ${vote.votes}/${vote.needed}` : ''}`),
        el('button', {disabled: !canControl || s.queueSize < 2, onclick: async () => act({action: 'shuffle'})}, svg(ICONS.shuffle), ' Shuffle'),
        playlists.length > 0 ? (() => {
          const picker = el('select', {'aria-label': 'Save this song to a playlist'},
            el('option', {value: ''}, '➕ Save song to…'),
            ...playlists.map(p => el('option', {value: p.id}, p.name))) as HTMLSelectElement;
          picker.addEventListener('change', async () => {
            if (picker.value) {
              await act({action: 'plSave', id: picker.value});
            }
          });
          return picker;
        })() : null),
      s.voice ? el('div', {class: 'listeners'},
        el('div', {class: 'faces'}, ...s.voice.listeners.slice(0, 8).map(person => el('img', {src: person.avatar ?? '', alt: person.name, title: person.name}))),
        el('span', {}, `${s.voice.listeners.map(person => person.name).join(', ') || 'Nobody'} in ${s.voice.name}`)) : null,
      canControl ? null : el('div', {class: 'sub'}, 'Join the bot\'s voice channel to pause, skip or shuffle.'),
    ));
};

const addBox = () => {
  const input = el('input', {type: 'text', placeholder: 'Search a song, or paste a YouTube / Spotify / SoundCloud link', 'aria-label': 'Song name or link', maxlength: 400}) as HTMLInputElement;
  const submit = async (event: Event) => {
    event.preventDefault();
    const query = input.value.trim();
    if (query) {
      await search(query);
    }
  };

  const toggle = el('input', {type: 'checkbox', id: 'playnext', ...(playNext ? {checked: true} : {})}) as HTMLInputElement;
  toggle.addEventListener('change', () => {
    playNext = toggle.checked;
    render();
  });

  return el('section', {class: 'card'},
    el('h2', {}, 'Add a song', searchResults.length > 0 ? el('button', {class: 'ghost', onclick: () => {
      searchResults = [];
      render();
    }}, 'Clear results') : null),
    el('form', {class: 'add', onsubmit: submit},
      input,
      el('button', {class: 'primary', type: 'submit', disabled: searching}, searching ? 'Searching…' : 'Search'),
      el('label', {class: 'toggle', for: 'playnext'}, toggle, 'Play next')),
    searchResults.length > 0 ? el('div', {class: 'list', style: 'margin-top:12px'}, ...searchResults.map(song => songRow(song, el('span', {class: 'controls'}, saveButton(song), queueButton(song))))) : null);
};

const queueCard = (s: State) => el('section', {class: 'card'},
  el('h2', {}, 'Up next', el('small', {}, `${s.queueSize} song${s.queueSize === 1 ? '' : 's'}`)),
  s.queue.length === 0 ? el('p', {class: 'empty'}, 'The queue is empty.') : el('div', {class: 'list'}, ...s.queue.map(song => el('div', {class: 'row'},
    el('span', {class: 'n'}, String(song.position)),
    el('img', {src: song.art ?? '', alt: '', loading: 'lazy'}),
    el('div', {class: 't'}, el('b', {}, song.title), el('span', {}, `${song.artist} · ${time(song.length)} · ${song.requestedBy.name}`)),
    el('button', {
      class: 'icon ghost danger', disabled: !s.me.inBotChannel, 'aria-label': `Remove ${song.title}`, title: 'Remove',
      onclick: async () => act({action: 'remove', position: song.position, url: song.url, offset: song.offset}),
    }, svg(ICONS.trash))))));

const playlistCard = () => {
  const name = el('input', {type: 'text', placeholder: 'New playlist name', 'aria-label': 'New playlist name', maxlength: 50}) as HTMLInputElement;
  const fromQueue = el('input', {type: 'checkbox', id: 'fromqueue'}) as HTMLInputElement;
  const create = async (event: Event) => {
    event.preventDefault();
    if (name.value.trim()) {
      await act({action: 'plCreate', name: name.value.trim(), fromQueue: fromQueue.checked});
    }
  };

  const target = el('select', {'aria-label': 'Where the save buttons put songs'},
    el('option', {value: ''}, 'pick a playlist'),
    ...playlists.map(p => el('option', {value: p.id, ...(p.id === saveTarget ? {selected: true} : {})}, p.name))) as HTMLSelectElement;
  target.addEventListener('change', () => {
    saveTarget = target.value;
    lastSignature = '';
    render();
  });

  const rows = playlists.map(p => {
    const open = openPlaylist?.id === p.id ? openPlaylist : null;
    return el('div', {},
      el('div', {class: 'row'},
        el('div', {class: 't', style: 'cursor:pointer', role: 'button', tabindex: 0, 'aria-expanded': open ? 'true' : 'false', onclick: async () => togglePlaylist(p.id)},
          el('b', {}, `${open ? '▾' : '▸'} ${p.name}`), el('span', {}, `${p.songCount} song${p.songCount === 1 ? '' : 's'} · by ${p.by}`)),
        el('span', {class: 'controls'},
          el('button', {class: 'icon', 'aria-label': `Play ${p.name}`, title: 'Play', disabled: p.songCount === 0, onclick: async () => act({action: 'plPlay', id: p.id, playNext})}, svg(ICONS.play)),
          el('button', {class: 'icon', 'aria-label': `Shuffle ${p.name}`, title: 'Shuffle', disabled: p.songCount === 0, onclick: async () => act({action: 'plPlay', id: p.id, shuffle: true, playNext})}, svg(ICONS.shuffle)))),
      open ? el('div', {class: 'list', style: 'margin:6px 0 10px 18px'},
        ...(open.songs.length === 0 ? [el('p', {class: 'empty'}, 'Empty. Use the save buttons to add songs.')] : open.songs.map(song => songRow({...song, artist: song.artist}, open.canEdit ? el('button', {
          class: 'icon ghost danger', 'aria-label': `Remove ${song.title} from ${open.name}`, title: 'Remove from playlist',
          onclick: async () => {
            await act({action: 'plRemove', id: open.id, songId: song.id});
            await togglePlaylist(open.id, true);
          },
        }, svg(ICONS.trash)) : null))),
        open.canEdit ? el('button', {
          class: 'danger', style: 'align-self:flex-start',
          onclick: async () => {
            if (confirmDeleteId !== open.id) {
              confirmDeleteId = open.id;
              toast('Tap Delete again to delete this playlist for everyone.');
              lastSignature = '';
              render();
              return;
            }

            confirmDeleteId = '';
            openPlaylist = null;
            await act({action: 'plDelete', id: open.id});
          },
        }, confirmDeleteId === open.id ? 'Confirm delete' : 'Delete playlist') : null) : null);
  });

  const link = el('input', {type: 'text', placeholder: 'Import: paste a Spotify / YouTube playlist link', 'aria-label': 'Playlist link to import', maxlength: 400}) as HTMLInputElement;
  const importing = state?.importStatus?.running ?? false;
  const startImport = async (event: Event) => {
    event.preventDefault();
    if (link.value.trim()) {
      const result = await api<{message: string; state: State}>(`/api/action?guild=${guildId}`, {action: 'plImport', link: link.value.trim()}).catch((error: Error) => {
        toast(`🚫 ${error.message}`);
        return null;
      });
      if (result) {
        state = result.state;
        lastImportId = result.state.importStatus?.id ?? lastImportId;
        toast(result.message);
        lastSignature = '';
        render();
      }
    }
  };

  return el('section', {class: 'card'},
    el('h2', {}, 'Playlists', el('small', {}, playNext ? 'plays next' : 'adds to the end')),
    el('form', {class: 'add', onsubmit: startImport, style: 'margin-bottom:10px'},
      link, el('button', {type: 'submit', disabled: importing}, importing ? 'Importing…' : '📥 Import')),
    el('form', {class: 'add', onsubmit: create, style: 'margin-bottom:10px'},
      name, el('label', {class: 'toggle', for: 'fromqueue'}, fromQueue, 'start with the queue'), el('button', {type: 'submit'}, 'Create')),
    playlists.length > 0 ? el('div', {class: 'add', style: 'margin-bottom:10px;align-items:center'}, el('span', {class: 'sub'}, '♫ buttons on songs save to:'), target) : null,
    playlists.length === 0 ? el('p', {class: 'empty'}, 'No playlists yet. Make one above.') : el('div', {class: 'list'}, ...rows));
};

async function togglePlaylist(id: string, keepOpen = false) {
  if (openPlaylist?.id === id && !keepOpen) {
    openPlaylist = null;
  } else {
    try {
      openPlaylist = await api<PlaylistDetail>(`/api/playlist?guild=${guildId}&id=${encodeURIComponent(id)}`);
    } catch (error: unknown) {
      toast(`🚫 ${(error as Error).message}`);
      openPlaylist = null;
    }
  }

  lastSignature = '';
  render();
}

async function loadPlaylists() {
  try {
    playlists = await api<PlaylistInfo[]>(`/api/playlists?guild=${guildId}`);
    if (saveTarget && !playlists.some(p => p.id === saveTarget)) {
      saveTarget = '';
    }

    if (openPlaylist) {
      await togglePlaylist(openPlaylist.id, true);
    }
  } catch {
    // Not critical.
  }
}

const historyCard = () => el('section', {class: 'card'},
  el('h2', {}, 'Recently played', el('small', {}, 'tap + to play it again')),
  history.length === 0 ? el('p', {class: 'empty'}, 'Songs show up here after they play.') : el('div', {class: 'list'}, ...history.map(song => songRow(song, el('span', {class: 'controls'}, saveButton(song), queueButton(song))))));

const render = () => {
  if (!state) {
    return;
  }

  // Keep focus and typed text in the search box across re-renders.
  const active = document.activeElement as HTMLInputElement | null;
  const typing = active?.tagName === 'INPUT' && active.type === 'text' ? {label: active.getAttribute('aria-label') ?? '', value: active.value, start: active.selectionStart} : null;

  applyAccent(state.current?.art ?? null);
  app.replaceChildren(el('div', {class: 'wrap'},
    el('header', {}, el('h1', {}, `🎶 ${state.guild.name}`), el('div', {class: 'me'}, inActivity ? 'Strickly Music' : el('button', {class: 'ghost', onclick: logout}, 'Log out'))),
    nowPlaying(state),
    addBox(),
    el('div', {class: 'grid'}, queueCard(state), historyCard()),
    playlistCard()));

  if (typing) {
    const input = [...app.querySelectorAll<HTMLInputElement>('input[type=text]')].find(item => item.getAttribute('aria-label') === typing.label);
    if (input) {
      input.value = typing.value;
      input.focus();
      input.setSelectionRange(typing.start ?? typing.value.length, typing.start ?? typing.value.length);
    }
  }
};

// Smooth progress between polls without rebuilding the page.
window.setInterval(() => {
  const current = state?.current;
  if (!current || current.paused || current.isLive) {
    return;
  }

  const elapsed = current.position + ((Date.now() - stateAt) / 1000);
  const label = document.querySelector('#elapsed');
  const fill = document.querySelector<HTMLElement>('#fill');
  if (label) {
    label.textContent = time(Math.min(elapsed, current.length));
  }

  if (fill && current.length > 0) {
    fill.style.width = `${Math.min(100, (elapsed / current.length) * 100)}%`;
  }
}, 500);

// ---------- live updates ----------

let lastSignature = '';
const poll = async () => {
  try {
    const next = await api<State>(`/api/state?guild=${guildId}`);
    if (next.importStatus && next.importStatus.id !== lastImportId) {
      if (lastImportId !== 0 && !next.importStatus.running) {
        toast(next.importStatus.message);
        void loadPlaylists().then(() => {
          lastSignature = '';
          render();
        });
      }

      lastImportId = next.importStatus.id;
    }

    state = next;
    stateAt = Date.now();
    // Rebuild only when something visible changed (keeps typing and scrolling smooth).
    const signature = JSON.stringify({...next, current: next.current ? {...next.current, position: Math.round(next.current.position / 15)} : null});
    if (signature !== lastSignature) {
      lastSignature = signature;
      render();
    }
  } catch (error: unknown) {
    if ((error as {status?: number}).status === 401) {
      showLogin();
      return;
    }
  }

  window.setTimeout(() => {
    void poll();
  }, document.hidden ? 8000 : 2000);
};

const loadHistory = async () => {
  try {
    history = await api<Song[]>(`/api/history?guild=${guildId}`);
    lastSignature = '';
    render();
  } catch {
    // Not critical.
  }

  window.setTimeout(() => {
    void loadHistory();
  }, 60_000);
};

// ---------- login ----------

const showLogin = () => {
  app.replaceChildren(el('div', {class: 'center'},
    el('h1', {}, '🎶 Strickly Music'),
    el('p', {class: 'sub'}, 'Control the music, see the queue and replay anything you\'ve played.'),
    el('a', {href: '/login'}, el('button', {class: 'primary'}, 'Log in with Discord'))));
};

async function logout() {
  await api('/api/logout', {}).catch(() => undefined);
  showLogin();
}

const showMessage = (title: string, text: string) => {
  app.replaceChildren(el('div', {class: 'center'}, el('h1', {}, title), el('p', {class: 'sub'}, text)));
};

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

    const saved = localStorageGet('guild');
    guildId = me.guilds.find(guild => guild.id === saved)?.id ?? me.guilds[0].id;
  }

  await loadPlaylists();
  await poll();
  void loadHistory();
  window.setInterval(() => {
    void loadPlaylists().then(() => {
      lastSignature = '';
      render();
    });
  }, 60_000);
};

function localStorageGet(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

start().catch((error: unknown) => {
  showMessage('Couldn\'t load Strickly Music', (error as Error).message);
});
