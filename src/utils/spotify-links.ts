import type SpotifyCatalog from '../services/spotify-catalog.js';
import {isDiscordAttachment} from './discord-attachments.js';
import {cleanArtistName, cleanTitle, lyricCandidates} from './lyrics.js';

export interface SpotifyMatch {
  title: string;
  artist: string;
  url: string;
  art?: string | null;
}

type Track = {title: string; url: string};

const MAX_REMEMBERED = 2000;
// "Song (slowed + reverb)" isn't the song on Spotify, so don't link it there.
const OTHER_VERSION = /(?:[([][^)\]]*|\s[-–—|]\s.*)\b(?:remix|cover|live|slowed|reverb|sped|speed|nightcore|mashup|karaoke|instrumental|8d|bass ?boosted|acoustic|edit|extended|loop|hours?)\b/i;
const matches = new Map<string, SpotifyMatch | null>();

const keyOf = ({title, url}: Track) => `${url}|${title}`;

export const rememberSpotify = (track: Track, match: SpotifyMatch | null) => {
  matches.delete(keyOf(track));
  matches.set(keyOf(track), match);
  if (matches.size > MAX_REMEMBERED) {
    matches.delete(matches.keys().next().value as string);
  }
};

/** The Spotify page for a song that has been looked up. Playback never uses it: Spotify doesn't let bots stream. */
export const spotifyMatch = (track: Track) => matches.get(keyOf(track)) ?? null;

/** A song's name as people know it. No artist when the title already reads "Artist - Song" or there isn't a real one. */
export const songName = (track: Track & {artist: string}): {title: string; artist: string | null} => {
  const match = spotifyMatch(track);
  if (match) {
    return match;
  }

  const title = (cleanTitle(track.title) || track.title).replace(/[\r\n\t]/g, ' ');
  const artist = cleanArtistName(track.artist);
  const isNamed = artist && !/^https?:/.test(artist) && !isDiscordAttachment(track.url) && !/\s[-–—]\s/.test(title);
  return {title, artist: isNamed ? artist : null};
};

/** Finds a song's Spotify page. True when there's a new link to show. */
export const lookUpSpotify = async (song: Track & {artist: string; isLive: boolean}, catalog: Pick<SpotifyCatalog, 'findTrack'>): Promise<boolean> => {
  if (song.isLive || matches.has(keyOf(song))) {
    return false;
  }

  if (!OTHER_VERSION.test(song.title)) {
    for (const {track, artist} of lyricCandidates(song.title, song.artist).slice(0, 3)) {
      // eslint-disable-next-line no-await-in-loop
      const found = await catalog.findTrack(track, artist);
      if (found) {
        rememberSpotify(song, {title: found.title, artist: found.artist, url: found.query, art: found.art});
        return true;
      }
    }
  }

  rememberSpotify(song, null);
  return false;
};
