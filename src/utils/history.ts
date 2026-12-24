import {botUserIds} from './bot-users.js';
import {prisma} from './db.js';

export type HistorySort = 'recent' | 'top' | 'skipped' | 'az' | 'order';
export type HistoryPeriod = 'today' | 'week' | 'month' | 'year' | 'all';

export const SORT_LABELS: Record<HistorySort, string> = {
  recent: 'Recently played',
  top: 'Most played',
  skipped: 'Most skipped',
  az: 'A to Z',
  order: 'Play order',
};

export const PERIOD_LABELS: Record<HistoryPeriod, string> = {
  today: 'Past 24 hours',
  week: 'Past 7 days',
  month: 'Past 30 days',
  year: 'Past year',
  all: 'All time',
};

export interface HistoryFilter {
  guildId: string;
  userId?: string;
  search?: string;
  period?: HistoryPeriod;
  sessionId?: string;
}

export interface HistoryEntry {
  title: string;
  artist: string;
  url: string;
  source: string;
  length: number;
  requestedBy: string;
  startedAt: Date;
  endedAt: Date | null;
  status: string;
  sessionId: string;
}

export interface HistorySong {
  key: string;
  title: string;
  artist: string;
  url: string;
  source: string;
  length: number;
  plays: number;
  skips: number;
  firstPlayed: Date;
  lastPlayed: Date;
  lastRequestedBy: string;
  requesters: Map<string, number>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export const periodStart = (period: HistoryPeriod = 'all', now = new Date()): Date | undefined => {
  switch (period) {
    case 'today':
      return new Date(now.getTime() - DAY_MS);

    case 'week':
      return new Date(now.getTime() - (7 * DAY_MS));
    case 'month':
      return new Date(now.getTime() - (30 * DAY_MS));
    case 'year':
      return new Date(now.getTime() - (365 * DAY_MS));
    default:
      return undefined;
  }
};

export const matchesSearch = (entry: Pick<HistoryEntry, 'title' | 'artist'>, search?: string) => {
  if (!search) {
    return true;
  }

  const haystack = `${entry.title} ${entry.artist}`.toLowerCase();
  return search.toLowerCase().split(/\s+/).filter(Boolean).every(word => haystack.includes(word));
};

export const fetchHistoryEntries = async (filter: HistoryFilter): Promise<HistoryEntry[]> => {
  const since = periodStart(filter.period);
  const entries = await prisma.listeningSessionEntry.findMany({
    where: {
      session: {guildId: filter.guildId},
      ...(filter.sessionId ? {sessionId: filter.sessionId} : {}),
      ...(filter.userId ? {requestedBy: filter.userId} : {}),
      ...(since ? {startedAt: {gte: since}} : {}),
    },
    select: {
      title: true,
      artist: true,
      url: true,
      source: true,
      length: true,
      requestedBy: true,
      startedAt: true,
      endedAt: true,
      status: true,
      sessionId: true,
    },
    orderBy: {startedAt: 'desc'},
  });

  return entries.filter(entry => entry.url && matchesSearch(entry, filter.search));
};

export const songKey = (entry: Pick<HistoryEntry, 'source' | 'url'>) => `${entry.source}|${entry.url}`;

export const aggregateSongs = (entries: HistoryEntry[], sort: HistorySort = 'recent'): HistorySong[] => {
  const songs = new Map<string, HistorySong>();

  for (const entry of entries) {
    const key = songKey(entry);
    let song = songs.get(key);
    if (!song) {
      song = {
        key,
        title: entry.title,
        artist: entry.artist,
        url: entry.url,
        source: entry.source,
        length: entry.length,
        plays: 0,
        skips: 0,
        firstPlayed: entry.startedAt,
        lastPlayed: entry.startedAt,
        lastRequestedBy: entry.requestedBy,
        requesters: new Map(),
      };
      songs.set(key, song);
    }

    song.plays++;
    if (entry.status === 'skipped') {
      song.skips++;
    }

    song.requesters.set(entry.requestedBy, (song.requesters.get(entry.requestedBy) ?? 0) + 1);
    if (entry.startedAt > song.lastPlayed) {
      song.lastPlayed = entry.startedAt;
      song.lastRequestedBy = entry.requestedBy;
      song.title = entry.title;
      song.artist = entry.artist;
    }

    if (entry.startedAt < song.firstPlayed) {
      song.firstPlayed = entry.startedAt;
    }
  }

  const list = [...songs.values()];
  const byRecent = (a: HistorySong, b: HistorySong) => b.lastPlayed.getTime() - a.lastPlayed.getTime();
  switch (sort) {
    case 'top':
      return list.sort((a, b) => (b.plays - a.plays) || byRecent(a, b));
    case 'skipped':
      return list.filter(song => song.skips > 0).sort((a, b) => (b.skips - a.skips) || byRecent(a, b));
    case 'az':
      return list.sort((a, b) => a.title.localeCompare(b.title, undefined, {sensitivity: 'base'}));
    case 'order':
      return list.sort((a, b) => a.firstPlayed.getTime() - b.firstPlayed.getTime());
    default:
      return list.sort(byRecent);
  }
};

/** History stores YouTube songs by video ID; turn an entry back into something /play understands. */
export const songToQuery = (song: Pick<HistorySong, 'source' | 'url'>): string => {
  if (song.source === 'Youtube' && /^[\w-]{11}$/.test(song.url)) {
    return `https://www.youtube.com/watch?v=${song.url}`;
  }

  return song.url;
};

export const songLink = (song: Pick<HistorySong, 'source' | 'url'>): string | undefined => {
  const query = songToQuery(song);
  return /^https?:\/\//.test(query) ? query : undefined;
};

export const listenedSeconds = (entry: Pick<HistoryEntry, 'startedAt' | 'endedAt' | 'length'>) => {
  if (!entry.endedAt) {
    return 0;
  }

  const seconds = (entry.endedAt.getTime() - entry.startedAt.getTime()) / 1000;
  return Math.max(0, entry.length > 0 ? Math.min(seconds, entry.length) : seconds);
};

export interface HistoryStats {
  plays: number;
  uniqueSongs: number;
  skips: number;
  sessions: number;
  secondsListened: number;
  topSongs: HistorySong[];
  topArtists: Array<{artist: string; plays: number}>;
  topRequesters: Array<{userId: string; plays: number}>;
  busiestDay?: {day: string; plays: number};
}

export const computeStats = (entries: HistoryEntry[]): HistoryStats => {
  const songs = aggregateSongs(entries, 'top');
  const artists = new Map<string, number>();
  const requesters = new Map<string, number>();
  const days = new Map<string, number>();
  const sessions = new Set<string>();
  let skips = 0;
  let secondsListened = 0;

  for (const entry of entries) {
    const artist = entry.artist?.trim();
    if (artist) {
      artists.set(artist, (artists.get(artist) ?? 0) + 1);
    }

    if (!botUserIds.has(entry.requestedBy)) {
      requesters.set(entry.requestedBy, (requesters.get(entry.requestedBy) ?? 0) + 1);
    }

    const day = formatDay(entry.startedAt);
    days.set(day, (days.get(day) ?? 0) + 1);
    sessions.add(entry.sessionId);
    if (entry.status === 'skipped') {
      skips++;
    }

    secondsListened += listenedSeconds(entry);
  }

  const top = <T>(map: Map<string, number>, toItem: (key: string, plays: number) => T, count = 5) => [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, count)
    .map(([key, plays]) => toItem(key, plays));

  const [busiest] = top(days, (day, plays) => ({day, plays}), 1);

  return {
    plays: entries.length,
    uniqueSongs: songs.length,
    skips,
    sessions: sessions.size,
    secondsListened,
    topSongs: songs.slice(0, 5),
    topArtists: top(artists, (artist, plays) => ({artist, plays})),
    topRequesters: top(requesters, (userId, plays) => ({userId, plays})),
    busiestDay: busiest,
  };
};

export interface SessionSummary {
  id: string;
  startedAt: Date;
  endedAt: Date | null;
  songs: number;
  uniqueSongs: number;
  requesters: string[];
  firstTitles: string[];
}

export const fetchSessions = async (guildId: string, userId?: string): Promise<SessionSummary[]> => {
  const sessions = await prisma.listeningSession.findMany({
    where: {
      guildId,
      entries: userId ? {some: {requestedBy: userId}} : {some: {}},
    },
    include: {
      entries: {
        select: {title: true, url: true, source: true, requestedBy: true},
        orderBy: {position: 'asc'},
      },
    },
    orderBy: {startedAt: 'desc'},
  });

  return sessions.map(session => ({
    id: session.id,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    songs: session.entries.length,
    uniqueSongs: new Set(session.entries.map(songKey)).size,
    requesters: [...new Set(session.entries.map(entry => entry.requestedBy))],
    firstTitles: session.entries.slice(0, 3).map(entry => entry.title),
  }));
};

export const formatDuration = (totalSeconds: number) => {
  const seconds = Math.round(totalSeconds);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }

  return `${minutes}m`;
};

export const HISTORY_TIMEZONE = process.env.HISTORY_TIMEZONE ?? 'America/New_York';

export const formatDay = (date: Date) => {
  try {
    return date.toLocaleDateString('en-US', {timeZone: HISTORY_TIMEZONE, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric'});
  } catch {
    return date.toISOString().slice(0, 10);
  }
};

export const formatDateTime = (date: Date) => {
  try {
    return date.toLocaleString('en-US', {timeZone: HISTORY_TIMEZONE, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
  } catch {
    return date.toISOString().slice(0, 16).replace('T', ' ');
  }
};

export const cleanArtist = (artist: string) => artist.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();

export const yearOf = (date: Date) => {
  try {
    return Number(date.toLocaleString('en-US', {timeZone: HISTORY_TIMEZONE, year: 'numeric'}));
  } catch {
    return date.getUTCFullYear();
  }
};

export interface WrappedSession {
  id: string;
  startedAt: Date;
  seconds: number;
  songs: number;
  people: number;
}

export interface WrappedData {
  year: number;
  stats: HistoryStats;
  topSongs: HistorySong[];
  topArtists: Array<{artist: string; plays: number}>;
  topDjs: Array<{userId: string; plays: number}>;
  longestSession?: WrappedSession;
  mostSkipped?: HistorySong;
  mostSkippedDj?: {userId: string; skipped: number; plays: number};
  firstSong?: HistoryEntry;
  repeat?: {song: HistorySong; day: string; plays: number};
}

export const computeWrapped = (allEntries: HistoryEntry[], year: number): WrappedData => {
  const entries = allEntries.filter(entry => yearOf(entry.startedAt) === year);
  const stats = computeStats(entries);
  const songs = aggregateSongs(entries, 'top');

  const artists = new Map<string, number>();
  const djs = new Map<string, {plays: number; skipped: number}>();
  const sessions = new Map<string, {start: Date; end: Date; songs: number; people: Set<string>}>();
  const perDay = new Map<string, number>();
  for (const entry of entries) {
    const artist = cleanArtist(entry.artist ?? '');
    if (artist) {
      artists.set(artist, (artists.get(artist) ?? 0) + 1);
    }

    const isAutoplay = botUserIds.has(entry.requestedBy);
    const dj = djs.get(entry.requestedBy) ?? {plays: 0, skipped: 0};
    dj.plays++;
    if (entry.status === 'skipped') {
      dj.skipped++;
    }

    if (!isAutoplay) {
      djs.set(entry.requestedBy, dj);
    }

    const end = entry.endedAt ?? entry.startedAt;
    const session = sessions.get(entry.sessionId) ?? {start: entry.startedAt, end, songs: 0, people: new Set<string>()};
    if (entry.startedAt < session.start) {
      session.start = entry.startedAt;
    }

    if (end > session.end) {
      session.end = end;
    }

    session.songs++;
    if (!isAutoplay) {
      session.people.add(entry.requestedBy);
    }

    sessions.set(entry.sessionId, session);

    const dayKey = `${songKey(entry)}@${formatDay(entry.startedAt)}`;
    perDay.set(dayKey, (perDay.get(dayKey) ?? 0) + 1);
  }

  const longest = [...sessions.entries()]
    .map(([id, session]) => ({id, startedAt: session.start, seconds: (session.end.getTime() - session.start.getTime()) / 1000, songs: session.songs, people: session.people.size}))
    .sort((a, b) => b.seconds - a.seconds)[0];

  const skippedSongs = songs.filter(song => song.skips > 0).sort((a, b) => b.skips - a.skips || b.plays - a.plays);
  const skippyDj = [...djs.entries()]
    .filter(([, dj]) => dj.plays >= 5 && dj.skipped > 0)
    .map(([userId, dj]) => ({userId, ...dj}))
    .sort((a, b) => (b.skipped / b.plays) - (a.skipped / a.plays))[0];

  const [repeatKey, repeatPlays] = [...perDay.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
  let repeat: WrappedData['repeat'];
  if (repeatKey && repeatPlays && repeatPlays >= 3) {
    const at = repeatKey.lastIndexOf('@');
    const song = songs.find(item => item.key === repeatKey.slice(0, at));
    if (song) {
      repeat = {song, day: repeatKey.slice(at + 1), plays: repeatPlays};
    }
  }

  return {
    year,
    stats,
    topSongs: songs.slice(0, 5),
    topArtists: [...artists.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([artist, plays]) => ({artist, plays})),
    topDjs: [...djs.entries()].sort((a, b) => b[1].plays - a[1].plays).slice(0, 5).map(([userId, dj]) => ({userId, plays: dj.plays})),
    longestSession: longest,
    mostSkipped: skippedSongs[0],
    mostSkippedDj: skippyDj,
    firstSong: entries.length > 0 ? entries.reduce((first, entry) => entry.startedAt < first.startedAt ? entry : first) : undefined,
    repeat,
  };
};
