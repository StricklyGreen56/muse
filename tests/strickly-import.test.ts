import {describe, expect, it, vi} from 'vitest';

vi.mock('../src/inversify.config.js', () => ({default: {}}));
vi.mock('../src/utils/db.js', () => ({prisma: {}}));

const {parseSpotifyEmbed, default: SpotifyAPI} = await import('../src/services/spotify-api.js');

const page = (data: unknown) => `<html><head></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`;

describe('spotify embed fallback', () => {
  it('reads track lists from the embed page in either shape', () => {
    const a = parseSpotifyEmbed(page({props: {pageProps: {state: {data: {entity: {name: 'Raid Mix', trackList: [
      {title: 'Lust', subtitle: 'Lil Skies'},
      {title: 'Sleepyhead', subtitle: 'Passion Pit, Someone Else'},
      {title: '', subtitle: 'skip me'},
    ]}}}}}}));
    expect(a).toEqual({title: 'Raid Mix', tracks: [{name: 'Lust', artist: 'Lil Skies'}, {name: 'Sleepyhead', artist: 'Passion Pit'}]});

    const b = parseSpotifyEmbed(page({x: {y: [{deep: {title: 'Album', trackList: [{name: 'Free Bird', artists: [{name: 'Lynyrd Skynyrd'}]}]}}]}}));
    expect(b?.tracks).toEqual([{name: 'Free Bird', artist: 'Lynyrd Skynyrd'}]);

    expect(parseSpotifyEmbed('<html>no data</html>')).toBeNull();
    expect(parseSpotifyEmbed(page({nothing: true}))).toBeNull();
  });

  it('falls back to the embed page when Spotify\'s API refuses a playlist', async () => {
    const refused = Object.assign(new Error('Forbidden'), {statusCode: 403});
    const api = new SpotifyAPI({spotify: {getPlaylist: async () => { throw refused; }, getPlaylistTracks: async () => { throw refused; }}} as never);
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string) => {
      expect(url).toBe('https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M');
      return new Response(page({entity: {name: "Friend's Mix", trackList: [{title: 'Lust', subtitle: 'Lil Skies'}]}}));
    }) as never;
    try {
      const [tracks, playlist] = await api.getPlaylist('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc', 50);
      expect(tracks).toEqual([{name: 'Lust', artist: 'Lil Skies'}]);
      expect(playlist.title).toBe("Friend's Mix");

      // embed also fails -> the original Spotify error comes through
      globalThis.fetch = vi.fn(async () => new Response('nope', {status: 404})) as never;
      await expect(api.getPlaylist('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M', 50)).rejects.toBe(refused);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
