import {describe, expect, it, vi} from 'vitest';
import {activeLine, findLyrics, lyricCandidates, parseLrc} from '../src/utils/lyrics.js';

describe('lyrics', () => {
  it('parses LRC timestamps, including several per line', () => {
    const lines = parseLrc('[ar:x]\n[00:05.20] first line\n[00:10.00][01:10.5] chorus line\n\n[00:20.75] third');
    expect(lines).toEqual([
      {time: 5.2, text: 'first line'},
      {time: 10, text: 'chorus line'},
      {time: 20.75, text: 'third'},
      {time: 70.5, text: 'chorus line'},
    ]);
    expect([0, 5.2, 9.9, 15, 75].map(t => activeLine(lines, t))).toEqual([-1, 0, 1, 1, 3]);
  });

  it('reads YouTube-style titles several ways', () => {
    expect(lyricCandidates('Passion Pit - Sleepyhead (Official Video)', 'PassionPitVEVO')).toEqual([
      {track: 'Passion Pit - Sleepyhead', artist: 'PassionPit'},
      {artist: 'Passion Pit', track: 'Sleepyhead'},
      {artist: 'PassionPit', track: 'Sleepyhead'},
    ]);
    expect(lyricCandidates('Low Key', '$uicideboy$ - Topic')).toEqual([{track: 'Low Key', artist: '$uicideboy$'}]);
    expect(lyricCandidates('Song (feat. Someone)', 'Artist')).toContainEqual({track: 'Song', artist: 'Artist'});
  });

  it('tries exact lookups, then search by closest length, and caches', async () => {
    const calls: string[] = [];
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      calls.push(url);
      expect((init.headers as Record<string, string>)['User-Agent']).toContain('StricklyMusic');
      if (url.includes('/get?')) return new Response('{}', {status: 404});
      return new Response(JSON.stringify([
        {duration: 400, syncedLyrics: '[00:01.00] wrong length'},
        {duration: 203, plainLyrics: 'plain only'},
        {duration: 199, syncedLyrics: '[00:01.00] right one'},
      ]));
    });
    const song = {key: 'Youtube|abc', title: 'Artist - Track (Lyric Video)', artist: 'Some Channel', duration: 201};
    const lyrics = await findLyrics(song, fetcher as never);
    expect(lyrics.synced).toEqual([{time: 1, text: 'right one'}]);
    expect(calls.filter(u => u.includes('/get?'))).toHaveLength(3);
    expect(calls.at(-1)).toContain('/search?q=');
    await findLyrics(song, fetcher as never);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('reports instrumentals and misses', async () => {
    const instrumental = await findLyrics({key: 'k2', title: 'Overture', artist: 'Halo - Topic', duration: 120},
      (async () => new Response(JSON.stringify({instrumental: true, plainLyrics: null, syncedLyrics: null}))) as never);
    expect(instrumental).toMatchObject({found: true, instrumental: true});
    const miss = await findLyrics({key: 'k3', title: 'Nothing', artist: 'Nobody', duration: 100},
      (async (url: string) => new Response(url.includes('/get?') ? '{}' : '[]', {status: url.includes('/get?') ? 404 : 200})) as never);
    expect(miss.found).toBe(false);
  });
});
