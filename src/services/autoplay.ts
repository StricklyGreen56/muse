import {execa} from 'execa';
import {getExecutable} from '../utils/yt-dlp.js';
import {cleanSongQuery, findAlternativeVersions, isUnwantedVersion} from './youtube-api.js';
import {MediaSource, type SongMetadata} from './player-types.js';

const MAX_LENGTH_SECONDS = 12 * 60;

interface RadioHit {
  id: string; title: string; channel: string; length: number;
}

const simplify = (title: string) => title.toLowerCase().replace(/[([{].*?[)\]}]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The next song to play, skipping what already played, other uploads of it, and live/cover/sped-up versions. */
export const pickSimilar = (hits: RadioHit[], played: SongMetadata[]): RadioHit | undefined => {
  const ids = new Set(played.map(song => song.url));
  const titles = new Set(played.map(song => simplify(song.title)).filter(Boolean));
  const fresh = hits.filter(hit => !ids.has(hit.id) && !titles.has(simplify(hit.title))
    && hit.length > 30 && hit.length <= MAX_LENGTH_SECONDS);
  return fresh.find(hit => !isUnwantedVersion(hit.title)) ?? fresh[0];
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

/** Finds a song like the last one played, for when the queue runs out. */
export const findSimilarSong = async (played: SongMetadata[]): Promise<SongMetadata | null> => {
  const seed = [...played].reverse().find(song => !song.isLive);
  if (!seed) {
    return null;
  }

  const seedId = seed.source === MediaSource.Youtube && /^[\w-]{11}$/.test(seed.url)
    ? seed.url
    : (await findAlternativeVersions(cleanSongQuery(seed.title, seed.artist), undefined, 1))[0]?.id;
  if (!seedId) {
    return null;
  }

  const hit = pickSimilar(await youtubeRadio(seedId), played);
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
