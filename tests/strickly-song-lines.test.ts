import 'reflect-metadata';
import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('../src/utils/get-guild-settings.js', () => ({getGuildSettings: async () => ({defaultQueuePageSize: 10})}));
vi.mock('../src/utils/can-use-playback-command.js', () => ({default: vi.fn()}));
vi.mock('../src/services/session-history-store.js', () => ({default: class {}}));

import ListeningSession, {type ListeningSessionEntry} from '../src/services/listening-session.js';
import {MediaSource, STATUS} from '../src/services/player-types.js';
import SessionPlayer from '../src/services/session-player.js';
import SpotifyCatalog from '../src/services/spotify-catalog.js';
import {buildStartedLines} from '../src/utils/build-session-message.js';
import {loadSongIcons} from '../src/utils/song-icons.js';
import {lookUpSpotify, rememberSpotify, spotifyMatch} from '../src/utils/spotify-links.js';

const track = (title: string, url = title.padEnd(11, '_').slice(0, 11)) => ({
  title, url, artist: 'Artist', source: MediaSource.Youtube, offset: 0, length: 180, isLive: false,
  thumbnailUrl: null, requestedBy: 'u', addedInChannelId: 'c', playlist: null,
});
const entry = (over: object): ListeningSessionEntry => ({...track('T'), source: 'Youtube', id: 'e', startedAt: new Date(), endedAt: null, status: 'completed', ...over});
const line = (over: object) => buildStartedLines([entry(over)]).embeds[0].data.description;

describe('one card per song', () => {
  const setup = () => {
    const messages = new Map<string, any>();
    let next = 100;
    const post = (payload: any) => {
      const id = String(++next);
      const message: any = {
        ...payload, id, content: payload.content ?? '', channelId: 'c', guildId: 'g', author: {id: 'bot'}, flags: {has: () => false},
        edit: vi.fn(async (update: any) => Object.assign(message, Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)))),
        delete: vi.fn(async () => messages.delete(id)),
      };
      messages.set(id, message);
      return message;
    };

    const channel = {
      id: 'c', guild: {id: 'g'}, isTextBased: () => true, client: {user: {id: 'bot'}},
      send: vi.fn(async (payload: any) => post(payload)),
      messages: {fetch: async ({message}: {message: string}) => messages.get(message), edit: async (id: string, payload: any) => messages.get(id).edit(payload)},
    };
    const session = new ListeningSession('g', {save: async () => undefined} as never);
    let current: any = null;
    const player: any = {
      guildId: 'g', listeningSession: session, status: STATUS.PLAYING, getCurrent: () => current, getQueue: () => [], queueSize: () => 0,
      getPosition: () => 1, getVolume: () => 100, canGoBack: () => false, canGoForward: () => false, isQueueEmpty: () => true,
      refreshPlayingMessage: vi.fn(), setPlayingMessageUpdater: vi.fn(),
    };
    let queueId = 0;
    const start = (title: string) => {
      session.endTrack('completed');
      current = track(title);
      session.startTrack(current, 'v', ++queueId);
      player.onSongStarted?.();
    };

    const service = new SessionPlayer({all: () => [player]} as never, {loadHistoryMessages: async () => [], markRecovered: async () => undefined} as never);
    const add = async (content: string) => service.attachToReply(player, channel as never, Promise.resolve(post({content})));
    const settle = async () => {
      for (let i = 0; i < 20; i++) {
        await new Promise(resolve => {
          setImmediate(resolve);
        });
      }
    };

    // What the channel looks like: text, then the card's title or its line.
    const view = () => [...messages.values()].map(message => [message.content, message.embeds?.[0]?.data.title?.trim() ?? message.embeds?.[0]?.data.description].filter(Boolean).join(' / '));
    return {start, add, settle, view, session, channel, messages, player, finish: () => {
      session.endTrack('completed');
      current = null;
    }};
  };

  const played = (title: string) => `🎵 Started playing **[${title} by Artist](https://www.youtube.com/watch?v=${title.padEnd(11, '_')})**`;

  it('leaves one line per finished song and keeps the controls at the bottom', async () => {
    const f = setup();
    f.start('One');
    await f.add('➕ **One** added to the queue');
    await f.add('➕ **Two** added by Pops');
    expect(f.view()).toEqual(['➕ **One** added to the queue', '➕ **Two** added by Pops / Now Playing']);
    f.start('Two');
    await f.settle();
    f.start('Three');
    await f.settle();
    expect(f.view()).toEqual(['➕ **One** added to the queue', played('One'), played('Two'), 'Now Playing']);
    const cards = [...f.messages.values()];
    expect(cards.slice(0, 3).every(card => card.components.length === 0)).toBe(true);
    expect(cards.at(-1).components.length).toBeGreaterThan(2);
    expect(f.session.snapshot()!.messageId).toBe(cards.at(-1).id);
    expect(f.channel.send.mock.calls.every(([payload]) => payload.flags === 4096)).toBe(true);
  });

  it('keeps every song when several are skipped at once, without a card for each', async () => {
    const f = setup();
    f.start('One');
    await f.add('➕ **One** added to the queue');
    f.start('Two');
    f.start('Three');
    await f.settle();
    expect(f.view()).toEqual([`${played('One')}\n${played('Two')}`, 'Now Playing']);
  });

  it.each(['/play', 'dashboard'])('starts again from %s after the queue ran out without repeating a line', async from => {
    const f = setup();
    f.start('One');
    await f.add('➕ **One** added to the queue');
    f.finish();
    f.start('Two');
    if (from === 'dashboard') {
      await f.settle(); // Its message is only posted once the song is playing
    }

    await f.add('➕ **Two** added by Pops');
    await f.settle();
    expect(f.view()).toEqual(from === 'dashboard'
      ? [played('One'), '➕ **Two** added by Pops / Now Playing']
      : [played('One'), '➕ **Two** added by Pops', 'Now Playing']);
  });

  it('keeps the old card when a new one cannot be posted, and never touches a newer session', async () => {
    const f = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    f.start('One');
    await f.add('➕ **One** added to the queue');
    f.channel.send.mockRejectedValueOnce(new Error('Missing Permissions'));
    f.start('Two');
    await f.settle();
    expect(f.view()).toEqual(['➕ **One** added to the queue / Now Playing']);
    f.start('Three');
    f.session.finish('stopped');
    await f.settle();
    expect(f.channel.send).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe('song lines', () => {
  it('names songs cleanly wherever they come from', () => {
    expect(line({title: 'Nights (Official Audio)', artist: 'Frank Ocean - Topic'})).toContain('**[Nights by Frank Ocean](');
    expect(line({title: 'Frank Ocean - Nights', artist: 'Blonded'})).toContain('**[Frank Ocean - Nights](');
    expect(line({title: 'demo', artist: 'Discord file', source: 'File', url: 'https://cdn.discordapp.com/attachments/1/2/demo.mp3'})).toBe('🎵 Started playing **demo**');
    expect(line({title: 'My FM', artist: 'https://radio.example/x', source: 'HLS', url: 'https://radio.example/x'})).toBe('🎵 Started playing **[My FM](https://radio.example/x)**');
  });

  it('uses the logos once the app has them, adding only the missing one', async () => {
    const rest = {get: vi.fn(async () => ({items: [{id: '1', name: 'song_youtube'}]})), post: vi.fn(async () => ({id: '2'}))};
    await loadSongIcons(rest as never, 'app');
    expect(rest.post).toHaveBeenCalledOnce();
    expect(rest.post).toHaveBeenCalledWith('/applications/app/emojis', {body: {name: 'song_spotify', image: expect.stringMatching(/^data:image\/png;base64,iVBOR/)}});
    expect(line({title: 'Plain'})).toMatch(/^<:song_youtube:1> /);
    rememberSpotify({title: 'Known', url: 'k'}, {title: 'Known', artist: 'Them', url: 'https://open.spotify.com/track/abc'});
    expect(line({title: 'Known', url: 'k'})).toBe('<:song_spotify:2> Started playing **[Known by Them](https://open.spotify.com/track/abc)**');
  });
});

describe('finding the Spotify page', () => {
  const song = (title: string, artist: string) => ({title, artist, url: title, isLive: false});
  const item = (id: string, name: string, artist: string, explicit = false) => ({id, name, artists: [{name: artist}], explicit});
  let search: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    search = vi.fn(async () => ({body: {tracks: {items: [item('live', 'Nights (Live)', 'Frank Ocean', true), item('clean', 'Nights', 'Frank Ocean'), item('dirty', 'Nights', 'Frank Ocean', true)]}}}));
  });

  it('reads the artist out of a YouTube title, prefers explicit, and asks once', async () => {
    const catalog = new SpotifyCatalog({search} as never);
    const wanted = song('Frank Ocean - Nights (Official Video)', 'Blonded');
    expect(await lookUpSpotify(wanted, catalog)).toBe(true);
    expect(spotifyMatch(wanted)).toEqual({title: 'Nights', artist: 'Frank Ocean', url: 'https://open.spotify.com/track/dirty'});
    const calls = search.mock.calls.length;
    expect(await lookUpSpotify(wanted, catalog)).toBe(false);
    expect(search).toHaveBeenCalledTimes(calls);
  });

  it('does not link other versions, wrong songs or radio, and retries after an outage', async () => {
    const catalog = new SpotifyCatalog({search} as never);
    expect(await lookUpSpotify(song('Nights (slowed + reverb)', 'Frank Ocean'), catalog)).toBe(false);
    expect(await lookUpSpotify({...song('Nights', 'Frank Ocean'), isLive: true}, catalog)).toBe(false);
    expect(search).not.toHaveBeenCalled();
    expect(await lookUpSpotify(song('Ivy', 'Frank Ocean'), catalog)).toBe(false);
    search.mockRejectedValueOnce(new Error('down'));
    const later = song('Nights ', 'Frank Ocean');
    await expect(lookUpSpotify(later, catalog)).rejects.toThrow('down');
    expect(await lookUpSpotify(later, catalog)).toBe(true);
  });
});
