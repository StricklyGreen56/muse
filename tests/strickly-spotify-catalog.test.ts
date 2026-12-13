import {describe, expect, it, vi} from 'vitest';
import SpotifyCatalog, {sameName} from '../src/services/spotify-catalog.js';
import {parseSpotifyEmbed} from '../src/services/spotify-api.js';

const img = (w: number) => ({url: `https://i.scdn.co/image/${w}`, width: w, height: w});
const album = (id: string, name: string, type: string, date: string, total = 10) => ({id, name, album_type: type, release_date: date, total_tracks: total, artists: [{id: 'art1', name: 'Static Pines'}], images: [img(640), img(300), img(64)]});
const track = (id: string, name: string, n = 1) => ({id, name, track_number: n, duration_ms: 150_500, explicit: n % 2 === 1, artists: [{id: 'art1', name: 'Static Pines'}, {id: 'art2', name: 'Kid Comet'}], album: album('alb1', 'Northern Lights', 'album', '2025-01-01')});

const makeClient = () => ({
  search: vi.fn(async (q: string, types: string[]) => ({body: types.includes('track')
    ? {tracks: {items: [track('s1', 'Neon Harbor'), track('s2', 'neon harbor'), {...track('s3', 'Not Theirs'), artists: [{id: 'other', name: 'Someone'}]}]}}
    : {artists: {items: [{id: 'x', name: 'Static Pines Jr', images: []}, {id: 'art1', name: 'Static Pines', images: [img(320)], genres: ['phonk']}]}, albums: {items: [album('a1', 'Northern Lights', 'album', '2025')]}}})),
  getArtist: vi.fn(async () => ({body: {id: 'art1', name: 'Static Pines', images: [img(640), img(320)], genres: ['phonk', 'trap', 'emo rap', 'extra']}})),
  getArtistAlbums: vi.fn(async () => ({body: {next: null, items: [
    album('a1', 'Old Album', 'album', '2019'), album('a2', 'New Album', 'album', '2024'), album('a2b', 'New Album', 'album', '2024'),
    album('s1', 'One Song', 'single', '2025', 1), album('e1', 'Five Songs', 'single', '2023', 5), album('c1', 'Best Of', 'compilation', '2020'),
  ]}})),
  getAlbum: vi.fn(async () => ({body: {...album('a2', 'New Album', 'album', '2024-05-01', 3), label: 'Indie', tracks: {next: null, items: [track('t1', 'One', 1), track('t2', 'Two', 2), track('t3', 'Three', 3)]}}})),
  getAlbumTracks: vi.fn(),
  getTrack: vi.fn(async (id: string) => ({body: track(id, `Song ${id}`)})),
});

describe('Spotify catalog for the dashboard', () => {
  it('matches artist names loosely', () => {
    expect(sameName('$uicideboy$', 'suicideboys')).toBe(true);
    expect(sameName('Juniper & Co', 'juniper and co')).toBe(true);
    expect(sameName('Static Pines', 'Static Pines Jr')).toBe(false);
  });

  it('finds an artist by exact name only', async () => {
    const catalog = new SpotifyCatalog(makeClient() as never, async () => null);
    expect((await catalog.findArtist('static pines'))?.id).toBe('art1');
    expect(await catalog.findArtist('Somebody Else')).toBeNull();
  });

  it('builds the artist page: top tracks from the embed widget, sorted, de-duplicated discography', async () => {
    const client = makeClient();
    const embed = vi.fn(async () => ({title: 'Static Pines', tracks: [{name: 'A', artist: 'Static Pines', id: 'top1'}, {name: 'B', artist: 'Static Pines', id: 'top2'}]}));
    const catalog = new SpotifyCatalog(client as never, embed as never);
    const page = await catalog.artistPage('art1');
    expect(page.artist).toMatchObject({name: 'Static Pines', image: 'https://i.scdn.co/image/320', genres: ['phonk', 'trap', 'emo rap']});
    expect(page.top.map(t => t.query)).toEqual(['https://open.spotify.com/track/top1', 'https://open.spotify.com/track/top2']);
    expect(page.top[0]).toMatchObject({artist: 'Static Pines', artists: ['Static Pines', 'Kid Comet'], length: 151, explicit: true, art: 'https://i.scdn.co/image/64'});
    expect(page.albums.map(a => `${a.name}:${a.kind}`)).toEqual(['One Song:Single', 'New Album:Album', 'Five Songs:EP', 'Best Of:Compilation', 'Old Album:Album']);
    // cached
    await catalog.artistPage('art1');
    expect(client.getArtist).toHaveBeenCalledTimes(1);
  });

  it('falls back to Spotify search for top tracks when the widget fails', async () => {
    const catalog = new SpotifyCatalog(makeClient() as never, async () => { throw new Error('blocked'); });
    const page = await catalog.artistPage('art1');
    expect(page.top.map(t => t.title)).toEqual(['Neon Harbor']);
  });

  it('reads an album with its tracks', async () => {
    const catalog = new SpotifyCatalog(makeClient() as never);
    const {album: info, tracks} = await catalog.album('a2');
    expect(info).toMatchObject({name: 'New Album', kind: 'Album', year: '2024', url: 'https://open.spotify.com/album/a2'});
    expect(tracks.map(t => [t.number, t.title, t.art])).toEqual([[1, 'One', 'https://i.scdn.co/image/64'], [2, 'Two', 'https://i.scdn.co/image/64'], [3, 'Three', 'https://i.scdn.co/image/64']]);
  });

  it('does not cache failures', async () => {
    const client = makeClient();
    client.getAlbum.mockRejectedValueOnce(new Error('down'));
    const catalog = new SpotifyCatalog(client as never);
    await expect(catalog.album('a2')).rejects.toThrow('down');
    expect((await catalog.album('a2')).tracks).toHaveLength(3);
  });

  it('reads track ids and lengths from the embed widget', () => {
    const data = {props: {pageProps: {state: {data: {entity: {name: 'Static Pines', trackList: [{uri: 'spotify:track:abc123', title: 'Neon Harbor', subtitle: 'Static Pines', duration: 150000}]}}}}}};
    const parsed = parseSpotifyEmbed(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script>`);
    expect(parsed?.tracks).toEqual([{id: 'abc123', durationMs: 150000, name: 'Neon Harbor', artist: 'Static Pines'}]);
  });

  it('keeps the rest of the artist page when albums fail, and retries albums in small pages on a 400', async () => {
    const client = makeClient();
    client.getArtistAlbums.mockRejectedValue(Object.assign(new Error('x'), {statusCode: 403, body: {error: {message: 'Forbidden'}}}));
    const page = await new SpotifyCatalog(client as never, async () => null).artistPage('art1');
    expect(page.artist?.name).toBe('Static Pines');
    expect(page.top.length).toBeGreaterThan(0);
    expect(page.albums).toEqual([]);
    expect(page.problems).toEqual(['albums: 403 Forbidden']);

    const retry = makeClient();
    const ok = await retry.getArtistAlbums();
    retry.getArtistAlbums.mockReset();
    retry.getArtistAlbums.mockImplementation(async (_id: string, options: {limit: number}) => {
      if (options.limit > 10) {
        throw Object.assign(new Error('bad'), {statusCode: 400, body: {error: {message: 'Invalid limit'}}});
      }

      return ok;
    });
    const small = await new SpotifyCatalog(retry as never, async () => null).artistPage('art1');
    expect(small.albums.length).toBe(5);
    expect(small.problems).toEqual([]);
  });
});
