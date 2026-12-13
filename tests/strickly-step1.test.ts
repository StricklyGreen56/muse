import {Collection} from 'discord.js';
import {describe, expect, it, vi} from 'vitest';

vi.mock('../src/utils/db.js', () => ({prisma: {}}));
vi.mock('../src/inversify.config.js', () => ({default: {}}));

const {computeWrapped, cleanArtist} = await import('../src/utils/history.js');
const {buildWrappedSlides} = await import('../src/commands/wrapped.js');
const {default: VoteSkip, votesNeeded} = await import('../src/commands/voteskip.js');
const {cleanSongQuery} = await import('../src/services/youtube-api.js');

const at = (iso: string) => new Date(iso);
const entry = (url: string, title: string, iso: string, extra: Record<string, unknown> = {}) => ({
  title, artist: 'Lil Skies - Topic', url, source: 'Youtube', length: 200, requestedBy: 'u1',
  startedAt: at(iso), endedAt: new Date(at(iso).getTime() + 150_000), status: 'completed', sessionId: 's1', ...extra,
});

describe('vote skip', () => {
  it('needs a majority of listeners', () => {
    expect([1, 2, 3, 4, 5].map(votesNeeded)).toEqual([1, 1, 2, 2, 3]);
    expect(votesNeeded(0)).toBe(1);
  });

  const setup = (listeners: string[], requestedBy = 'owner') => {
    const current = {title: 'Song', requestedBy, url: 'x', offset: 0};
    const player = {
      getCurrent: vi.fn(() => current),
      voiceConnection: {joinConfig: {channelId: 'vc'}},
      forward: vi.fn(async () => undefined),
      stop: vi.fn(),
    };
    const members = new Collection(listeners.map(id => [id, {id, user: {bot: id === 'bot'}}]));
    const guild = {
      id: 'g', members: {cache: new Map()},
      channels: {cache: new Map([['vc', {members}]])},
    };
    return {vote: new VoteSkip({get: () => player} as never), player, guild};
  };

  it('skips once half the room votes, ignores double votes, and lets you skip your own song', async () => {
    const {vote, player, guild} = setup(['a', 'b', 'c', 'd', 'bot']);
    expect(await vote.vote(guild as never, 'a')).toContain('1/2');
    expect(await vote.vote(guild as never, 'a')).toContain('already voted');
    expect(player.forward).not.toHaveBeenCalled();
    expect(await vote.vote(guild as never, 'b')).toContain('vote passed (2/2)');
    expect(player.forward).toHaveBeenCalledTimes(1);

    const own = setup(['a', 'b', 'c'], 'a');
    expect(await own.vote.vote(own.guild as never, 'a')).toContain('skipped their own song');
    expect(own.player.forward).toHaveBeenCalledTimes(1);
  });

  it('only counts people in the bot\'s voice channel', async () => {
    const {vote, guild} = setup(['a']);
    await expect(vote.vote(guild as never, 'stranger')).rejects.toThrow('voice channel');
  });
});

describe('wrong version search text', () => {
  it('strips upload noise and Topic channels', () => {
    expect(cleanSongQuery('Passion Pit - Sleepyhead (Official Video)', 'Passion Pit')).toBe('Passion Pit - Sleepyhead');
    expect(cleanSongQuery('Free Bird (Extended Music Version)', 'Lynyrd Skynyrd - Topic')).toBe('Free Bird (Extended Music Version) Lynyrd Skynyrd');
    expect(cleanSongQuery('Lust [Lyrics]', 'Lyric Hub')).toBe('Lust Lyric Hub');
    expect(cleanArtist('ArtistVEVO')).toBe('Artist');
  });
});

describe('wrapped', () => {
  const entries = [
    entry('a', 'Lust', '2026-03-01T20:00:00Z'),
    entry('a', 'Lust', '2026-03-01T21:00:00Z'),
    entry('a', 'Lust', '2026-03-01T22:00:00Z'),
    entry('b', 'Sleepyhead', '2026-03-02T20:00:00Z', {artist: 'Passion Pit', requestedBy: 'u2', status: 'skipped', sessionId: 's2'}),
    entry('b', 'Sleepyhead', '2026-05-02T20:00:00Z', {artist: 'Passion Pit', requestedBy: 'u2', status: 'skipped', sessionId: 's2'}),
    ...Array.from({length: 4}, (_, i) => entry(`c${i}`, `Other ${i}`, `2026-06-0${i + 1}T20:00:00Z`, {requestedBy: 'u2', sessionId: 's3'})),
    entry('old', 'Last Year', '2025-07-01T20:00:00Z'),
  ];

  it('summarizes only the chosen year', () => {
    const data = computeWrapped(entries as never, 2026);
    expect(data.stats.plays).toBe(9);
    expect(data.topSongs[0].title).toBe('Lust');
    expect(data.topArtists[0]).toEqual({artist: 'Lil Skies', plays: 7});
    expect(data.topDjs[0]).toEqual({userId: 'u2', plays: 6});
    expect(data.mostSkipped?.title).toBe('Sleepyhead');
    expect(data.mostSkippedDj?.userId).toBe('u2');
    expect(data.firstSong?.title).toBe('Lust');
    expect(data.repeat).toMatchObject({plays: 3});
    expect(data.repeat?.song.title).toBe('Lust');
    expect(computeWrapped(entries as never, 2025).stats.plays).toBe(1);
  });

  it('builds slides within Discord limits, server and personal', () => {
    const data = computeWrapped(entries as never, 2026);
    for (const personal of [false, true]) {
      const slides = buildWrappedSlides(data, 'SEAF', personal);
      expect(slides.length).toBeGreaterThanOrEqual(6);
      for (const slide of slides) {
        const json = slide.toJSON();
        expect(json.title!.length).toBeLessThanOrEqual(256);
        expect(json.description!.length).toBeLessThanOrEqual(4096);
        expect(json.description).not.toContain('undefined');
      }

      const text = slides.map(s => s.toJSON().description).join('\n');
      expect(text.includes('Top DJ')).toBe(!personal);
    }
  });
});
