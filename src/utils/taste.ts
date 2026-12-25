import {botUserIds} from './bot-users.js';
import type {HistoryEntry} from './history.js';
import type {RatedSong, SavedRating} from './ratings.js';
import {artistKey, songIdentity} from './song-identity.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_LIFE_DAYS = 120; // Last week says more about someone than last year
const LIKE_WEIGHT = 4;

export type TasteEntry = Pick<HistoryEntry, 'title' | 'artist' | 'url' | 'source' | 'length' | 'requestedBy' | 'startedAt' | 'status'>;
export type TasteRating = Pick<SavedRating, 'title' | 'artist' | 'url' | 'source' | 'length' | 'userId' | 'value'>;

/** What one person likes, from the songs they added and rated. */
export interface Profile {
  songs: Map<string, {score: number; plays: number; song: RatedSong}>;
  artists: Map<string, number>;
}

/** What the people in the room like together, and what to leave out. */
export interface Taste {
  artists: Map<string, number>; // -1 to 1
  favorites: RatedSong[];
  blocked: Set<string>;
  skippedOnce: Set<string>;
  heard: Set<string>;
}

const isSong = (entry: Pick<TasteEntry, 'source'>) => entry.source !== 'HLS';
const bump = (map: Map<string, number>, key: string, by: number) => {
  if (key) {
    map.set(key, (map.get(key) ?? 0) + by);
  }
};

const playWeight = (entry: TasteEntry, now: number) => {
  const recency = 0.5 ** ((now - entry.startedAt.getTime()) / DAY_MS / HALF_LIFE_DAYS);
  return recency * (entry.status === 'completed' || entry.status === 'playing' ? 1 : entry.status === 'skipped' ? -0.5 : 0.5);
};

export const buildProfile = (userId: string, entries: TasteEntry[], ratings: TasteRating[], now = Date.now()): Profile => {
  const songs: Profile['songs'] = new Map();
  const artists = new Map<string, number>();
  const count = (song: RatedSong, score: number, plays: number) => {
    const key = songIdentity(song);
    const {title, artist, url, source, length} = song;
    const known = songs.get(key) ?? {score: 0, plays: 0, song: {title, artist, url, source, length}};
    known.score += score;
    known.plays += plays;
    songs.set(key, known);
    bump(artists, artistKey(song), score);
  };

  for (const entry of entries) {
    if (entry.requestedBy === userId && isSong(entry)) {
      count(entry, playWeight(entry, now), 1);
    }
  }

  for (const rating of ratings) {
    if (rating.userId === userId) {
      count(rating, rating.value * LIKE_WEIGHT, 0);
    }
  }

  return {songs, artists};
};

/** Averages the people in the room, so someone who queues 500 songs doesn't drown out the rest. */
export const buildTaste = (listeners: string[], entries: TasteEntry[], ratings: TasteRating[], now = Date.now()): Taste => {
  const profiles = listeners.map(userId => buildProfile(userId, entries, ratings, now)).filter(profile => profile.songs.size > 0);
  const artists = new Map<string, number>();
  const songs = new Map<string, {score: number; song: RatedSong}>();
  for (const profile of profiles) {
    // At least 3, so one play doesn't make a "favorite artist".
    const most = Math.max(3, ...[...profile.artists.values()].map(Math.abs));
    for (const [key, score] of profile.artists) {
      bump(artists, key, score / most / profiles.length);
    }

    const top = Math.max(3, ...[...profile.songs.values()].map(({score}) => score));
    for (const [key, {score, song}] of profile.songs) {
      const known = songs.get(key) ?? {score: 0, song};
      known.score += score / top / profiles.length;
      songs.set(key, known);
    }
  }

  const blocked = new Set(ratings.filter(rating => rating.value < 0 && listeners.includes(rating.userId)).map(songIdentity));
  const plays = new Map<string, {plays: number; skips: number; botSkips: number}>();
  for (const entry of entries.filter(isSong)) {
    const key = songIdentity(entry);
    const seen = plays.get(key) ?? {plays: 0, skips: 0, botSkips: 0};
    seen.plays++;
    if (entry.status === 'skipped') {
      seen.skips++;
      seen.botSkips += botUserIds.has(entry.requestedBy) ? 1 : 0;
    }

    plays.set(key, seen);
  }

  const skippedOnce = new Set<string>();
  for (const [key, seen] of plays) {
    if (seen.skips >= 2 && seen.skips * 2 > seen.plays) {
      blocked.add(key);
    } else if (seen.botSkips > 0) {
      skippedOnce.add(key);
    }
  }

  return {
    artists,
    favorites: [...songs.entries()].filter(([key, {score}]) => score > 0 && !blocked.has(key)).sort((a, b) => b[1].score - a[1].score).slice(0, 30).map(([, {song}]) => song),
    blocked,
    skippedOnce,
    heard: new Set(plays.keys()),
  };
};
