import {execa} from 'execa';
import {fetchHistoryEntries} from '../utils/history.js';
import {fetchRatings} from '../utils/ratings.js';
import {artistKey, songIdentity} from '../utils/song-identity.js';
import {buildTaste, type Taste} from '../utils/taste.js';
import {getExecutable} from '../utils/yt-dlp.js';
import {cleanSongQuery, findAlternativeVersions, isUnwantedVersion} from './youtube-api.js';
import {MediaSource, type SongMetadata} from './player-types.js';

const MAX_LENGTH_SECONDS = 12 * 60;
// How often to go for a song this server hasn't played yet.
const NEW_SONG_SHARE = 0.6;
const FINALISTS = 4;

interface RadioHit {
  id: string; title: string; channel: string; length: number;
}

/** Who autoplay is picking for. */
export interface Audience {
  guildId: string;
  listeners: string[];
}

const simplify = (title: string) => title.toLowerCase().replace(/[([{].*?[)\]}]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Leaves out what already played, other uploads of it, and things too short or long to be a song. */
const freshHits = (hits: RadioHit[], played: SongMetadata[]) => {
  const ids = new Set(played.map(song => song.url));
  const titles = new Set(played.map(song => simplify(song.title)).filter(Boolean));
  const fresh = hits.filter(hit => !ids.has(hit.id) && !titles.has(simplify(hit.title))
    && hit.length > 30 && hit.length <= MAX_LENGTH_SECONDS);
  const wanted = fresh.filter(hit => !isUnwantedVersion(hit.title));
  return wanted.length > 0 ? wanted : fresh;
};

/** The next song to play when nothing is known about the listeners. */
export const pickSimilar = (hits: RadioHit[], played: SongMetadata[]): RadioHit | undefined => freshHits(hits, played)[0];

/**
 * The next song for the people in the room. The first radio follows the last
 * song; any others follow songs they like, and count a little less.
 */
export const pickForGroup = (radios: RadioHit[][], played: SongMetadata[], taste: Taste, random: () => number = Math.random): RadioHit | undefined => {
  const recentArtists = played.slice(-4).map(artistKey);
  const best = new Map<string, {hit: RadioHit; score: number}>();
  for (const [radio, hits] of radios.entries()) {
    for (const [index, hit] of freshHits(hits, played).entries()) {
      const named = {title: hit.title, artist: hit.channel};
      const key = songIdentity(named);
      const artist = artistKey(named);
      const score = ((1 - (index / 50)) * (radio === 0 ? 1 : 0.75))
        + (1.5 * (taste.artists.get(artist) ?? 0))
        - (0.6 * recentArtists.filter(name => name === artist).length)
        - (taste.skippedOnce.has(key) ? 1 : 0);
      if (!taste.blocked.has(key) && score > (best.get(key)?.score ?? -Infinity)) {
        best.set(key, {hit, score});
      }
    }
  }

  const ranked = [...best.entries()].sort((a, b) => b[1].score - a[1].score);
  const unheard = ranked.filter(([key]) => !taste.heard.has(key));
  const heard = ranked.filter(([key]) => taste.heard.has(key));
  const [first, second] = random() < NEW_SONG_SHARE ? [unheard, heard] : [heard, unheard];
  const pool = (first.length > 0 ? first : second).slice(0, FINALISTS);
  // Mostly the best match, but not the same one every time.
  return pool[Math.floor((random() ** 2) * pool.length)]?.[1].hit;
};

const youtubeRadio = async (videoId: string): Promise<RadioHit[]> => {
  // YouTube Music's "radio" for a song. yt-dlp reads it, so it costs no API quota.
  const {stdout} = await execa(getExecutable(), [
    '--flat-playlist',
    '-I',
    '1:50',
    '--print',
    '%(id)s|||%(title)s|||%(channel,uploader)s|||%(duration)s',
    `https://music.youtube.com/watch?v=${videoId}&list=RDAMVM${videoId}`,
  ], {timeout: 30_000});
  return stdout.split('\n')
    .map(line => line.trim().split('|||'))
    .filter(([id]) => /^[\w-]{11}$/.test(id ?? ''))
    .map(([id, title, channel, duration]) => ({id, title: title ?? '', channel: channel === 'NA' ? '' : channel ?? '', length: Number(duration) || 0}));
};

const radioFor = async ({title, artist, url, isYoutube}: {title: string; artist: string; url: string; isYoutube: boolean}): Promise<RadioHit[]> => {
  const id = isYoutube && /^[\w-]{11}$/.test(url) ? url : (await findAlternativeVersions(cleanSongQuery(title, artist), undefined, 1))[0]?.id;
  return id ? youtubeRadio(id) : [];
};

const loadTaste = async ({guildId, listeners}: Audience): Promise<Taste | null> => {
  try {
    const [entries, ratings] = await Promise.all([fetchHistoryEntries({guildId, period: 'year'}), fetchRatings(guildId)]);
    return buildTaste(listeners, entries, ratings);
  } catch (error: unknown) {
    // Still better to follow the last song than to go quiet.
    console.warn(`Autoplay couldn't read what people like in guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
};

/** Finds the next song for when the queue runs out: like the last one, and like what the people listening enjoy. */
export const findSimilarSong = async (played: SongMetadata[], audience?: Audience): Promise<SongMetadata | null> => {
  const last = [...played].reverse().find(song => !song.isLive);
  if (!last) {
    return null;
  }

  const taste = audience && audience.listeners.length > 0 ? await loadTaste(audience) : null;
  const playedKeys = new Set(played.map(songIdentity));
  const favorites = (taste?.favorites ?? []).filter(song => !playedKeys.has(songIdentity(song)));
  const favorite = favorites[Math.floor(Math.random() * favorites.length)];
  const results = await Promise.allSettled([
    radioFor({...last, isYoutube: last.source === MediaSource.Youtube}),
    ...(favorite ? [radioFor({...favorite, isYoutube: favorite.source === 'Youtube'})] : []),
  ]);
  const radios = results.map(result => (result.status === 'fulfilled' ? result.value : []));
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed && radios.every(radio => radio.length === 0)) {
    throw failed.reason;
  }

  const hit = taste ? pickForGroup(radios, played, taste) : pickSimilar(radios[0], played);
  return hit ? {
    title: hit.title,
    artist: hit.channel || 'YouTube',
    url: hit.id,
    source: MediaSource.Youtube,
    length: hit.length,
    offset: 0,
    playlist: null,
    isLive: false,
    thumbnailUrl: `https://i.ytimg.com/vi/${hit.id}/mqdefault.jpg`,
  } : null;
};
