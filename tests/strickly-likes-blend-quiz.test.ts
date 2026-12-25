import 'reflect-metadata';
import {EventEmitter} from 'node:events';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const db = vi.hoisted(() => ({ratings: [] as any[]}));
vi.mock('../src/inversify.config.js', () => ({default: {get: vi.fn()}}));
vi.mock('../src/utils/get-guild-settings.js', () => ({getGuildSettings: async () => ({autoplay: true, stayInVoice: false, secondsToWaitAfterQueueEmpties: 30})}));
vi.mock('../src/utils/db.js', () => ({prisma: {songRating: {
  findMany: async ({where}: any) => db.ratings.filter(rating => Object.entries(where).every(([key, value]) => rating[key] === value)),
  deleteMany: async ({where}: any) => {
    db.ratings = db.ratings.filter(rating => !Object.entries(where).every(([key, value]) => rating[key] === value));
  },
  upsert: async ({create, where: {guildId_userId_songKey: id}}: any) => {
    db.ratings = [...db.ratings.filter(rating => rating.userId !== id.userId || rating.songKey !== id.songKey || rating.guildId !== id.guildId), create];
  },
}}}));

import Like from '../src/commands/like.js';
import {buildQuizMessage, type QuizView} from '../src/commands/quiz.js';
import {pickForGroup} from '../src/services/autoplay.js';
import Player, {MediaSource, STATUS} from '../src/services/player.js';
import QuizGame, {ANSWER_SECONDS, buildQuestions, REVEAL_SECONDS} from '../src/services/quiz.js';
import {makeBlend} from '../src/utils/blend.js';
import {likeCount, rateButtonId, songRatings} from '../src/utils/ratings.js';
import {songIdentity} from '../src/utils/song-identity.js';
import {buildTaste} from '../src/utils/taste.js';

const NOW = Date.now();
const play = (title: string, artist: string, requestedBy: string, status = 'completed', daysAgo = 1) => ({
  title, artist, requestedBy, status, url: title.padEnd(11, '_').slice(0, 11).replace(/ /g, '_'), source: 'Youtube', length: 200, startedAt: new Date(NOW - (daysAgo * 86_400_000)),
});
const hit = (title: string, channel: string) => ({id: title.padEnd(11, '_'), title, channel, length: 200});
const rated = (title: string, artist: string, userId: string, value: number) => ({title, artist, url: 'x', source: 'Youtube', length: 200, userId, value});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.ratings = [];
});

describe('song identity', () => {
  it('is the same for every upload of a song', () => {
    const key = songIdentity({title: 'Nights', artist: 'Frank Ocean - Topic'});
    expect(songIdentity({title: 'Frank Ocean - Nights (Official Video)', artist: 'Blonded'})).toBe(key);
    expect(songIdentity({title: 'Nights', artist: 'Frank Ocean'})).toBe(key);
    expect(songIdentity({title: 'Ivy', artist: 'Frank Ocean'})).not.toBe(key);
  });
});

describe('autoplay that learns', () => {
  const last = [{title: 'Seed', artist: 'Someone', url: 'seed'}] as never;
  const best = () => 0; // Always a new song, and the top one

  it('prefers artists the people in the room play', () => {
    const history = [1, 2, 3].map(n => play(`Song ${n}`, 'Tame Impala', 'u1'));
    const radio = [hit('Unknown Tune', 'Nobody'), hit('Elephant', 'Tame Impala')];
    expect(pickForGroup([radio], last, buildTaste(['u1'], history, []), best)?.title).toBe('Elephant');
    // Not when the fan isn't listening
    expect(pickForGroup([radio], last, buildTaste(['u2'], history, []), best)?.title).toBe('Unknown Tune');
  });

  it('leaves out songs a listener disliked and songs people keep skipping', () => {
    const history = [play('Skip Me', 'A', 'u1', 'skipped'), play('Skip Me', 'A', 'u2', 'skipped')];
    const radio = [hit('Skip Me', 'A'), hit('Hated', 'B'), hit('Fine', 'C')];
    const ratings = [rated('Hated', 'B', 'u2', -1)];
    expect(pickForGroup([radio], last, buildTaste(['u1', 'u2'], history, ratings), best)?.title).toBe('Fine');
    expect(pickForGroup([radio], last, buildTaste(['u1'], history, ratings), best)?.title).toBe('Hated');
  });

  it('mixes songs played before with new ones', () => {
    const taste = buildTaste(['u1'], [play('Old Favorite', 'A', 'u1')], []);
    const radio = [hit('Old Favorite', 'A'), hit('Brand New', 'B')];
    expect(pickForGroup([radio], last, taste, () => 0.1)?.title).toBe('Brand New');
    expect(pickForGroup([radio], last, taste, () => 0.9)?.title).toBe('Old Favorite');
  });
});

describe('thumbs on the card', () => {
  const setup = () => {
    const song = {title: 'Nights', artist: 'Frank Ocean', url: 'aaaaaaaaaaa', source: MediaSource.Youtube, length: 300, isLive: false};
    const player: any = {guildId: 'g', getCurrent: () => song, forgetAutoplayPick: vi.fn(), refreshPlayingMessage: vi.fn(), listeningSession: {snapshot: () => ({entries: [{...song, title: 'Ivy', source: 'Youtube'}]})}};
    const press = async (id: string, userId = 'u1') => {
      const interaction: any = {customId: id, guild: {id: 'g'}, user: {id: userId}, deferReply: vi.fn(), editReply: vi.fn()};
      await new Like({get: () => player} as never).handleComponentInteraction(interaction);
      return interaction.editReply.mock.calls[0][0] as string;
    };

    return {song, player, press};
  };

  it('likes, changes to a dislike, and takes it back', async () => {
    const {song, player, press} = setup();
    expect(await press(rateButtonId('up', song))).toContain('You like **Nights**');
    await press(rateButtonId('up', song), 'u2');
    expect(likeCount('g', song)).toBe(2);
    expect(await press(rateButtonId('down', song))).toContain('won\'t pick **Nights**');
    expect(await songRatings('g', song, 'u1')).toEqual({likes: 1, mine: -1});
    expect(await press(rateButtonId('down', song))).toContain('Took back');
    expect(await songRatings('g', song, 'u1')).toEqual({likes: 1, mine: 0});
    expect(player.forgetAutoplayPick).toHaveBeenCalledTimes(4);
  });

  it('rates the song the button was made for, even when the next one just started', async () => {
    const {press} = setup();
    expect(await press(rateButtonId('up', {title: 'Ivy', artist: 'Frank Ocean'}))).toContain('**Ivy**');
    await expect(press(rateButtonId('up', {title: 'Gone', artist: 'Who'}))).rejects.toThrow('isn\'t playing');
  });
});

describe('blend', () => {
  it('scores how alike people are and mixes shared songs with introductions', () => {
    const shared = ['One', 'Two', 'Three'].flatMap(title => [play(title, 'Same Band', 'u1'), play(title, 'Same Band', 'u2')]);
    const own = [play('Mine', 'Solo A', 'u1'), play('Yours', 'Solo B', 'u2'), play('Awful', 'Solo A', 'u1')];
    const blend = makeBlend(['u1', 'u2'], [...shared, ...own], [rated('Awful', 'Solo A', 'u2', -1)], NOW);
    expect(blend.match).toBeGreaterThan(80);
    expect(blend.topArtist).toBe('Same Band');
    expect(blend.shared).toBe(3);
    expect(blend.songs.find(song => song.title === 'Mine')?.people).toEqual(['u1']);
    expect(blend.songs.find(song => song.title === 'Yours')?.people).toEqual(['u2']);
    expect(blend.songs.some(song => song.title === 'Awful')).toBe(false);
  });

  it('gives strangers a zero and still makes a playlist', () => {
    const blend = makeBlend(['u1', 'u2'], [play('A', 'X', 'u1'), play('B', 'Y', 'u2')], [], NOW);
    expect(blend).toMatchObject({match: 0, shared: 0, topArtist: null});
    expect(blend.songs).toHaveLength(2);
  });
});

describe('music quiz', () => {
  const history = Array.from({length: 12}, (_, n) => [play(`Song ${n}`, `Artist ${n}`, 'u1'), play(`Song ${n}`, `Artist ${n}`, 'u1'), play(`Song ${n}`, `Artist ${n}`, 'u2')]).flat();
  const nameOf = (id: string) => ({u1: 'Green', u2: 'Pops'}[id]);

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('asks about different songs, with a bonus round about who plays one the most', () => {
    const questions = buildQuestions(history, 5, nameOf);
    expect(new Set(questions.map(question => question.song.url)).size).toBe(questions.length);
    expect(questions.map(question => question.kind).slice(0, 4)).toEqual(['song', 'song', 'song', 'fan']);
    expect(questions[3].choices[questions[3].answer]).toBe('Green');
    for (const question of questions.filter(({kind}) => kind === 'song')) {
      expect(new Set(question.choices).size).toBe(4);
      expect(question.choices[question.answer]).toBe(question.reveal);
      expect(question.start).toBeLessThan(170);
    }

    expect(() => buildQuestions(history.slice(0, 6), 5, nameOf)).toThrow('at least 8');
  });

  const setup = (rounds = 2, listeners = ['u1', 'u2']) => {
    const release = vi.fn(async () => undefined);
    let taken: () => void = () => undefined;
    const player = {
      hold: vi.fn(async (onTaken: () => void) => {
        taken = onTaken;
        return {connection: {subscribe: vi.fn()}, release};
      }),
      openClip: vi.fn(async () => ({})),
      closeClip: vi.fn(),
    };
    const audio = Object.assign(new EventEmitter(), {play: vi.fn(), stop: vi.fn()});
    const game = new QuizGame(player as never, buildQuestions(history, rounds, nameOf), rounds, () => listeners, vi.fn(), audio as never);
    return {game, player, audio, release, taken: () => {
      taken();
    }, done: game.run()};
  };

  it('gives the first right answer the most points and lets the music go on', async () => {
    const {game, player, audio, release, done} = setup();
    await vi.advanceTimersByTimeAsync(0);
    const {answer} = game.question!;
    game.answer('u2', 1, answer);
    expect(() => {
      game.answer('u2', 1, 0);
    }).toThrow('already picked');
    expect(() => {
      game.answer('stranger', 1, 0);
    }).toThrow('join my voice channel');
    game.answer('u1', 1, answer);
    await vi.advanceTimersByTimeAsync(0);
    expect(game.phase).toBe('reveal'); // Everyone answered, no need to wait
    expect(game.ranking).toEqual([{userId: 'u2', points: 3}, {userId: 'u1', points: 2}]);
    await vi.advanceTimersByTimeAsync(REVEAL_SECONDS * 1000);
    expect(game).toMatchObject({phase: 'asking', round: 2});
    expect(() => {
      game.answer('u1', 1, 0);
    }).toThrow('too late');
    await vi.advanceTimersByTimeAsync((ANSWER_SECONDS + REVEAL_SECONDS) * 1000);
    await done;
    expect(game.phase).toBe('over');
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(player.closeClip).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledOnce();
  });

  it('skips songs that will not load', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const {game, player, done} = setup();
    player.openClip.mockRejectedValueOnce(new Error('blocked'));
    await vi.advanceTimersByTimeAsync(0);
    expect(game).toMatchObject({phase: 'asking', round: 1});
    game.stop('');
    await done;
    player.openClip.mockRejectedValue(new Error('blocked'));
    const second = new QuizGame(player as never, buildQuestions(history, 2, nameOf), 2, () => ['u1'], vi.fn(), Object.assign(new EventEmitter(), {play: vi.fn(), stop: vi.fn()}) as never);
    await second.run();
    expect(second.endReason).toContain('wouldn\'t load');
  });

  it('stops when nobody answers, when it is stopped, and when the bot leaves, closing every clip', async () => {
    const quiet = setup(10);
    await vi.advanceTimersByTimeAsync(5 * (ANSWER_SECONDS + REVEAL_SECONDS) * 1000);
    await quiet.done;
    expect(quiet.game).toMatchObject({round: 3, endReason: 'Nobody was answering.'});
    for (const end of [(quiz: ReturnType<typeof setup>) => {
      quiz.game.stop('Green stopped it.');
    }, (quiz: ReturnType<typeof setup>) => {
      quiz.taken();
    }]) {
      const quiz = setup(5);
      await vi.advanceTimersByTimeAsync(1000);
      end(quiz);
      await quiz.done;
      await vi.advanceTimersByTimeAsync(0);
      expect(quiz.game.isOver).toBe(true);
      expect(quiz.player.closeClip).toHaveBeenCalledTimes(quiz.player.openClip.mock.calls.length);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('fits in a Discord message and only gives the answer away afterwards', () => {
    const view: QuizView = {id: 1, phase: 'asking', round: 1, rounds: 5, prompt: 'What song is this?', choices: ['A', 'B', 'C', 'D'], answer: null, reveal: null, mine: null, answered: ['Pops_x'], deadline: NOW, secondsLeft: 9, scores: [], endReason: ''};
    const asking = buildQuizMessage(view);
    expect(asking.components).toHaveLength(5);
    expect(new Set(asking.components.slice(0, 4).map(row => row.components[0].style)).size).toBe(1);
    expect(asking.embeds[0].data.description).toContain('Locked in: Pops\\_x');
    const reveal = buildQuizMessage({...view, phase: 'reveal', answer: 2, reveal: 'C', scores: [{name: 'Green', points: 3, gained: 3}]});
    expect(reveal.components.slice(0, 4).map(row => row.components[0].disabled)).toEqual([true, true, true, true]);
    expect(reveal.embeds[0].data.description).toContain('Green +3');
    expect(buildQuizMessage({...view, phase: 'over', scores: [{name: 'A', points: 3, gained: 0}, {name: 'B', points: 3, gained: 0}]}).embeds[0].data.description).toContain('A and B tied with 3 points');
  });
});

describe('lending the voice connection to the quiz', () => {
  const setup = () => {
    const player: any = new Player({} as never, 'g');
    player.add({title: 'Track', artist: 'A', url: 'aaaaaaaaaaa', source: MediaSource.Youtube, length: 100, offset: 0, playlist: null, isLive: false, thumbnailUrl: null, addedInChannelId: 't', requestedBy: 'u'});
    const connection = {state: {status: 'ready'}, subscribe: vi.fn(), destroy: vi.fn()};
    player.ensureVoiceConnectionReady = vi.fn(async () => connection);
    player.voiceConnection = connection;
    player.currentChannel = {members: [{user: {bot: false}}]};
    player.status = STATUS.PLAYING;
    player.pause = vi.fn(() => {
      player.status = STATUS.PAUSED;
    });
    return player;
  };

  it('pauses the music, ignores play meanwhile, and goes on afterwards', async () => {
    const player = setup();
    const {release} = await player.hold(vi.fn());
    expect(player.isOnHold).toBe(true);
    expect(player.pause).toHaveBeenCalledOnce();
    await player.play();
    expect(player.status).toBe(STATUS.PAUSED);
    await expect(player.hold(vi.fn())).rejects.toThrow('already on');
    player.play = vi.fn(async () => undefined);
    await release();
    expect(player.isOnHold).toBe(false);
    expect(player.play).toHaveBeenCalledOnce();
  });

  it('leaves paused music paused', async () => {
    const player = setup();
    player.status = STATUS.PAUSED;
    const {release} = await player.hold(vi.fn());
    player.play = vi.fn();
    await release();
    expect(player.play).not.toHaveBeenCalled();
  });

  it('tells the quiz when the bot leaves', async () => {
    const player = setup();
    const onTaken = vi.fn();
    const {release} = await player.hold(onTaken);
    player.disconnect();
    expect(onTaken).toHaveBeenCalledOnce();
    player.play = vi.fn();
    await release();
    expect(player.play).not.toHaveBeenCalled();
  });
});
