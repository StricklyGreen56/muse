import {execFileSync} from 'node:child_process';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({settings: vi.fn(), update: vi.fn(), listeners: 1}));
vi.mock('../src/utils/get-guild-settings.js', () => ({getGuildSettings: mocks.settings}));
vi.mock('../src/utils/voice-settings.js', async importOriginal => ({...await importOriginal<object>(), updateVoiceSettings: mocks.update}));
vi.mock('../src/utils/channels.js', async importOriginal => ({...await importOriginal<object>(), getSizeWithoutBots: () => mocks.listeners}));

import Player, {MediaSource, STATUS, type QueuedSong} from '../src/services/player.js';
import {pickSimilar} from '../src/services/autoplay.js';
import {findStations, isRadioQuery, stationLogos, stationSong} from '../src/services/radio-browser.js';
import {describeEffects, EFFECT_PRESETS, effectFilters, mergeEffects, NO_EFFECTS, playbackRate, type EffectPreset} from '../src/utils/audio-effects.js';

const song = (url: string, extra: Partial<QueuedSong> = {}): QueuedSong => ({
  title: `Song ${url}`, artist: 'Artist', url, source: MediaSource.Youtube, length: 100, offset: 0,
  playlist: null, isLive: false, thumbnailUrl: null, addedInChannelId: 'text', requestedBy: 'user', ...extra,
});

describe('audio effects', () => {
  it('ignores unknown presets and clamps numbers sent by a page', () => {
    expect(mergeEffects(NO_EFFECTS, {preset: 'constructor', speed: 99, bass: -50, mid: 'x', treble: null})).toEqual({preset: 'off', speed: 2, bass: -10, mid: 0, treble: 0});
  });

  it('leaves untouched sound alone and never changes the speed of live radio', () => {
    expect(effectFilters(NO_EFFECTS)).toBeUndefined();
    const fast = mergeEffects(NO_EFFECTS, {preset: 'nightcore', speed: 1.5});
    expect(playbackRate(fast)).toBeCloseTo(1.875);
    expect(playbackRate(fast, true)).toBe(1);
    expect(effectFilters(fast, true)).toBeUndefined();
    expect(describeEffects(fast)).toBe('⚡ Nightcore · 1.5x speed');
  });

  it.each(Object.keys(EFFECT_PRESETS) as EffectPreset[])('builds a filter chain FFmpeg accepts, at the promised speed: %s', preset => {
    const effects = mergeEffects(NO_EFFECTS, {preset, speed: 1.1, bass: 5, mid: -3, treble: 4});
    let raw: Buffer;
    try {
      raw = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-af', effectFilters(effects)!, '-ar', '48000', '-ac', '1', '-f', 's16le', '-'], {maxBuffer: 10_000_000});
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return; // No FFmpeg on this machine.
      }

      throw error;
    }

    expect(Math.abs((raw.length / 96_000) - (4 / playbackRate(effects)))).toBeLessThan(0.3);
  });
});

describe('autoplay', () => {
  it('skips played songs, other uploads of them, mixes, and covers', () => {
    const hit = (id: string, title: string, length = 200) => ({id, title, channel: 'x', length});
    const played = [song('aaaaaaaaaaa', {title: 'Hello (Official Video)'})];
    expect(pickSimilar([
      hit('aaaaaaaaaaa', 'Hello'), hit('bbbbbbbbbbb', 'Hello [Audio]'), hit('ccccccccccc', 'One hour mix', 3600),
      hit('ddddddddddd', 'Other (Live)'), hit('eeeeeeeeeee', 'Other'),
    ], played)?.id).toBe('eeeeeeeeeee');
  });

  const endedPlayer = (findSimilarSong: () => Promise<never>) => {
    const player = new Player({} as never, 'guild', undefined, 5, undefined, {findSimilarSong});
    player.add(song('aaaaaaaaaaa'));
    const play = vi.spyOn(player, 'play').mockResolvedValue(undefined);
    Object.assign(player, {voiceConnection: {}, currentChannel: {client: {user: {id: 'bot'}}}, status: STATUS.PLAYING});
    return {player, play};
  };

  beforeEach(() => {
    mocks.listeners = 1;
    mocks.settings.mockResolvedValue({autoplay: true, secondsToWaitAfterQueueEmpties: 0});
  });

  it('plays a similar song as the bot when the queue ends', async () => {
    const {player, play} = endedPlayer(vi.fn(async () => ({...song('bbbbbbbbbbb')})) as never);
    await player.forward(1);
    await vi.waitFor(() => expect(play).toHaveBeenCalled());
    expect(player.getCurrent()).toMatchObject({url: 'bbbbbbbbbbb', requestedBy: 'bot', addedInChannelId: 'text'});
  });

  it('stays quiet when it is off, when the room is empty, or when someone queued a song first', async () => {
    mocks.settings.mockResolvedValue({autoplay: false, secondsToWaitAfterQueueEmpties: 0});
    const off = endedPlayer(vi.fn(async () => song('bbbbbbbbbbb')) as never);
    await off.player.forward(1);

    mocks.settings.mockResolvedValue({autoplay: true, secondsToWaitAfterQueueEmpties: 0});
    mocks.listeners = 0;
    const empty = endedPlayer(vi.fn(async () => song('bbbbbbbbbbb')) as never);
    await empty.player.forward(1);
    await new Promise(r => {
      setTimeout(r, 30);
    });

    mocks.listeners = 1;
    let resolve!: (value: QueuedSong) => void;
    const busy = endedPlayer((async () => new Promise(r => {
      resolve = r as never;
    })) as never);
    await busy.player.forward(1);
    await vi.waitFor(() => expect(resolve).toBeDefined());
    busy.player.add(song('ccccccccccc'));
    resolve(song('bbbbbbbbbbb'));

    await new Promise(r => {
      setTimeout(r, 30);
    });
    expect(off.play).not.toHaveBeenCalled();
    expect(empty.play).not.toHaveBeenCalled();
    expect(busy.player.getCurrent()?.url).toBe('ccccccccccc');
    expect(busy.player.queueSize()).toBe(0);
  });

  it('gives up after several picks in a row fail to play', async () => {
    let n = 0;
    const {player, play} = endedPlayer((async () => song(`pick-${n++}`)) as never);
    play.mockImplementation(async () => player.forward(1)); // Every pick is unplayable.
    await player.forward(1);
    await new Promise(r => {
      setTimeout(r, 100);
    });
    expect(play.mock.calls.length).toBeLessThanOrEqual(6);
  });
});

describe('24/7 mode', () => {
  it('does not schedule a goodbye when the queue ends', async () => {
    vi.useFakeTimers();
    try {
      mocks.settings.mockResolvedValue({stayInVoice: true, secondsToWaitAfterQueueEmpties: 1});
      const player = new Player({} as never, 'guild');
      player.add(song('aaaaaaaaaaa'));
      const disconnect = vi.spyOn(player, 'disconnect');
      player.status = STATUS.PLAYING;
      await player.forward(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(disconnect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses for an empty room and resumes only what it paused itself', async () => {
    const player = new Player({} as never, 'guild');
    player.add(song('aaaaaaaaaaa'));
    const play = vi.spyOn(player, 'play').mockResolvedValue(undefined);
    player.status = STATUS.PLAYING;
    await player.setRoomEmpty(true);
    expect(player.status).toBe(STATUS.PAUSED);
    await player.setRoomEmpty(false);
    expect(play).toHaveBeenCalledOnce();

    player.status = STATUS.PLAYING;
    player.pause(); // Paused by a person
    await player.setRoomEmpty(true);
    await player.setRoomEmpty(false);
    expect(play).toHaveBeenCalledOnce();
  });

  it('drops a paused live stream so it resumes live', () => {
    const player = new Player({} as never, 'guild');
    player.add(song('https://radio.example/live', {source: MediaSource.HLS, isLive: true, length: 0}));
    const audioPlayer = {stop: vi.fn(), pause: vi.fn()};
    Object.assign(player, {audioPlayer, status: STATUS.PLAYING});
    player.pause();
    expect(audioPlayer.stop).toHaveBeenCalledWith(true);
    expect((player as unknown as {audioPlayer: unknown}).audioPlayer).toBeNull();
  });
});

describe('radio', () => {
  const id = 'd28420a4-eccf-47a2-ace1-088c7e7cb7e0';
  const raw = (extra = {}) => ({stationuuid: id, name: ' Jazz  FM ', url: 'http://1.1.1.1/a.m3u', url_resolved: 'http://1.1.1.1/stream', favicon: 'https://logo.example/a.png', countrycode: 'US', tags: 'jazz,smooth', bitrate: 128, ...extra});

  it('lists stations without duplicates and falls back to another mirror', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce(new Response(JSON.stringify([raw(), raw({name: 'JAZZ FM'}), raw({url: 'ftp://x', url_resolved: ''}), raw({name: 'No logo', favicon: 'javascript:alert(1)'})])));
    const stations = await findStations({name: 'test-list', genre: 'Hip hop'});
    expect(stations.map(station => [station.name, station.logo])).toEqual([['Jazz FM', 'https://logo.example/a.png'], ['No logo', null]]);
    expect(String(fetcher.mock.calls[0][0])).toContain('tag=hip-hop');
    expect([...stationLogos]).toEqual(['https://logo.example/a.png']);
    fetcher.mockRestore();
  });

  it('turns a saved station into a live song, and refuses private addresses', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify([raw()])));
    expect(isRadioQuery(`radio:${id}`)).toBe(true);
    expect(await stationSong(`radio:${id}`)).toMatchObject({title: 'Jazz FM', artist: 'Radio · US', url: 'http://1.1.1.1/stream', isLive: true, source: MediaSource.HLS});
    const other = id.replace(/^d/, 'e');
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify([raw({stationuuid: other, url_resolved: 'http://192.168.1.1/'})])));
    await expect(stationSong(`radio:${other}`)).rejects.toThrow('private network');
    fetcher.mockRestore();
  });
});

describe('24/7 after a restart', () => {
  it('goes back to saved voice channels, and one bad server does not stop the rest', async () => {
    const {Collection} = await import('discord.js');
    const {prisma} = await import('../src/utils/db.js');
    const {rejoinStayChannels} = await import('../src/utils/voice-settings.js');
    const find = vi.spyOn(prisma.setting, 'findMany').mockResolvedValue([
      {guildId: 'gone', stayChannelId: 'x'}, {guildId: 'bad', stayChannelId: 'vc'}, {guildId: 'good', stayChannelId: 'vc'},
    ] as never);
    const guild = () => ({channels: {cache: new Collection([['vc', {id: 'vc', type: 2}]])}});
    const waitIn = vi.fn(async () => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await rejoinStayChannels({guilds: {cache: new Collection([['bad', guild()], ['good', guild()]])}} as never, {
      get: (id: string) => (id === 'good' ? {waitIn} : {waitIn: async () => {
        throw new Error('no permission');
      }}),
    } as never);
    expect(waitIn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    find.mockRestore();
  });
});
