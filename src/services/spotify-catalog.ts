import type SpotifyWebApi from 'spotify-web-api-node';
import {readSpotifyEmbed} from './spotify-api.js';

/** A Spotify song, ready to show and to queue (the bot plays Spotify links via YouTube). */
export interface CatalogTrack {
  id: string;
  query: string;
  title: string;
  artist: string;
  artists: string[];
  length: number;
  explicit: boolean;
  art: string | null;
  albumId: string | null;
  number?: number;
}

export interface CatalogAlbum {
  id: string;
  name: string;
  kind: 'Album' | 'Single' | 'EP' | 'Compilation';
  year: string;
  artist: string;
  artistId: string | null;
  art: string | null;
  total: number;
  url: string;
}

export interface CatalogArtist {
  id: string;
  name: string;
  image: string | null;
  genres: string[];
  url: string;
}

type Client = Pick<SpotifyWebApi, 'search' | 'getArtist' | 'getArtistAlbums' | 'getAlbum' | 'getAlbumTracks' | 'getTrack'>;
type Image = {url: string; width?: number | null};

const HOURS = 3_600_000;
const pickImage = (images: Image[] | undefined, want = 300) => {
  if (!images?.length) {
    return null;
  }

  // Smallest image at least `want` wide, else the largest.
  const sorted = [...images].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  return (sorted.find(image => (image.width ?? 0) >= want) ?? sorted[sorted.length - 1]).url;
};

/** Loose name match: case, punctuation and spacing don't matter ("$uicideboy$" = "suicideboys"). */
export const sameName = (a: string, b: string) => {
  const norm = (value: string) => value.toLowerCase().replace(/\$/g, 's').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, '');
  return norm(a) !== '' && norm(a) === norm(b);
};

const albumKind = (album: {album_type?: string; total_tracks?: number}): CatalogAlbum['kind'] => {
  if (album.album_type === 'compilation') {
    return 'Compilation';
  }

  if (album.album_type === 'single') {
    return (album.total_tracks ?? 1) >= 4 ? 'EP' : 'Single';
  }

  return 'Album';
};

const toAlbum = (album: SpotifyApi.AlbumObjectSimplified): CatalogAlbum => ({
  id: album.id,
  name: album.name,
  kind: albumKind(album),
  year: (album.release_date ?? '').slice(0, 4),
  artist: album.artists?.[0]?.name ?? '',
  artistId: album.artists?.[0]?.id ?? null,
  art: pickImage(album.images),
  total: album.total_tracks ?? 0,
  url: `https://open.spotify.com/album/${album.id}`,
});

const toTrack = (track: SpotifyApi.TrackObjectSimplified, album?: {id: string; images?: Image[]} | null): CatalogTrack => ({
  id: track.id,
  query: `https://open.spotify.com/track/${track.id}`,
  title: track.name,
  artist: track.artists?.[0]?.name ?? '',
  artists: (track.artists ?? []).map(artist => artist.name),
  length: Math.round((track.duration_ms ?? 0) / 1000),
  explicit: Boolean(track.explicit),
  art: pickImage(album?.images, 64),
  albumId: album?.id ?? null,
  number: track.track_number,
});

/**
 * Artist pages, albums and catalog search for the dashboard.
 * Uses only endpoints Spotify still allows for personal apps, plus the public
 * embed widget for an artist's top tracks (that API endpoint was removed in Feb 2026).
 */
export default class SpotifyCatalog {
  private readonly cache = new Map<string, {until: number; value: Promise<unknown>}>();

  constructor(private readonly spotify: Client, private readonly embed = readSpotifyEmbed) {}

  async search(query: string) {
    return this.cached(`search:${query.toLowerCase()}`, 2 * HOURS, async () => {
      const {body} = await this.spotify.search(query.slice(0, 200), ['artist', 'album'], {limit: 6});
      return {
        artists: (body.artists?.items ?? []).map(artist => this.toArtist(artist)),
        albums: (body.albums?.items ?? []).map(toAlbum),
      };
    });
  }

  /** Finds the Spotify artist for a name from the server's history. */
  async findArtist(name: string): Promise<CatalogArtist | null> {
    return this.cached(`find:${name.toLowerCase()}`, 12 * HOURS, async () => {
      const {body} = await this.spotify.search(name.slice(0, 200), ['artist'], {limit: 5});
      const items = body.artists?.items ?? [];
      const match = items.find(artist => sameName(artist.name, name));
      return match ? this.toArtist(match) : null;
    });
  }

  async artistPage(id: string) {
    return this.cached(`artist:${id}`, 6 * HOURS, async () => {
      const {body: artist} = await this.spotify.getArtist(id);
      const [top, albums] = await Promise.all([this.topTracks(artist.id, artist.name), this.discography(artist.id)]);
      return {artist: this.toArtist(artist), top, albums};
    });
  }

  async album(id: string) {
    return this.cached(`album:${id}`, 12 * HOURS, async () => {
      const {body: album} = await this.spotify.getAlbum(id, {market: 'US'});
      const items = [...album.tracks.items];
      let {next} = album.tracks;
      while (next && items.length < 300) {
        // eslint-disable-next-line no-await-in-loop
        const {body: page} = await this.spotify.getAlbumTracks(id, {limit: 50, offset: items.length, market: 'US'});
        items.push(...page.items);
        next = page.next;
      }

      return {
        album: {...toAlbum(album), label: (album as {label?: string}).label ?? null},
        tracks: items.filter(track => track.id).map(track => toTrack(track, album)),
      };
    });
  }

  private toArtist(artist: SpotifyApi.ArtistObjectFull | SpotifyApi.ArtistObjectSimplified): CatalogArtist {
    const full = artist as SpotifyApi.ArtistObjectFull;
    return {id: artist.id, name: artist.name, image: pickImage(full.images, 300), genres: (full.genres ?? []).slice(0, 3), url: `https://open.spotify.com/artist/${artist.id}`};
  }

  private async topTracks(artistId: string, name: string): Promise<CatalogTrack[]> {
    const embedded = await this.embed('artist', artistId).catch(() => null);
    const ids = (embedded?.tracks ?? []).map(track => track.id).filter((id): id is string => Boolean(id)).slice(0, 10);
    if (ids.length > 0) {
      const details = await Promise.all(ids.map(async id => this.spotify.getTrack(id, {market: 'US'}).then(({body}) => body).catch(() => null)));
      const tracks = details.filter((track): track is SpotifyApi.TrackObjectFull => Boolean(track)).map(track => toTrack(track, track.album));
      if (tracks.length > 0) {
        return tracks;
      }
    }

    // Backup: Spotify's own search ranking for the artist's songs.
    const {body} = await this.spotify.search(`artist:"${name.replace(/"/g, '')}"`, ['track'], {limit: 10, market: 'US'});
    const seen = new Set<string>();
    return (body.tracks?.items ?? [])
      .filter(track => track.artists.some(artist => artist.id === artistId))
      .filter(track => {
        const key = track.name.toLowerCase();
        if (seen.has(key)) {
          return false;
        }

        seen.add(key);
        return true;
      })
      .map(track => toTrack(track, track.album));
  }

  private async discography(artistId: string): Promise<CatalogAlbum[]> {
    const albums: SpotifyApi.AlbumObjectSimplified[] = [];
    for (let page = 0; page < 4; page++) {
      // eslint-disable-next-line no-await-in-loop
      const {body} = await this.spotify.getArtistAlbums(artistId, {include_groups: 'album,single,compilation', limit: 50, offset: albums.length, market: 'US'} as unknown as Parameters<Client['getArtistAlbums']>[1]);
      albums.push(...body.items);
      if (!body.next) {
        break;
      }
    }

    // Spotify often lists the same release twice (explicit + clean, or regional copies).
    const seen = new Set<string>();
    return albums
      .map(toAlbum)
      .filter(album => {
        const key = `${album.kind}:${album.name.toLowerCase()}`;
        if (seen.has(key)) {
          return false;
        }

        seen.add(key);
        return true;
      })
      .sort((a, b) => b.year.localeCompare(a.year));
  }

  private async cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && hit.until > Date.now()) {
      return hit.value as Promise<T>;
    }

    const value = load();
    this.cache.set(key, {until: Date.now() + ttl, value});
    // Don't remember failures.
    value.catch(() => this.cache.delete(key));
    if (this.cache.size > 500) {
      const [oldest] = this.cache.keys();
      this.cache.delete(oldest);
    }

    return value;
  }
}
