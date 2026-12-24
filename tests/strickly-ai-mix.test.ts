import 'reflect-metadata';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({versions: vi.fn(), entries: vi.fn()}));
vi.mock('../src/services/youtube-api.js', () => ({findAlternativeVersions: mocks.versions}));
vi.mock('../src/utils/history.js', async importOriginal => ({...await importOriginal<object>(), fetchHistoryEntries: mocks.entries}));
vi.mock('../src/services/config.js', () => ({DATA_DIR: '/unused', default: class {}}));

import {createMix, matchVersion, parseSuggestions} from '../src/services/ai-mix.js';
import LyricsCommand, {syncedView} from '../src/commands/lyrics.js';

const env = {CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_AI_TOKEN: 'secret'};
const hit = (id: string, title: string, channel: string) => ({id, title, channel, duration: '3:21'});

describe('AI Mix answers', () => {
  it('reads plain JSON, parsed JSON, chatty answers and answers cut off halfway', () => {
    const list = {name: 'Night Drive', songs: [{title: 'Nights', artist: 'Frank Ocean'}, {title: 'Nights', artist: 'frank ocean'}, {title: 'No artist'}]};
    const wanted = {name: 'Night Drive', songs: [{title: 'Nights', artist: 'Frank Ocean'}]};
    expect(parseSuggestions(list)).toEqual(wanted);
    expect(parseSuggestions(`Sure!\n\`\`\`json\n${JSON.stringify(list, null, 2)}\n\`\`\``)).toEqual(wanted);
    expect(parseSuggestions('{"name": "Night Drive", "songs": [{"title": "Nights", "artist": "Frank Ocean"}, {"title": "Iv')).toEqual(wanted);
    expect(parseSuggestions(undefined).songs).toEqual([]);
  });

  it('only accepts uploads that are really that song', () => {
    const song = {title: 'Pursuit of Happiness (Nightmare)', artist: 'Kid Cudi'};
    expect(matchVersion(song, [hit('1', 'Happiness', 'Rex Orange County'), hit('2', 'Pursuit Of Happiness', 'KidCudiVEVO')])?.id).toBe('2');
    expect(matchVersion({title: 'Déjà Vu', artist: 'Beyoncé'}, [hit('3', 'Deja Vu', 'Beyonce - Topic')])?.id).toBe('3');
    expect(matchVersion({title: 'Made Up Song', artist: 'Nobody'}, [hit('4', 'Something Else', 'Someone')])).toBeUndefined();
  });
});

describe('making a mix', () => {
  let fetcher: ReturnType<typeof vi.spyOn>;
  const reply = (body: unknown, status = 200) => fetcher.mockResolvedValueOnce(new Response(JSON.stringify(body), {status}) as never);

  beforeEach(() => {
    fetcher = vi.spyOn(globalThis, 'fetch') as never;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.versions.mockImplementation(async (query: string) => query.includes('Fake') ? [hit('zzzzzzzzzzz', 'Other', 'X')] : [hit(query.includes('Ivy') ? 'iiiiiiiiiii' : 'nnnnnnnnnnn', query.replace('Frank Ocean ', ''), 'Frank Ocean')]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('checks songs, keeps the order, and drops invented ones', async () => {
    reply({result: {response: {name: 'Blonde', songs: [{title: 'Nights', artist: 'Frank Ocean'}, {title: 'Fake', artist: 'Nobody'}, {title: 'Ghost', artist: 'Spotify Says No'}, {title: 'Ivy', artist: 'Frank Ocean'}]}}});
    const findTrack = vi.fn(async (title: string) => title === 'Ghost' ? null : Promise.reject(new Error('Spotify is down')));
    const mix = await createMix({guildId: 'g', prompt: ' sad  boy hours ', catalog: {findTrack}, env});
    expect(mix.songs.map(song => [song.title, song.query, song.length])).toEqual([
      ['Nights', 'https://www.youtube.com/watch?v=nnnnnnnnnnn', 201], ['Ivy', 'https://www.youtube.com/watch?v=iiiiiiiiiii', 201],
    ]);
    expect(mix).toMatchObject({name: 'Blonde', missing: 2});
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/accounts/acct/ai/run/@cf/meta/');
    expect(String(init.body)).toContain('sad boy hours');
  });

  it('bases an empty prompt on song names only, never on who played them', async () => {
    mocks.entries.mockResolvedValue(Array.from({length: 6}, (_, i) => ({title: `Tune ${i}`, artist: 'Band', url: `u${i}`, source: 'Youtube', length: 100, requestedBy: 'person-123', startedAt: new Date(), endedAt: new Date(), status: 'completed', sessionId: 's'})));
    reply({result: {choices: [{message: {content: '{"songs": [{"title": "Nights", "artist": "Frank Ocean"}]}'}}]}});
    expect((await createMix({guildId: 'g', prompt: '', env})).name).toBe('Based on us');
    const sent = String((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body);
    expect(sent).toContain('Tune 1 by Band');
    expect(sent).not.toContain('person-123');
  });

  it('explains setup, token and allowance problems without leaking the token', async () => {
    await expect(createMix({guildId: 'g', prompt: 'x', env: {}})).rejects.toThrow('isn\'t set up');
    reply({errors: [{message: 'Authentication error'}]}, 401);
    await expect(createMix({guildId: 'g', prompt: 'x', env})).rejects.toThrow('refused the AI token');
    reply({errors: [{message: 'you have used up your daily free allocation of 10,000 neurons'}]}, 429);
    await expect(createMix({guildId: 'g', prompt: 'x', env})).rejects.toThrow('free AI allowance');
    mocks.entries.mockResolvedValue([]);
    await expect(createMix({guildId: 'g', prompt: '', env})).rejects.toThrow('enough history');
  });
});

describe('lyrics in Discord', () => {
  const lyrics = {found: true, plain: null, instrumental: false, synced: ['one', 'two', 'three', 'four *x*', ''].map((text, i) => ({time: i * 10, text}))};

  it('shows the lines around the one being sung', () => {
    expect(syncedView(lyrics, 31)).toBe('*two*\n*three*\n**▸ four \\*x\\***\n♪');
    expect(syncedView({...lyrics, synced: [{time: 5, text: 'later'}]}, 0)).toBe('later');
  });

  it('follows along by editing one private message, and stops with the music', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({syncedLyrics: '[00:00.00] first\n[00:10.00] second'}))));
    try {
      let song: unknown = {title: 'T', artist: 'A', url: 'follow', source: 0, offset: 0, length: 60, isLive: false};
      let position = 0;
      const command = new LyricsCommand({get: () => ({getCurrent: () => song, getPosition: () => position})} as never);
      const editReply = vi.fn(async (_payload: {embeds: Array<{data: {description: string}}>}) => undefined);
      await command.handleComponentInteraction({guild: {id: 'g'}, user: {id: 'u'}, deferReply: vi.fn(), editReply} as never);
      await vi.advanceTimersByTimeAsync(3000);
      expect(editReply).toHaveBeenCalledOnce(); // Same line: nothing to edit
      position = 11;
      await vi.advanceTimersByTimeAsync(1000);
      expect(editReply.mock.calls.at(-1)![0].embeds[0].data.description).toContain('**▸ second**');
      song = null;
      await vi.advanceTimersByTimeAsync(1000);
      expect(editReply.mock.calls.at(-1)![0].embeds[0].data.description).toBe('The music stopped.');
      await vi.advanceTimersByTimeAsync(5000);
      expect(editReply).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
