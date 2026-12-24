import {MediaSource, type SongMetadata} from './player-types.js';
import {assertPublicUrl} from '../utils/public-url.js';

// Radio Browser (https://www.radio-browser.info): a free, community-run station directory.
const SERVERS = ['https://all.api.radio-browser.info', 'https://de1.api.radio-browser.info', 'https://fi1.api.radio-browser.info'];
const HEADERS = {'User-Agent': 'DiscordMusicBot/1.0'};
const CACHE_MS = 10 * 60 * 1000;
const RADIO_QUERY = /^radio:([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/;

export const RADIO_GENRES = ['Pop', 'Rock', 'Hip hop', 'R&B', 'Country', 'Electronic', 'House', 'Lofi', 'Jazz', 'Classical', 'Metal', 'Indie', 'Reggae', 'Latin', '80s', '90s', 'Oldies', 'Ambient', 'Christmas', 'News'];
// Station tags that don't match the way we label the genre.
const GENRE_TAGS: Record<string, string> = {'Hip hop': 'hip-hop', 'R&B': 'rnb', Lofi: 'lofi'};

export interface Station {
  id: string;
  query: string; // What /play and playlists use to find it again
  name: string;
  country: string;
  tags: string[];
  bitrate: number;
  logo: string | null;
  url: string;
}

interface RawStation {
  stationuuid?: string;
  name?: string;
  url?: string;
  url_resolved?: string;
  favicon?: string;
  country?: string;
  countrycode?: string;
  tags?: string;
  bitrate?: number;
}

export const isRadioQuery = (query: string) => RADIO_QUERY.test(query.trim());

const toStation = (raw: RawStation): Station | null => {
  const url = raw.url_resolved?.trim() ? raw.url_resolved.trim() : raw.url?.trim() ?? '';
  const name = raw.name?.replace(/\s+/g, ' ').trim() ?? '';
  if (!raw.stationuuid || !isRadioQuery(`radio:${raw.stationuuid}`) || !name || !/^https?:\/\//i.test(url)) {
    return null;
  }

  let logo: string | null = null;
  try {
    const favicon = new URL(raw.favicon ?? '');
    logo = favicon.protocol === 'https:' && favicon.href.length < 1000 ? favicon.href : null;
  } catch {
    // Many stations have no logo.
  }

  if (logo) {
    if (stationLogos.size > 5000) {
      stationLogos.clear();
    }

    stationLogos.add(logo);
  }

  return {
    id: raw.stationuuid,
    query: `radio:${raw.stationuuid}`,
    name: name.slice(0, 120),
    country: raw.countrycode?.trim() ?? '',
    tags: (raw.tags ?? '').split(',').map(tag => tag.trim()).filter(Boolean).slice(0, 4),
    bitrate: Number(raw.bitrate) || 0,
    logo,
    url,
  };
};

/** Logo addresses from the directory, so the dashboard knows which ones it may fetch. */
export const stationLogos = new Set<string>();

const cache = new Map<string, {until: number; stations: Station[]}>();

const fetchStations = async (path: string): Promise<Station[]> => {
  const cached = cache.get(path);
  if (cached && cached.until > Date.now()) {
    return cached.stations;
  }

  for (const server of SERVERS) {
    try {
      // One mirror at a time; the next is only for when this one is down.
      // eslint-disable-next-line no-await-in-loop
      const response = await fetch(`${server}/json/stations/${path}`, {headers: HEADERS, signal: AbortSignal.timeout(8000)});
      if (!response.ok) {
        continue;
      }

      // eslint-disable-next-line no-await-in-loop
      const raw = await response.json() as RawStation[];
      const seen = new Set<string>();
      const stations = raw.map(toStation).filter((station): station is Station => {
        const key = station?.name.toLowerCase() ?? '';
        const isNew = station !== null && !seen.has(key);
        seen.add(key);
        return isNew;
      });
      if (cache.size > 200) {
        cache.clear();
      }

      cache.set(path, {until: Date.now() + CACHE_MS, stations});
      return stations;
    } catch {
      // Try the next mirror.
    }
  }

  throw new Error('the radio directory isn\'t answering right now, try again in a minute');
};

/** Most-played working stations, by name and/or genre. */
export const findStations = async ({name = '', genre = '', limit = 40}: {name?: string; genre?: string; limit?: number}): Promise<Station[]> => {
  const params = new URLSearchParams({hidebroken: 'true', order: 'clickcount', reverse: 'true', limit: String(limit)});
  if (name.trim()) {
    params.set('name', name.trim().slice(0, 100));
  }

  if (genre.trim()) {
    params.set('tag', (GENRE_TAGS[genre] ?? genre).trim().toLowerCase().slice(0, 50));
  }

  return fetchStations(`search?${params.toString()}`);
};

/** Turns "radio:<id>" into a live song the player can stream. */
export const stationSong = async (query: string): Promise<SongMetadata> => {
  const id = RADIO_QUERY.exec(query.trim())?.[1];
  const station = id ? (await fetchStations(`byuuid/${id}`))[0] : undefined;
  if (!station) {
    throw new Error('that radio station isn\'t in the directory anymore');
  }

  await assertPublicUrl(new URL(station.url));
  return {
    title: station.name,
    artist: ['Radio', station.country].filter(Boolean).join(' · '),
    url: station.url,
    source: MediaSource.HLS,
    length: 0,
    offset: 0,
    playlist: null,
    isLive: true,
    thumbnailUrl: station.logo,
  };
};
