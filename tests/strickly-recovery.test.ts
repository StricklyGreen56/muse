import 'reflect-metadata';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Collection} from 'discord.js';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({settings: vi.fn()}));
vi.mock('../src/services/config.js', () => ({DATA_DIR: '/unused', default: class {}}));
vi.mock('../src/utils/get-guild-settings.js', () => ({getGuildSettings: mocks.settings}));

import PlayerManager from '../src/managers/player.js';
import Player, {MediaSource, STATUS, type QueuedSong} from '../src/services/player.js';
import QueueStore from '../src/services/queue-store.js';
import {repairYtDlpOnFailures, watchConnection} from '../src/services/health.js';
import {noteProblem} from '../src/services/problems.js';

const song = (url: string, extra: Partial<QueuedSong> = {}): QueuedSong => ({
  title: `Song ${url}`, artist: 'Artist', url, source: MediaSource.Youtube, length: 100, offset: 0,
  playlist: null, isLive: false, thumbnailUrl: null, addedInChannelId: 'text', requestedBy: 'user', ...extra,
});

describe('resuming after a restart', () => {
  let dir: string;
  const newManager = () => new PlayerManager({} as never, {} as never, {PLAYING_MESSAGE_UPDATE_INTERVAL_SECONDS: 5} as never);
  const ensureMessage = vi.fn(async () => 'link');
  const people = (count: number) => {
    const members = new Collection(Array.from({length: count}, (_, i) => [String(i), {id: String(i), user: {bot: false}}]));
    const channels = new Collection<string, unknown>([['vc', {id: 'vc', type: 2, members}], ['text', {id: 'text', isTextBased: () => true}]]);
    return {guilds: {cache: new Collection([['g', {id: 'g', channels: {cache: channels}}]])}} as never;
  };

  const playing = (manager: PlayerManager) => {
    const player = manager.get('g');
    ['played', 'current', 'next'].forEach(url => player.add(song(url)));
    Object.assign(player, {queuePosition: 1, positionInSeconds: 42, status: STATUS.PLAYING, voiceConnection: {joinConfig: {channelId: 'vc'}}, loopCurrentQueue: true});
    player.setVolume(60);
    return player;
  };

  const connecting = (player: Player) => {
    vi.spyOn(player, 'connect').mockImplementation(async channel => {
      Object.assign(player, {voiceConnection: {joinConfig: {channelId: channel.id}}});
    });
    return vi.spyOn(player, 'play').mockResolvedValue(undefined);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'queue-'));
    mocks.settings.mockResolvedValue({stayInVoice: false});
    ensureMessage.mockClear();
  });

  it('continues the song where it was, with the queue, volume and loop', async () => {
    const before = newManager();
    await playing(before).setEffects({preset: 'bass'}).catch(() => undefined);
    Object.assign(before.get('g'), {status: STATUS.PLAYING, positionInSeconds: 42});
    await new QueueStore(dir, before).save();

    const after = newManager();
    const player = after.get('g');
    const play = connecting(player);
    expect(await new QueueStore(dir, after).restore(people(2), {ensureMessage})).toBe(1);
    expect(player.getCurrent()?.url).toBe('current');
    expect(player.getQueue().map(({url}) => url)).toEqual(['next']);
    expect([player.getPosition(), player.getVolume(), player.loopCurrentQueue, player.effects.preset]).toEqual([42, 60, true, 'bass']);
    expect(play).toHaveBeenCalledOnce();
    expect(ensureMessage).toHaveBeenCalledOnce();
  });

  it('leaves an empty channel alone, or waits there in 24/7 mode', async () => {
    const before = newManager();
    playing(before);
    await new QueueStore(dir, before).save();
    const gone = newManager();
    expect(await new QueueStore(dir, gone).restore(people(0), {ensureMessage})).toBe(0);

    mocks.settings.mockResolvedValue({stayInVoice: true});
    const after = newManager();
    const play = connecting(after.get('g'));
    expect(await new QueueStore(dir, after).restore(people(0), {ensureMessage})).toBe(1);
    expect(play).not.toHaveBeenCalled();
    await after.get('g').setRoomEmpty(false);
    expect(play).toHaveBeenCalledOnce();
  });

  it('forgets the queue after a stop, and ignores old or broken files', async () => {
    const manager = newManager();
    const store = new QueueStore(dir, manager);
    const player = playing(manager);
    await store.save();
    Object.assign(player, {voiceConnection: null});
    await store.save();
    const file = path.join(dir, 'queues.json');
    const saved = JSON.parse(readFileSync(file, 'utf8')) as {players: unknown[]};
    expect(saved.players).toEqual([]);

    writeFileSync(file, '{"savedAt": 1, "players": [{}]}');
    expect(await store.restore(people(1), {ensureMessage})).toBe(0);
    writeFileSync(file, '{"savedAt');
    expect(await store.restore(people(1), {ensureMessage})).toBe(0);
  });
});

describe('self-repair', () => {
  it('restarts only after ten minutes without Discord', () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const exit = vi.fn();
      let ready = false;
      watchConnection({isReady: () => ready} as never, {exit});
      vi.advanceTimersByTime(9 * 60_000);
      ready = true;
      vi.advanceTimersByTime(60_000);
      ready = false;
      vi.advanceTimersByTime(9 * 60_000);
      expect(exit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(3 * 60_000);
      expect(exit).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      vi.useRealTimers();
      error.mockRestore();
    }
  });

  it('updates yt-dlp once when songs start failing, not for every failure', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const update = vi.fn(async () => ({beforeVersion: '1', afterVersion: '2', updated: true, skipped: false, updateSucceeded: true}));
    repairYtDlpOnFailures({update});
    noteProblem('g', 'a', 'x');
    noteProblem('g', 'b', 'x');
    expect(update).not.toHaveBeenCalled();
    for (let i = 0; i < 5; i++) {
      noteProblem('g', String(i), 'x');
    }

    expect(update).toHaveBeenCalledOnce();
    await Promise.resolve();
    log.mockRestore();
  });
});
