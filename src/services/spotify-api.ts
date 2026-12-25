import {URL} from 'url';
import {inject, injectable} from 'inversify';
import * as spotifyURI from 'spotify-uri';
import Spotify from 'spotify-web-api-node';
import {TYPES} from '../types.js';
import ThirdParty from './third-party.js';
import shuffle from 'array-shuffle';
import {QueuedPlaylist} from './player.js';

export interface SpotifyTrack {
  name: string;
  artist: string;
  /** Spotify track id, when the source gave one. */
  id?: string;
  durationMs?: number;
  art?: string;
}

@injectable()
export default class {
  private readonly spotify: Spotify;

  constructor(@inject(TYPES.ThirdParty) thirdParty: ThirdParty) {
    this.spotify = thirdParty.spotify;
  }

  async getAlbum(url: string, playlistLimit: number): Promise<[SpotifyTrack[], QueuedPlaylist]> {
    const uri = spotifyURI.parse(url) as spotifyURI.Album;
    let [{body: album}, {body: tracksResponse}] = await Promise.all([this.spotify.getAlbum(uri.id), this.spotify.getAlbumTracks(uri.id, {limit: 50})]);
    const items = [...tracksResponse.items];

    while (tracksResponse.next) {
      // eslint-disable-next-line no-await-in-loop
      ({body: tracksResponse} = await this.spotify.getAlbumTracks(uri.id, {
        limit: parseInt(new URL(tracksResponse.next).searchParams.get('limit') ?? '50', 10),
        offset: parseInt(new URL(tracksResponse.next).searchParams.get('offset') ?? '0', 10),
      }));

      items.push(...tracksResponse.items);
    }

    const tracks = this.limitTracks(items, playlistLimit).map(this.toSpotifyTrack);
    const playlist = {title: album.name, source: album.href};

    return [tracks, playlist];
  }

  async getPlaylist(url: string, playlistLimit: number): Promise<[SpotifyTrack[], QueuedPlaylist]> {
    try {
      return await this.getPlaylistFromApi(url, playlistLimit);
    } catch (error: unknown) {
      // Since Feb 2026 Spotify's API only reads playlists the app's own account owns.
      // Public playlists are still readable from Spotify's embed player page.
      const uri = spotifyURI.parse(url) as spotifyURI.Playlist;
      const embedded = await readSpotifyEmbed('playlist', uri.id).catch(() => null);
      if (!embedded || embedded.tracks.length === 0) {
        throw error;
      }

      return [this.limitSample(embedded.tracks, playlistLimit), {title: embedded.title, source: `https://open.spotify.com/playlist/${uri.id}`}];
    }
  }

  async getTrack(url: string): Promise<SpotifyTrack> {
    const uri = spotifyURI.parse(url) as spotifyURI.Track;
    const {body} = await this.spotify.getTrack(uri.id);

    return this.toSpotifyTrack(body);
  }

  async getArtist(url: string, playlistLimit: number): Promise<SpotifyTrack[]> {
    const uri = spotifyURI.parse(url) as spotifyURI.Artist;
    try {
      const {body} = await this.spotify.getArtistTopTracks(uri.id, 'US');
      return this.limitTracks(body.tracks, playlistLimit).map(this.toSpotifyTrack);
    } catch (error: unknown) {
      // Spotify removed "top tracks" from the API in Feb 2026; the artist's embed widget still lists them.
      const embedded = await readSpotifyEmbed('artist', uri.id).catch(() => null);
      if (!embedded || embedded.tracks.length === 0) {
        throw error;
      }

      return embedded.tracks.slice(0, playlistLimit);
    }
  }

  private async getPlaylistFromApi(url: string, playlistLimit: number): Promise<[SpotifyTrack[], QueuedPlaylist]> {
    const uri = spotifyURI.parse(url) as spotifyURI.Playlist;

    let [{body: playlistResponse}, {body: tracksResponse}] = await Promise.all([this.spotify.getPlaylist(uri.id), this.spotify.getPlaylistTracks(uri.id, {limit: 50})]);

    const items = tracksResponse.items.map(playlistItem => playlistItem.track);
    const playlist = {title: playlistResponse.name, source: playlistResponse.href};

    while (tracksResponse.next) {
      // eslint-disable-next-line no-await-in-loop
      ({body: tracksResponse} = await this.spotify.getPlaylistTracks(uri.id, {
        limit: parseInt(new URL(tracksResponse.next).searchParams.get('limit') ?? '50', 10),
        offset: parseInt(new URL(tracksResponse.next).searchParams.get('offset') ?? '0', 10),
      }));

      items.push(...tracksResponse.items.map(playlistItem => playlistItem.track));
    }

    const tracks = this.limitTracks(items.filter(i => i !== null) as SpotifyApi.TrackObjectSimplified[], playlistLimit).map(this.toSpotifyTrack);

    return [tracks, playlist];
  }

  private toSpotifyTrack(track: SpotifyApi.TrackObjectSimplified): SpotifyTrack {
    return {
      name: track.name,
      artist: track.artists[0].name,
      id: track.id,
      // Album listings leave the cover out.
      art: (track as Partial<SpotifyApi.TrackObjectFull>).album?.images?.[0]?.url,
    };
  }

  private limitSample(tracks: SpotifyTrack[], limit: number) {
    return tracks.length > limit ? shuffle(tracks).slice(0, limit) : tracks;
  }

  private limitTracks(tracks: SpotifyApi.TrackObjectSimplified[], limit: number) {
    return tracks.length > limit ? shuffle(tracks).slice(0, limit) : tracks;
  }
}

interface EmbedTrack {
  uri?: string;
  duration?: number;
  title?: string;
  name?: string;
  subtitle?: string;
  artists?: Array<{name?: string}>;
}

/** Pulls the track list out of a Spotify embed page (the widget websites use). */
export const parseSpotifyEmbed = (html: string): {title: string; tracks: SpotifyTrack[]} | null => {
  const match = /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!match) {
    return null;
  }

  let data: unknown;
  try {
    data = JSON.parse(match[1]);
  } catch {
    return null;
  }

  // The entity has moved around between versions; look for it rather than assume a path.
  const findEntity = (node: unknown, depth = 0): Record<string, unknown> | null => {
    if (!node || typeof node !== 'object' || depth > 12) {
      return null;
    }

    const record = node as Record<string, unknown>;
    if (Array.isArray(record.trackList)) {
      return record;
    }

    for (const value of Object.values(record)) {
      const found = findEntity(value, depth + 1);
      if (found) {
        return found;
      }
    }

    return null;
  };

  const entity = findEntity(data);
  if (!entity) {
    return null;
  }

  const tracks = (entity.trackList as EmbedTrack[])
    .map(track => ({
      id: /^spotify:track:([A-Za-z\d]+)$/.exec(track.uri ?? '')?.[1],
      durationMs: typeof track.duration === 'number' ? track.duration : undefined,
      name: (track.title ?? track.name ?? '').trim(),
      artist: (track.artists?.[0]?.name ?? track.subtitle ?? '').split(/,|\u00a0·\u00a0|·/)[0].replace(/\u00a0/g, ' ').trim(),
    }))
    .filter(track => track.name);

  return {title: String(entity.name ?? entity.title ?? 'Spotify playlist'), tracks};
};

export const readSpotifyEmbed = async (type: 'playlist' | 'album' | 'artist', id: string) => {
  if (!/^[A-Za-z\d]+$/.test(id)) {
    return null;
  }

  const response = await fetch(`https://open.spotify.com/embed/${type}/${id}`, {headers: {'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'en'}});
  if (!response.ok) {
    return null;
  }

  return parseSpotifyEmbed(await response.text());
};
