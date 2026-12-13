import {describe, expect, it, vi} from 'vitest';

vi.mock('../src/utils/db.js', () => ({prisma: {}}));
vi.mock('../src/utils/get-guild-settings.js', () => ({getGuildSettings: async () => ({})}));
vi.mock('../src/inversify.config.js', () => ({default: {}}));

const {aggregateSongs, computeStats, songToQuery, matchesSearch, periodStart} = await import('../src/utils/history.js');
const {resolvePositions, duplicatePositions} = await import('../src/commands/remove.js');
const {rankSearchHits} = await import('../src/services/youtube-api.js');

const NOW = Date.now();
const entry = (url: string, title: string, minutesAgo: number, extra: Record<string, unknown> = {}) => ({
  title, artist: 'Artist', url, source: 'Youtube', length: 180, requestedBy: 'u1',
  startedAt: new Date(NOW - minutesAgo * 60_000), endedAt: new Date(NOW - minutesAgo * 60_000 + 120_000),
  status: 'completed', sessionId: 's1', ...extra,
});

describe('history', () => {
  const entries = [
    entry('aaaaaaaaaaa', 'Song A', 1),
    entry('bbbbbbbbbbb', 'Song B', 5, {status: 'skipped', requestedBy: 'u2'}),
    entry('aaaaaaaaaaa', 'Song A', 10),
    entry('aaaaaaaaaaa', 'Song A', 20, {sessionId: 's2'}),
    entry('ccccccccccc', 'Another', 30),
  ];

  it('groups plays per song and sorts', () => {
    const recent = aggregateSongs(entries, 'recent');
    expect(recent.map(s => s.title)).toEqual(['Song A', 'Song B', 'Another']);
    expect(recent[0].plays).toBe(3);
    expect(aggregateSongs(entries, 'top')[0].title).toBe('Song A');
    expect(aggregateSongs(entries, 'skipped').map(s => s.title)).toEqual(['Song B']);
    expect(aggregateSongs(entries, 'az').map(s => s.title)).toEqual(['Another', 'Song A', 'Song B']);
    expect(aggregateSongs(entries, 'order').map(s => s.title)).toEqual(['Another', 'Song A', 'Song B']);
  });

  it('computes stats', () => {
    const stats = computeStats(entries);
    expect(stats.plays).toBe(5);
    expect(stats.uniqueSongs).toBe(3);
    expect(stats.skips).toBe(1);
    expect(stats.sessions).toBe(2);
    expect(stats.secondsListened).toBe(600);
    expect(stats.topRequesters[0]).toEqual({userId: 'u1', plays: 4});
  });

  it('builds playable queries and searches', () => {
    expect(songToQuery({source: 'Youtube', url: 'aaaaaaaaaaa'})).toBe('https://www.youtube.com/watch?v=aaaaaaaaaaa');
    expect(songToQuery({source: 'SoundCloud', url: 'https://soundcloud.com/x/y'})).toBe('https://soundcloud.com/x/y');
    expect(matchesSearch({title: 'Lust', artist: 'Lil Skies'}, 'skies lust')).toBe(true);
    expect(matchesSearch({title: 'Lust', artist: 'Lil Skies'}, 'drake')).toBe(false);
    expect(periodStart('all')).toBeUndefined();
  });
});

describe('remove', () => {
  const q = (url: string) => ({url, offset: 0, title: url} as any);
  it('re-finds songs after the queue shifted', () => {
    const queue = [q('x'), q('a'), q('b'), q('c')];
    // panel showed a at 1, c at 3; then x was added in front
    expect(resolvePositions(queue, [{position: 1, url: 'a', offset: 0, title: ''}, {position: 3, url: 'c', offset: 0, title: ''}])).toEqual([4, 2]);
  });
  it('finds duplicates keeping the first', () => {
    expect(duplicatePositions([q('a'), q('b'), q('a'), q('a'), q('b')])).toEqual([5, 4, 3]);
  });
});

describe('spotify ranking', () => {
  it('prefers official audio, skips lyric/slowed versions', () => {
    const hits = [
      {id: '1', title: 'Lust (Lyrics)', channel: 'Lyric Hub'},
      {id: '2', title: 'Lust slowed + reverb', channel: 'x'},
      {id: '3', title: 'Lust', channel: 'Lil Skies - Topic'},
    ];
    expect(rankSearchHits(hits, 'Lust Lil Skies')).toEqual(['3', '1', '2']);
    expect(rankSearchHits(hits)).toEqual(['1', '2', '3']);
    expect(rankSearchHits([{id: '1', title: 'Song (Remix)'}, {id: '2', title: 'Song'}], 'Song Remix Artist')).toEqual(['1', '2']);
  });
});

describe('unedited versions', () => {
  it('pushes clean / radio edits to the bottom for every search', () => {
    const hits = [
      {id: '1', title: 'Lust (Clean)', channel: 'x'},
      {id: '2', title: 'Lust - Radio Edit', channel: 'x'},
      {id: '3', title: 'Lust', channel: 'Lil Skies - Topic'},
      {id: '4', title: 'Lust (Explicit)', channel: 'y'},
    ];
    expect(rankSearchHits(hits, undefined, 'lust lil skies')).toEqual(['4', '3', '1', '2']);
    expect(rankSearchHits(hits, 'Lust Lil Skies')[0]).toBe('3');
    expect(rankSearchHits(hits, 'Lust Lil Skies').slice(-2)).toEqual(['1', '2']);
    // asking for the clean version by name still gets it
    expect(rankSearchHits(hits, undefined, 'lust clean')[0]).toBe('1');
    // songs that are just called "Clean" aren't punished, and "unedited" isn't "edited"
    expect(rankSearchHits([{id: 'a', title: 'Song (Edited)'}, {id: 'b', title: 'Song (Unedited)'}], undefined, 'song')).toEqual(['b', 'a']);
    expect(rankSearchHits([{id: 'a', title: 'Clean'}, {id: 'b', title: 'Other'}], undefined, 'clean taylor swift')).toEqual(['a', 'b']);
  });
});
