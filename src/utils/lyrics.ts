// Lyrics from LRCLIB (https://lrclib.net), a free, community-run lyrics database.

const API = 'https://lrclib.net/api';
const USER_AGENT = 'StricklyMusic v1 (private Discord bot; https://github.com/StricklyGreen56/muse)';
const CACHE_HOURS = 12;
const MISS_HOURS = 2;

export interface LyricLine {
  time: number; // Seconds
  text: string;
}

export interface Lyrics {
  found: boolean;
  synced: LyricLine[] | null;
  plain: string | null;
  instrumental: boolean;
}

interface LrclibRecord {
  trackName?: string;
  artistName?: string;
  duration?: number;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
}

const NOT_FOUND: Lyrics = {found: false, synced: null, plain: null, instrumental: false};

/** Parses LRC lines like "[01:02.34] text" (a line can carry several timestamps). */
export const parseLrc = (lrc: string): LyricLine[] => {
  const lines: LyricLine[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    if (stamps.length === 0) {
      continue;
    }

    const text = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const [, minutes, seconds] of stamps) {
      lines.push({time: (Number(minutes) * 60) + Number(seconds.replace(':', '.')), text});
    }
  }

  return lines.sort((a, b) => a.time - b.time);
};

/** Index of the line being sung at `position` seconds (-1 before the first line). */
export const activeLine = (lines: LyricLine[], position: number) => {
  let index = -1;
  for (let i = 0; i < lines.length && lines[i].time <= position + 0.25; i++) {
    index = i;
  }

  return index;
};

const NOISE = /[([{][^)\]}]*(official|lyric|lyrics|video|audio|visualizer|hd|hq|4k|remaster(ed)?|explicit|clean|music video|mv|prod\.?)[^)\]}]*[)\]}]/gi;

export const cleanTitle = (title: string) => title.replace(NOISE, ' ').replace(/\s+/g, ' ').trim();
export const cleanArtistName = (artist: string) => artist.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').replace(/\s*Official$/i, '').trim();

/** Ways to read "Artist - Song (Official Video)" style YouTube titles. */
export const lyricCandidates = (title: string, artist: string): Array<{track: string; artist: string}> => {
  const track = cleanTitle(title);
  const by = cleanArtistName(artist);
  const candidates = [{track, artist: by}];
  const dash = /^(.+?)\s+[-–—]\s+(.+)$/.exec(track);
  if (dash) {
    candidates.push({artist: dash[1].trim(), track: dash[2].trim()});
    candidates.push({artist: by, track: dash[2].trim()});
  }

  const feat = (value: string) => value.replace(/\s*[([]?\s*(feat\.?|ft\.?|featuring)\s.+$/i, '').trim();
  for (const candidate of [...candidates]) {
    if (feat(candidate.track) !== candidate.track) {
      candidates.push({...candidate, track: feat(candidate.track)});
    }
  }

  return candidates.filter((candidate, index) => candidate.track && candidate.artist
    && candidates.findIndex(other => other.track === candidate.track && other.artist === candidate.artist) === index);
};

const toLyrics = (record: LrclibRecord): Lyrics => {
  const synced = record.syncedLyrics ? parseLrc(record.syncedLyrics) : null;
  return {
    found: Boolean(record.instrumental) || Boolean(synced?.length) || Boolean(record.plainLyrics),
    synced: synced?.length ? synced : null,
    plain: record.plainLyrics ?? null,
    instrumental: Boolean(record.instrumental),
  };
};

const cache = new Map<string, {lyrics: Lyrics; until: number}>();

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** Finds lyrics for a song; prefers synced lyrics and a length within a few seconds. */
export const findLyrics = async ({key, title, artist, duration}: {key: string; title: string; artist: string; duration: number}, fetcher: Fetcher = fetch): Promise<Lyrics> => {
  const cached = cache.get(key);
  if (cached && cached.until > Date.now()) {
    return cached.lyrics;
  }

  const headers = {'User-Agent': USER_AGENT, 'Lrclib-Client': USER_AGENT};
  const get = async (path: string) => {
    try {
      const response = await fetcher(`${API}${path}`, {headers, signal: AbortSignal.timeout(8000)});
      return response.ok ? await response.json() as unknown : null;
    } catch {
      return null;
    }
  };

  let result: Lyrics = NOT_FOUND;
  const candidates = lyricCandidates(title, artist);
  const seconds = Math.round(duration);

  // 1. Exact lookups (LRCLIB matches length within ±2 s).
  for (const candidate of candidates) {
    const params = new URLSearchParams({track_name: candidate.track, artist_name: candidate.artist});
    if (seconds >= 1 && seconds <= 3600) {
      params.set('duration', String(seconds));
    }

    // eslint-disable-next-line no-await-in-loop
    const record = await get(`/get?${params.toString()}`) as LrclibRecord | null;
    if (record) {
      result = toLyrics(record);
      if (result.found) {
        break;
      }
    }
  }

  // 2. Search, picking the closest length (YouTube uploads often run a bit long).
  if (!result.found && candidates.length > 0) {
    const records = await get(`/search?${new URLSearchParams({q: `${candidates[0].artist} ${candidates[0].track}`}).toString()}`) as LrclibRecord[] | null;
    const best = (records ?? [])
      .filter(record => Boolean(record.instrumental) || Boolean(record.syncedLyrics) || Boolean(record.plainLyrics))
      .map(record => ({record, off: Math.abs((record.duration ?? 0) - duration)}))
      .filter(({off}) => !duration || off <= 15)
      .sort((a, b) => (Number(Boolean(b.record.syncedLyrics)) - Number(Boolean(a.record.syncedLyrics))) || (a.off - b.off))[0];
    if (best) {
      result = toLyrics(best.record);
    }
  }

  cache.set(key, {lyrics: result, until: Date.now() + ((result.found ? CACHE_HOURS : MISS_HOURS) * 3_600_000)});
  return result;
};
