import {randomUUID} from 'node:crypto';
import {prisma} from './db.js';
import {songHash, songIdentity} from './song-identity.js';

export type Rating = -1 | 0 | 1;

export interface RatedSong {
  title: string;
  artist: string;
  url: string; // YouTube video ID, or a link, like in the history
  source: string;
  length: number;
}

export interface SavedRating extends RatedSong {
  userId: string;
  songKey: string;
  value: number;
  updatedAt: Date;
}

const MAX_COUNTED = 500;
// Likes per song, so the player card can show them without waiting for the database.
const likes = new Map<string, number>();
const countKey = (guildId: string, song: Pick<RatedSong, 'title' | 'artist'>) => `${guildId}|${songIdentity(song)}`;

export const likeCount = (guildId: string, song: Pick<RatedSong, 'title' | 'artist'>): number => likes.get(countKey(guildId, song)) ?? 0;

export const rateButtonId = (value: 'up' | 'down', song: Pick<RatedSong, 'title' | 'artist'>) => `rate:${value}:${songHash(song)}`;

/** What everyone thinks of a song. Also refreshes the number on the card. */
export const songRatings = async (guildId: string, song: Pick<RatedSong, 'title' | 'artist'>, userId?: string): Promise<{likes: number; mine: Rating}> => {
  const ratings = await prisma.songRating.findMany({where: {guildId, songKey: songIdentity(song)}, select: {userId: true, value: true}});
  const count = ratings.filter(rating => rating.value > 0).length;
  const key = countKey(guildId, song);
  likes.delete(key);
  likes.set(key, count);
  if (likes.size > MAX_COUNTED) {
    likes.delete(likes.keys().next().value as string);
  }

  return {likes: count, mine: (ratings.find(rating => rating.userId === userId)?.value ?? 0) as Rating};
};

/** Saves a like (1) or dislike (-1); 0 takes it back. */
export const rateSong = async (guildId: string, userId: string, song: RatedSong, value: Rating) => {
  const songKey = songIdentity(song);
  if (value === 0) {
    await prisma.songRating.deleteMany({where: {guildId, userId, songKey}});
  } else {
    const data = {
      title: song.title.slice(0, 300), artist: song.artist.slice(0, 200), url: song.url.slice(0, 1000), source: song.source,
      length: Number.isFinite(song.length) ? song.length : 0, value,
    };
    await prisma.songRating.upsert({
      where: {guildId_userId_songKey: {guildId, userId, songKey}},
      create: {id: randomUUID(), guildId, userId, songKey, ...data},
      update: data,
    });
  }

  return songRatings(guildId, song, userId);
};

export const fetchRatings = async (guildId: string, userId?: string): Promise<SavedRating[]> => prisma.songRating.findMany({
  where: {guildId, ...(userId ? {userId} : {})},
  orderBy: {updatedAt: 'desc'},
});
