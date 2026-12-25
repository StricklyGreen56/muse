import {mkdtempSync, mkdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {AddressInfo} from 'node:net';
import {Collection} from 'discord.js';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

vi.mock('../src/utils/db.js', () => ({prisma: {
  listeningSessionEntry: {findMany: async () => [{title: 'Lust', artist: 'Lil Skies', url: 'abcdefghijk', source: 'Youtube', length: 200, requestedBy: 'u1', startedAt: new Date(), endedAt: new Date(), status: 'completed', sessionId: 's'}]},
  listeningSession: {findMany: async () => []},
  songRating: {
    findMany: async ({where}: any) => pl.ratings.filter(rating => Object.entries(where).every(([key, value]) => rating[key] === value)),
    deleteMany: async () => { pl.ratings.length = 0; },
    upsert: async ({create}: any) => { pl.ratings.push(create); },
  },
}}));
vi.mock('../src/inversify.config.js', () => ({default: {}}));
vi.mock('../src/utils/get-guild-settings.js', () => ({getGuildSettings: async () => ({autoplay: true, stayInVoice: false})}));
vi.mock('../src/utils/lyrics.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/lyrics.js')>(),
  findLyrics: vi.fn(async ({title}: {title: string}) => ({found: true, synced: [{time: 1, text: `la la ${title}`}], plain: null, instrumental: false})),
}));
const pl = vi.hoisted(() => ({
  playlist: {id: 'p1', name: 'Raid Night', createdBy: 'u2', songs: [{id: 's1', title: 'Lust', artist: 'Lil Skies', length: 190, query: 'https://www.youtube.com/watch?v=abcdefghijk', thumbnail: null}]},
  deleted: [] as string[],
  ratings: [] as any[],
}));
vi.mock('../src/utils/playlists.js', () => ({
  listPlaylists: async () => [{...pl.playlist, songCount: 1}],
  requirePlaylist: async (_g: string, id: string) => {
    if (id !== 'p1') throw new Error('there\'s no playlist called "x"');
    return pl.playlist;
  },
  canEditPlaylist: (member: {id: string}, playlist: {createdBy: string}) => member.id === playlist.createdBy,
  addSongs: async () => ({added: 1, skipped: 0}),
  removeSongs: async () => 1,
  createPlaylist: async (_g: string, name: string) => ({name, songs: []}),
  importPlaylist: async ({link}: {link: string}) => {
    await new Promise(resolve => setTimeout(resolve, 50));
    if (link.includes('bad')) throw new Error('couldn\'t read any songs');
    return {playlist: {name: 'Imported', songs: [1, 2, 3]}, note: ''};
  },
  deletePlaylist: async (id: string) => { pl.deleted.push(id); },
  renamePlaylist: async (_g: string, _id: string, name: string) => name.trim(),
  songFromQueue: (song: {title: string}) => ({title: song.title, artist: '', query: 'q', source: 'Youtube', length: 1}),
}));

const {default: Dashboard, isAllowedImage} = await import('../src/web/dashboard.js');

const realFetch = globalThis.fetch;
let base = '';
let server: {close: () => void};
const queue = [
  {title: 'Sleepyhead', artist: 'Passion Pit', url: 'q1', offset: 0, length: 200, requestedBy: 'u2', thumbnailUrl: 'https://i.ytimg.com/vi/q1/mq.jpg', source: 0, isLive: false},
  {title: 'Spectrum', artist: 'Tay K', url: 'q2', offset: 0, length: 180, requestedBy: 'u1', thumbnailUrl: null, source: 0, isLive: false},
];
const player = {
  getCurrent: () => ({title: 'Free Bird', artist: 'Lynyrd Skynyrd', url: 'cur', offset: 0, length: 600, requestedBy: 'u1', thumbnailUrl: 'https://i.ytimg.com/vi/cur/mq.jpg', source: 0, isLive: false}),
  getQueue: () => queue,
  queueSize: () => queue.length,
  getPosition: () => 42,
  status: 0,
  voiceConnection: {joinConfig: {channelId: 'vc'}},
  pause: vi.fn(),
  play: vi.fn(async () => undefined),
  shuffle: vi.fn(),
  removeFromQueue: vi.fn((position: number) => queue.splice(position - 1, 1)),
  refreshPlayingMessage: vi.fn(),
  forgetAutoplayPick: vi.fn(),
  isOnHold: false,
  move: vi.fn((from: number, to: number) => { queue.splice(to - 1, 0, ...queue.splice(from - 1, 1)); }),
  getVolume: () => 80,
  setVolume: vi.fn(),
  loopCurrentSong: false,
  loopCurrentQueue: false,
  canGoBack: () => true,
  back: vi.fn(async () => undefined),
  forward: vi.fn(async () => undefined),
  seek: vi.fn(async () => undefined),
};
const member = (id: string, channelId: string | null) => ({id, displayName: id === 'u1' ? 'Green' : 'Pops', user: {bot: false}, voice: {channelId}, displayAvatarURL: () => 'https://cdn.discordapp.com/a.png'});
const members = new Map([['u1', member('u1', 'vc')], ['u2', member('u2', null)]]);
const guild = {
  id: 'g1', name: 'SEAF', iconURL: () => null,
  members: {cache: members, fetch: async (id: string) => {
    const found = members.get(id);
    if (!found) throw new Error('unknown member');
    return found;
  }},
  channels: {cache: new Map([['vc', {name: 'General', members: new Collection([['u1', members.get('u1')]])}]])},
};
const client = {application: {id: 'app1'}, user: {id: 'app1'}, guilds: {cache: new Map([['g1', guild]])}};
const catalog = {
  search: async () => ({artists: [{id: 'art1', name: 'Static Pines', image: 'https://i.scdn.co/image/a', genres: [], url: 'u'}], albums: []}),
  findArtist: async (name: string) => (name === 'Static Pines' ? {id: 'art1'} : null),
  artistPage: async () => ({artist: {id: 'art1', name: 'Static Pines', image: null, genres: [], url: 'u'}, top: [], albums: [{id: 'alb1', name: 'Northern Lights', art: 'https://i.scdn.co/image/b'}], problems: []}),
  album: async () => { throw new Error('boom'); },
};
const addFromDashboard = vi.fn(async () => ({title: 'Lust', count: 1}));
const voteSkip = {vote: vi.fn(async () => '🗳️ **Green** voted'), status: () => ({votes: 1, needed: 2, voters: ['u1']})};

const quiz = {view: vi.fn(() => ({phase: 'asking', round: 1})), start: vi.fn(async () => undefined), stop: vi.fn(), answer: vi.fn(async () => { throw new Error('too late, that round is over'); })};

beforeAll(async () => {
  // Discord's OAuth + user endpoints, faked.
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://discord.com/api/oauth2/token') {
      const code = new URLSearchParams(String(init?.body)).get('code');
      return new Response(JSON.stringify(code === 'good' ? {access_token: 'tok-u1'} : code === 'stranger' ? {access_token: 'tok-x'} : {}), {status: code === 'bad' ? 400 : 200});
    }

    if (url === 'https://discord.com/api/users/@me') {
      const auth = (init?.headers as Record<string, string>).Authorization;
      return new Response(JSON.stringify(auth === 'Bearer tok-u1' ? {id: 'u1', username: 'green'} : {id: '999', username: 'stranger'}));
    }

    return realFetch(input, init);
  }) as typeof fetch;

  const dataDir = mkdtempSync(path.join(tmpdir(), 'dash-'));
  const dashboard = new Dashboard(client as never, {get: () => player, all: () => [player]} as never, {addFromDashboard} as never, voteSkip, {clientSecret: 's', publicUrl: 'https://music.example.com', dataDir, getSongs: async () => [[], ''], spotify: catalog as never, quiz: quiz as never});
  // static files live next to the compiled server; point at a temp copy
  const webRoot = path.join(dataDir, 'web');
  mkdirSync(webRoot);
  writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>x</title>');
  (dashboard as unknown as {webRoot: string}).webRoot = webRoot;
  const started = await dashboard.start(0);
  server = started;
  base = `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  globalThis.fetch = realFetch;
});

const call = async (p: string, {body, session, cookie}: {body?: unknown; session?: string; cookie?: string} = {}) => {
  const response = await realFetch(`${base}${p}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {...(body === undefined ? {} : {'Content-Type': 'application/json'}), ...(session ? {'X-Session': session} : {}), ...(cookie ? {Cookie: cookie} : {})},
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  return {status: response.status, headers: response.headers, json: await response.json().catch(() => null) as Record<string, any>};
};

describe('dashboard server', () => {
  let session = '';

  it('serves the page and config without login, and refuses the API', async () => {
    expect((await realFetch(`${base}/`)).status).toBe(200);
    expect((await call('/api/config')).json).toEqual({clientId: 'app1', webLogin: true});
    expect((await call('/api/state?guild=g1')).status).toBe(401);
    expect((await call('/api/me', {session: 'made-up'})).status).toBe(401);
  });

  it('logs in from the Discord Activity with a code', async () => {
    expect((await call('/api/token', {body: {code: 'bad'}})).status).toBe(401);
    const result = await call('/api/token', {body: {code: 'good'}});
    expect(result.status).toBe(200);
    expect(result.json.access_token).toBe('tok-u1');
    session = result.json.session;
    const me = await call('/api/me', {session});
    expect(me.json.user.name).toBe('green');
    expect(me.json.guilds.map((g: {id: string}) => g.id)).toEqual(['g1']);
  });

  it('web login redirects to Discord with a state and sets a cookie on return', async () => {
    const login = await realFetch(`${base}/login`, {redirect: 'manual'});
    expect(login.status).toBe(302);
    const location = new URL(login.headers.get('location')!);
    expect(location.origin).toBe('https://discord.com');
    expect(location.searchParams.get('redirect_uri')).toBe('https://music.example.com/auth/callback');
    const state = location.searchParams.get('state')!;
    expect((await realFetch(`${base}/auth/callback?code=good&state=wrong`, {redirect: 'manual'})).status).toBe(400);
    const back = await realFetch(`${base}/auth/callback?code=good&state=${state}`, {redirect: 'manual'});
    expect(back.status).toBe(302);
    const cookie = back.headers.get('set-cookie')!;
    expect(cookie).toMatch(/sm_session=[a-f\d]+;.*HttpOnly; Secure; SameSite=Lax/);
    // the state can't be reused
    expect((await realFetch(`${base}/auth/callback?code=good&state=${state}`, {redirect: 'manual'})).status).toBe(400);
    const me = await call('/api/me', {cookie: cookie.split(';')[0]});
    expect(me.status).toBe(200);
  });

  it('shows live state only to members of that server', async () => {
    const state = await call('/api/state?guild=g1', {session});
    expect(state.status).toBe(200);
    expect(state.json.current.title).toBe('Free Bird');
    expect(state.json.current.art).toBe('/img?u=https%3A%2F%2Fi.ytimg.com%2Fvi%2Fcur%2Fmq.jpg');
    expect(state.json.me).toMatchObject({inVoice: true, inBotChannel: true});
    expect(state.json.voice.listeners.map((l: {name: string}) => l.name)).toEqual(['Green']);
    expect(state.json.queue.map((q: {title: string}) => q.title)).toEqual(['Sleepyhead', 'Spectrum']);
    expect(state.json.vote).toEqual({votes: 1, needed: 2, mine: true});

    const stranger = (await call('/api/token', {body: {code: 'stranger'}})).json.session;
    expect((await call('/api/state?guild=g1', {session: stranger})).status).toBe(403);
    expect((await call('/api/me', {session: stranger})).json.guilds).toEqual([]);
  });

  it('runs actions and checks the listener rule', async () => {
    expect((await call('/api/action?guild=g1', {session, body: {action: 'pause'}})).json.ok).toBe(true);
    expect(player.pause).toHaveBeenCalled();
    expect((await call('/api/action?guild=g1', {session, body: {action: 'add', query: 'lust lil skies', playNext: true}})).json.message).toBe('Added Lust');
    expect(addFromDashboard).toHaveBeenCalledWith(expect.objectContaining({userId: 'u1', query: 'lust lil skies', addToFrontOfQueue: true}));
    const removed = await call('/api/action?guild=g1', {session, body: {action: 'remove', position: 2, url: 'q2', offset: 0}});
    expect(removed.json.message).toBe('Removed Spectrum');
    expect(queue.map(q => q.title)).toEqual(['Sleepyhead']);
    expect((await call('/api/action?guild=g1', {session, body: {action: 'voteskip'}})).json.message).toBe('🗳️ Green voted');
    expect((await call('/api/action?guild=g1', {session, body: {action: 'nope'}})).status).toBe(400);

    // Pops is in the server but not in voice: can't pause
    members.get('u2')!.voice.channelId = null;
    const popsTok = (async () => {
      globalThis.fetch = (async (input: string | URL, init?: RequestInit) => String(input).endsWith('/users/@me')
        ? new Response(JSON.stringify({id: 'u2', username: 'pops'}))
        : String(input).endsWith('/oauth2/token') ? new Response(JSON.stringify({access_token: 't2'})) : realFetch(input, init)) as typeof fetch;
      return (await call('/api/token', {body: {code: 'x'}})).json.session as string;
    })();
    const pops = await popsTok;
    const denied = await call('/api/action?guild=g1', {session: pops, body: {action: 'pause'}});
    expect(denied.status).toBe(400);
    expect(denied.json.error).toContain('voice channel');
  });

  it('serves playlists and only lets the maker delete or remove', async () => {
    const list = await call('/api/playlists?guild=g1', {session});
    expect(list.json).toEqual([{id: 'p1', name: 'Raid Night', songCount: 1, by: 'Pops', canEdit: false}]);
    const detail = await call('/api/playlist?guild=g1&id=p1', {session});
    expect(detail.json.songs[0]).toMatchObject({title: 'Lust', art: '/img?u=' + encodeURIComponent('https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg')});
    expect((await call('/api/playlist?guild=g1&id=nope', {session})).status).toBe(400);

    // Green (u1) didn't make it: can save to it and play it, but not delete or remove
    expect((await call('/api/action?guild=g1', {session, body: {action: 'plSave', id: 'p1'}})).json.message).toContain('Saved Free Bird to Raid Night');
    const del = await call('/api/action?guild=g1', {session, body: {action: 'plDelete', id: 'p1'}});
    expect(del.status).toBe(400);
    expect(del.json.error).toContain('only the person');
    expect((await call('/api/action?guild=g1', {session, body: {action: 'plRemove', id: 'p1', songId: 's1'}})).status).toBe(400);
    expect(pl.deleted).toEqual([]);

    addFromDashboard.mockClear();
    expect((await call('/api/action?guild=g1', {session, body: {action: 'plPlay', id: 'p1', playNext: true}})).json.ok).toBe(true);
    expect(addFromDashboard).toHaveBeenCalledWith(expect.objectContaining({queries: ['https://www.youtube.com/watch?v=abcdefghijk'], addToFrontOfQueue: true}));
  });

  it('imports in the background and reports back through the live state', async () => {
    const started = await call('/api/action?guild=g1', {session, body: {action: 'plImport', link: 'https://open.spotify.com/playlist/x'}});
    expect(started.json.state.importStatus).toMatchObject({running: true});
    expect((await call('/api/action?guild=g1', {session, body: {action: 'plImport', link: 'https://open.spotify.com/playlist/y'}})).json.error).toContain('already');
    await new Promise(resolve => setTimeout(resolve, 120));
    expect((await call('/api/state?guild=g1', {session})).json.importStatus).toMatchObject({running: false, message: 'Imported Imported: 3 songs'});
    await call('/api/action?guild=g1', {session, body: {action: 'plImport', link: 'https://open.spotify.com/playlist/bad'}});
    await new Promise(resolve => setTimeout(resolve, 120));
    expect((await call('/api/state?guild=g1', {session})).json.importStatus.message).toContain('Import failed');
  });

  it('rejects non-JSON posts (CSRF) and only proxies known image hosts', async () => {
    const form = await realFetch(`${base}/api/action?guild=g1`, {method: 'POST', headers: {'X-Session': session, 'Content-Type': 'application/x-www-form-urlencoded'}, body: 'action=pause'});
    expect(form.status).toBe(415);
    expect(isAllowedImage('https://i.ytimg.com/vi/x/mq.jpg')).toBe(true);
    expect(isAllowedImage('https://cdn.discordapp.com/avatars/1/2.png')).toBe(true);
    expect(isAllowedImage('http://i.ytimg.com/x.jpg')).toBe(false);
    expect(isAllowedImage('https://169.254.169.254/latest')).toBe(false);
    expect(isAllowedImage('https://evil.com/i.ytimg.com')).toBe(false);
    expect((await call('/img?u=https%3A%2F%2Fevil.com%2Fx.png')).status).toBe(400);
  });

  it('serves lyrics, artists, sessions and Wrapped for the redesigned page', async () => {
    const lyrics = await call('/api/lyrics?guild=g1', {session});
    expect(lyrics.json).toMatchObject({key: '0|cur|0', found: true, synced: [{time: 1, text: 'la la Free Bird'}]});
    const artists = await call('/api/artists?guild=g1', {session});
    expect(artists.json[0]).toMatchObject({name: 'Lil Skies', plays: 1, songs: 1});
    const byArtist = await call('/api/history?guild=g1&artist=Lil%20Skies', {session});
    expect(byArtist.json.map((s: {title: string}) => s.title)).toEqual(['Lust']);
    expect((await call('/api/history?guild=g1&artist=Nobody', {session})).json).toEqual([]);
    expect((await call('/api/sessions?guild=g1', {session})).status).toBe(200);
    const wrapped = await call(`/api/wrapped?guild=g1&year=${new Date().getFullYear()}`, {session});
    expect(wrapped.json).toMatchObject({plays: 1, mine: false});
    expect(wrapped.json.topSongs[0].title).toBe('Lust');
    const state = await call('/api/state?guild=g1', {session});
    expect(state.json).toMatchObject({volume: 80, loop: 'off', canGoBack: true, currentKey: '0|cur|0'});
  });

  it('seeks, sets volume, loops, goes back, renames and plays now', async () => {
    members.get('u1')!.voice.channelId = 'vc';
    const act = async (body: Record<string, unknown>) => call('/api/action?guild=g1', {session, body});
    expect((await act({action: 'seek', seconds: 9999})).json.ok).toBe(true);
    expect(player.seek).toHaveBeenCalledWith(598, {preservePausedState: true});
    await act({action: 'volume', level: 150});
    expect(player.setVolume).toHaveBeenCalledWith(100);
    expect((await act({action: 'loop', mode: 'queue'})).json.message).toBe('Looping the queue');
    expect(player.loopCurrentQueue).toBe(true);
    expect(player.loopCurrentSong).toBe(false);
    await act({action: 'previous'});
    expect(player.back).toHaveBeenCalled();
    expect((await act({action: 'swap', query: 'https://evil.example/x'})).status).toBe(400);

    // Green queued the current song, so play now cuts it off right away
    player.forward.mockClear();
    expect((await act({action: 'playNow', query: 'lust'})).json.message).toBe('Playing Lust');
    expect(player.forward).toHaveBeenCalledWith(1);

    expect((await act({action: 'plRename', id: 'p1', name: 'x'})).status).toBe(400);
    pl.playlist.createdBy = 'u1';
    expect((await act({action: 'plRename', id: 'p1', name: ' Boss Music '})).json.message).toBe('Renamed to Boss Music');
    pl.playlist.createdBy = 'u2';
  });

  it('shares party reactions with the voice channel, only from people in it', async () => {
    expect((await call('/api/action?guild=g1', {session, body: {action: 'react', emoji: '🔥'}})).status).toBe(200);
    expect((await call('/api/action?guild=g1', {session, body: {action: 'react', emoji: '<b>'}})).status).toBe(400);
    expect((await call('/api/reactions?guild=g1', {session})).json).toEqual([{id: 1, name: 'Green', emoji: '🔥'}]);
    for (let i = 0; i < 8; i++) {
      await call('/api/action?guild=g1', {session, body: {action: 'react', emoji: '👏'}});
    }

    expect((await call('/api/reactions?guild=g1', {session})).json.length).toBeLessThanOrEqual(6);
  });

  it('reports a mix that cannot be made', async () => {
    expect((await call('/api/mix?guild=g1', {session})).json).toBeNull();
    expect((await call('/api/action?guild=g1', {session, body: {action: 'mix', prompt: 'x'}})).json.message).toBe('Making your mix…');
    await vi.waitFor(async () => expect((await call('/api/mix?guild=g1', {session})).json).toMatchObject({running: false, message: expect.stringContaining('isn\'t set up')}));
  });

  it('serves the status page to members, and a bare health check to anyone', async () => {
    Object.assign(client, {isReady: () => true, ws: {ping: 41.6}});
    Object.assign(members.get('u1')!, {permissions: {has: () => false}});
    const status = await call('/api/status?guild=g1', {session});
    expect(status.json).toMatchObject({connected: true, ping: 42, helpers: [], problems: []});
    expect((await call('/api/status?guild=g1')).status).toBe(401);
    expect((await call('/healthz')).json).toEqual({ok: true});
    Object.assign(client, {isReady: () => false});
    expect((await call('/healthz')).status).toBe(503);
  });

  it('serves Spotify artist pages and search, and saves whole albums to playlists', async () => {
    const search = await call('/api/spotify/search?guild=g1&q=static', {session});
    expect(search.json.artists[0].image).toBe('/img?u=' + encodeURIComponent('https://i.scdn.co/image/a'));
    expect((await call('/api/spotify/artist?guild=g1&name=Static%20Pines', {session})).json.albums[0].art).toBe('/img?u=' + encodeURIComponent('https://i.scdn.co/image/b'));
    expect((await call('/api/spotify/artist?guild=g1&name=Nobody', {session})).json).toEqual({artist: null, top: [], albums: [], problems: []});
    const failed = await call('/api/spotify/album?guild=g1&id=abcdefghij12', {session});
    expect(failed.status).toBe(200);
    expect(failed.json.spotifyError).toBe('boom');
    expect((await call('/api/spotify/album?guild=g1&id=../../x', {session})).status).toBe(400);

    const saved = await call('/api/action?guild=g1', {session, body: {action: 'plSaveMany', id: 'p1', songs: [
      {query: 'https://open.spotify.com/track/abc', title: 'One', artist: 'Static Pines', length: 100, art: '/img?u=' + encodeURIComponent('https://i.scdn.co/image/c')},
      {query: 'javascript:alert(1)', title: 'Bad'},
    ]}});
    expect(saved.json.message).toBe('Saved One to Raid Night');
  });

  it('moves songs by who they should follow, and says so when the queue changed', async () => {
    const before = [...queue];
    const song = (url: string) => ({...queue[0], url, title: url.toUpperCase()});
    queue.splice(0, queue.length, song('a'), song('b'), song('c'), song('d'));
    const move = async (from: string, after: string | null, stale = 0) => {
      const ref = (url: string) => ({position: queue.findIndex(item => item.url === url) + 1 + stale, url, offset: 0});
      return call('/api/action?guild=g1', {session, body: {action: 'move', song: ref(from), after: after && ref(after)}});
    };

    const order = () => queue.map(item => item.url).join('');
    expect((await move('a', 'c')).json.message).toBe('Moved A');
    expect(order()).toBe('bcad');
    await move('d', 'b');
    expect(order()).toBe('bdca');
    await move('a', null);
    expect(order()).toBe('abdc');
    await move('c', 'cur'); // It was dropped behind a song that is playing by now
    expect(order()).toBe('cabd');
    await move('b', 'c', 1); // One song ended since the page was drawn
    expect(order()).toBe('cbad');
    await move('b', 'c');
    expect(order()).toBe('cbad');
    expect((await move('b', 'gone')).json.error).toContain('just changed');
    expect((await move('gone', 'b')).json.error).toContain('isn\'t in the queue');
    queue.splice(0, queue.length, ...before);
  });

  it('rates the current song or any other, and lists the likes', async () => {
    const rate = async (body: object) => call('/api/action?guild=g1', {session, body: {action: 'rate', ...body}});
    expect((await rate({value: 1})).json.state.rating).toEqual({likes: 1, mine: 1});
    expect((await rate({value: 1, song: {query: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'Lust', artist: 'Lil Skies', length: 200}})).json.message).toBe('You like Lust');
    expect((await call('/api/liked?guild=g1', {session})).json.map((item: any) => item.title)).toEqual(['Free Bird', 'Lust']);
    expect((await call('/api/liked?guild=g1', {session})).json[1].query).toBe('https://www.youtube.com/watch?v=abcdefghijk');
    expect((await rate({value: 1, song: {query: 'javascript:alert(1)', title: 'x'}})).json.error).toContain('can\'t be rated');
    expect((await rate({value: 0})).json.state.rating).toEqual({likes: 0, mine: 0});
  });

  it('offers blends and the quiz', async () => {
    expect((await call('/api/people?guild=g1', {session})).json).toEqual([{id: 'u1', name: 'Green', plays: 1}]);
    expect((await call('/api/blend?guild=g1&people=u1', {session})).json.error).toContain('at least two');
    expect((await call('/api/blend?guild=g1&people=u1,u2', {session})).json.error).toContain('needs to add at least 3 songs');
    expect((await call('/api/quiz?guild=g1', {session})).json.phase).toBe('asking');
    await call('/api/action?guild=g1', {session, body: {action: 'quizStart', rounds: 5}});
    expect(quiz.start).toHaveBeenCalledWith(guild, members.get('u1'), 5);
    expect((await call('/api/action?guild=g1', {session, body: {action: 'quizAnswer', id: 1, round: 1, choice: 2}})).json.error).toContain('too late');
    expect(quiz.answer).toHaveBeenCalledWith(guild, 'u1', {id: 1, round: 1, choice: 2});
    player.isOnHold = true;
    expect((await call('/api/action?guild=g1', {session, body: {action: 'resume'}})).json.error).toContain('after the quiz');
    player.isOnHold = false;
  });
});
