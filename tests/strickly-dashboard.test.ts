import {mkdtempSync, mkdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {AddressInfo} from 'node:net';
import {Collection} from 'discord.js';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

vi.mock('../src/utils/db.js', () => ({prisma: {
  listeningSessionEntry: {findMany: async () => [{title: 'Lust', artist: 'Lil Skies', url: 'abcdefghijk', source: 'Youtube', length: 200, requestedBy: 'u1', startedAt: new Date(), endedAt: new Date(), status: 'completed', sessionId: 's'}]},
  listeningSession: {findMany: async () => []},
}}));
vi.mock('../src/inversify.config.js', () => ({default: {}}));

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
const addFromDashboard = vi.fn(async () => ({title: 'Lust', count: 1}));
const voteSkip = {vote: vi.fn(async () => '🗳️ **Green** voted'), status: () => ({votes: 1, needed: 2, voters: ['u1']})};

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
  const dashboard = new Dashboard(client as never, {get: () => player} as never, {addFromDashboard} as never, voteSkip, {clientSecret: 's', publicUrl: 'https://music.example.com', dataDir});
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
});
