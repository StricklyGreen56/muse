import 'reflect-metadata';
import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('../src/services/config.js', () => ({DATA_DIR: '/unused', default: class {}}));

import PlayerManager, {asListener} from '../src/managers/player.js';
import {extraTokens} from '../src/services/extra-bots.js';
import type Player from '../src/services/player.js';

const join = (player: Player, channelId: string | null) => Object.assign(player, {voiceConnection: channelId ? {joinConfig: {channelId}} : null});

describe('two bots, two voice channels', () => {
  let manager: PlayerManager;
  const canJoin = vi.fn((_guildId: string, _channelId: string) => true);
  const as = async <T>(channelId: string | null, run: () => T, messageId?: string) => asListener({guildId: 'g', channelId, messageId}, async () => run());
  const addHelper = () => manager.addVoiceAccount({group: 'bot-2', adapterFor: () => undefined, canJoin});

  beforeEach(() => {
    canJoin.mockReturnValue(true);
    manager = new PlayerManager({} as never, {} as never, {PLAYING_MESSAGE_UPDATE_INTERVAL_SECONDS: 5} as never);
  });

  it('uses one player everywhere when there is only one bot', async () => {
    const main = manager.get('g');
    join(main, 'a');
    expect(await as('b', () => manager.get('g', 'b'))).toBe(main);
    expect(manager.all('g')).toEqual([main]);
  });

  it('gives a second channel the free bot, and each listener their own player', async () => {
    addHelper();
    const first = await as('a', () => manager.get('g', 'a'));
    join(first, 'a');
    const second = await as('b', () => manager.get('g', 'b'));
    expect(second).not.toBe(first);
    expect([first.canStay, second.canStay]).toEqual([true, false]);
    join(second, 'b');
    expect(await as('a', () => manager.get('g'))).toBe(first);
    expect(await as('b', () => manager.get('g'))).toBe(second);
    expect(await as('c', () => manager.get('g', 'c'))).toBe(first); // Both busy: the main bot, as before.
    expect(await as(null, () => manager.get('g'))).toBe(first);
    expect(manager.get('other')).not.toBe(first);
  });

  it('keeps two channels that ask at the same moment apart, before either bot has joined', async () => {
    addHelper();
    const [a, b, again] = await Promise.all(['a', 'b', 'a'].map(async channel => as(channel, () => manager.get('g', channel))));
    expect(a).not.toBe(b);
    expect(again).toBe(a);
  });

  it('stays on the same player for a whole command, even if the bot leaves halfway', async () => {
    addHelper();
    const main = manager.get('g');
    join(main, 'a');
    const helper = await as('b', () => manager.get('g', 'b'));
    join(helper, 'b');
    await as('b', () => {
      expect(manager.get('g')).toBe(helper);
      join(helper, null);
      expect(manager.get('g')).toBe(helper);
    });
  });

  it('does not send the helper where it cannot go', async () => {
    addHelper();
    canJoin.mockReturnValue(false);
    const main = manager.get('g');
    join(main, 'a');
    expect(await as('b', () => manager.get('g', 'b'))).toBe(main);
  });

  it('finds the player whose card was clicked', async () => {
    addHelper();
    join(manager.get('g'), 'a');
    const helper = await as('b', () => manager.get('g', 'b'));
    join(helper, 'b');
    Object.assign(helper, {listeningSession: {snapshot: () => ({messageId: 'card-b'})}});
    expect(await as(null, () => manager.get('g'), 'card-b')).toBe(helper);
  });

  it('reads extra tokens and ignores a copy of the main one', () => {
    expect(extraTokens({DISCORD_TOKEN: 'main', DISCORD_TOKEN_2: ' two ', DISCORD_TOKEN_3: 'main', DISCORD_TOKEN_4: ''})).toEqual([{number: 2, token: 'two'}]);
  });
});
