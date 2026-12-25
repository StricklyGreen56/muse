import {botUserIds} from './bot-users.js';
import {fetchHistoryEntries} from './history.js';
import {fetchRatings, type RatedSong} from './ratings.js';
import {artistKey} from './song-identity.js';
import {buildProfile, type Profile, type TasteEntry, type TasteRating} from './taste.js';

export const MAX_BLEND_PEOPLE = 8;
const MAX_SONGS = 30;
const MIN_SONGS_EACH = 3;

export interface BlendSong extends RatedSong {
  /** Who it comes from. More than one means they share it. */
  people: string[];
}

export interface Blend {
  match: number; // 0 to 100
  songs: BlendSong[];
  shared: number;
  topArtist: string | null; // The artist they agree on most
}

const positive = (scores: Iterable<[string, number]>) => new Map([...scores].filter(([, score]) => score > 0));

/** How alike two sets of scores are, from 0 to 1 (cosine similarity). */
const similarity = (a: Map<string, number>, b: Map<string, number>): number => {
  const size = (scores: Map<string, number>) => Math.sqrt([...scores.values()].reduce((sum, score) => sum + (score ** 2), 0));
  const dot = [...a].reduce((sum, [key, score]) => sum + (score * (b.get(key) ?? 0)), 0);
  return dot === 0 ? 0 : dot / (size(a) * size(b));
};

const songScores = (profile: Profile) => positive([...profile.songs].map(([key, {score}]) => [key, score]));

const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);

/** Mostly about artists, since friends rarely queue the very same songs. */
const matchScore = (profiles: Profile[]): number => {
  const pairs = profiles.flatMap((a, i) => profiles.slice(i + 1).map(b =>
    (0.75 * similarity(positive(a.artists), positive(b.artists))) + (0.25 * similarity(songScores(a), songScores(b)))));
  // Raw similarity bunches up near zero; the root spreads it over the whole range.
  return Math.round(Math.sqrt(average(pairs)) * 100);
};

/** Songs the people share, plus favorites each would introduce to the others. */
export const makeBlend = (userIds: string[], entries: TasteEntry[], ratings: TasteRating[], now = Date.now()): Blend => {
  const people = userIds.map(userId => ({userId, profile: buildProfile(userId, entries, ratings, now)}));
  const disliked = (key: string) => people.some(({profile}) => (profile.songs.get(key)?.score ?? 0) < 0);
  const fans = new Map<string, {song: RatedSong; score: number; people: string[]}>();
  for (const {userId, profile} of people) {
    for (const [key, {score, song}] of profile.songs) {
      if (score > 0 && !disliked(key)) {
        const known = fans.get(key) ?? {song, score: 0, people: []};
        // Two people who play it once each beat one who plays it all day.
        known.score += Math.min(score, 4);
        known.people.push(userId);
        fans.set(key, known);
      }
    }
  }

  const shared = [...fans.values()].filter(song => song.people.length > 1).sort((a, b) => b.people.length - a.people.length || b.score - a.score);
  const others = (userId: string, song: RatedSong) => average(people.filter(person => person.userId !== userId).map(({profile}) => {
    const most = Math.max(1, ...profile.artists.values());
    return (profile.artists.get(artistKey(song)) ?? 0) / most;
  }));
  // A favorite the others haven't added, by an artist they like if possible.
  const intros = people.map(({userId}) => [...fans.values()]
    .filter(song => song.people.length === 1 && song.people[0] === userId)
    .map(song => ({...song, score: song.score * (1 + others(userId, song.song))}))
    .sort((a, b) => b.score - a.score));

  const lists = [shared.slice(0, Math.floor(MAX_SONGS / 2)), ...intros];
  const songs: BlendSong[] = [];
  for (let turn = 0; songs.length < MAX_SONGS && lists.some(list => turn < list.length); turn++) {
    for (const list of lists) {
      const next = list[turn];
      if (next && songs.length < MAX_SONGS) {
        songs.push({...next.song, people: next.people});
      }
    }
  }

  const agreed = new Map<string, number>();
  for (const [key, score] of positive(people[0].profile.artists)) {
    agreed.set(key, Math.min(score, ...people.slice(1).map(({profile}) => profile.artists.get(key) ?? 0)));
  }

  const [top] = [...positive(agreed)].sort((a, b) => b[1] - a[1]);
  return {
    match: matchScore(people.map(({profile}) => profile)),
    songs,
    shared: songs.filter(song => song.people.length > 1).length,
    topArtist: top ? entries.find(entry => artistKey(entry) === top[0])?.artist ?? null : null,
  };
};

/** People who have added songs here, busiest first. */
export const blendPeople = async (guildId: string): Promise<Array<{userId: string; plays: number}>> => {
  const plays = new Map<string, number>();
  for (const entry of await fetchHistoryEntries({guildId, period: 'all'})) {
    if (!botUserIds.has(entry.requestedBy) && entry.source !== 'HLS') {
      plays.set(entry.requestedBy, (plays.get(entry.requestedBy) ?? 0) + 1);
    }
  }

  return [...plays].map(([userId, count]) => ({userId, plays: count})).sort((a, b) => b.plays - a.plays);
};

export const blendFor = async (guildId: string, rawIds: string[], nameOf: (userId: string) => string): Promise<Blend> => {
  const userIds = [...new Set(rawIds)].slice(0, MAX_BLEND_PEOPLE);
  if (userIds.length < 2) {
    throw new Error('pick at least two people');
  }

  const [entries, ratings] = await Promise.all([fetchHistoryEntries({guildId, period: 'all'}), fetchRatings(guildId)]);
  const quiet = userIds.find(userId => buildProfile(userId, entries, ratings).songs.size < MIN_SONGS_EACH);
  if (quiet) {
    throw new Error(`${nameOf(quiet)} needs to add at least ${MIN_SONGS_EACH} songs here first`);
  }

  return makeBlend(userIds, entries, ratings);
};
