import {randomUUID} from 'node:crypto';
import {GuildMember, PermissionFlagsBits} from 'discord.js';
import {prisma} from './db.js';
import {MediaSource} from '../services/player-types.js';
import type {QueuedSong, SongMetadata} from '../services/player-types.js';

export const MAX_PLAYLISTS_PER_SERVER = 100;
export const MAX_SONGS_PER_PLAYLIST = 500;
export const NAME_MAX = 50;

export interface PlaylistSongInput {
  title: string;
  artist: string;
  query: string;
  source: string;
  length: number;
  thumbnail?: string | null;
}

/** Normalizes a playlist name: trimmed, single spaces, length-capped. */
export const cleanPlaylistName = (name: string) => name.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);

/** A queued/playing song as something that can be played again later. */
export const songFromQueue = (song: QueuedSong): PlaylistSongInput => ({
  title: song.title,
  artist: song.artist,
  query: song.source === MediaSource.Youtube && /^[\w-]{11}$/.test(song.url) ? `https://www.youtube.com/watch?v=${song.url}` : song.url,
  source: MediaSource[song.source] ?? 'Youtube',
  length: song.length,
  thumbnail: song.thumbnailUrl,
});

/** Only the person who made a playlist, or a server manager, can change it. */
export const canEditPlaylist = (member: GuildMember | null | undefined, playlist: {createdBy: string}) => Boolean(member)
  && (member!.id === playlist.createdBy || member!.permissions.has(PermissionFlagsBits.ManageGuild));

export const listPlaylists = async (guildId: string) => {
  const playlists = await prisma.playlist.findMany({
    where: {guildId},
    include: {_count: {select: {songs: true}}},
    orderBy: {updatedAt: 'desc'},
  });
  return playlists.map(playlist => ({...playlist, songCount: playlist._count.songs}));
};

export const getPlaylist = async (guildId: string, idOrName: string) => {
  const playlist = await prisma.playlist.findFirst({
    where: {guildId, OR: [{id: idOrName}, {name: idOrName}]},
    include: {songs: {orderBy: {position: 'asc'}}},
  });
  if (playlist) {
    return playlist;
  }

  // Case-insensitive name match (SQLite's = is case-sensitive).
  const all = await prisma.playlist.findMany({where: {guildId}, select: {id: true, name: true}});
  const match = all.find(item => item.name.toLowerCase() === idOrName.trim().toLowerCase());
  return match ? prisma.playlist.findUnique({where: {id: match.id}, include: {songs: {orderBy: {position: 'asc'}}}}) : null;
};

export const requirePlaylist = async (guildId: string, idOrName: string) => {
  const playlist = await getPlaylist(guildId, idOrName);
  if (!playlist) {
    throw new Error(`there's no playlist called "${cleanPlaylistName(idOrName)}"`);
  }

  return playlist;
};

export const createPlaylist = async (guildId: string, rawName: string, userId: string, songs: PlaylistSongInput[] = []) => {
  const name = cleanPlaylistName(rawName);
  if (!name) {
    throw new Error('give the playlist a name');
  }

  if (await getPlaylist(guildId, name)) {
    throw new Error(`a playlist called "${name}" already exists`);
  }

  if (await prisma.playlist.count({where: {guildId}}) >= MAX_PLAYLISTS_PER_SERVER) {
    throw new Error(`this server already has ${MAX_PLAYLISTS_PER_SERVER} playlists; delete one first`);
  }

  const id = randomUUID();
  await prisma.playlist.create({
    data: {
      id,
      guildId,
      name,
      createdBy: userId,
      songs: {create: songs.slice(0, MAX_SONGS_PER_PLAYLIST).map((song, index) => ({...songRow(song, userId), position: index}))},
    },
  });
  return requirePlaylist(guildId, id);
};

/** Adds "(2)", "(3)" and so on when the name is taken. */
export const createPlaylistWithFreeName = async (guildId: string, wanted: string, userId: string, songs: PlaylistSongInput[]) => {
  let name = wanted.slice(0, NAME_MAX);
  // eslint-disable-next-line no-await-in-loop
  for (let n = 2; await getPlaylist(guildId, name); n++) {
    name = `${wanted.slice(0, NAME_MAX - 5)} (${n})`;
  }

  return createPlaylist(guildId, name, userId, songs);
};

const songRow = (song: PlaylistSongInput, userId: string) => ({
  id: randomUUID(),
  title: song.title.slice(0, 300),
  artist: song.artist.slice(0, 200),
  query: song.query.slice(0, 1000),
  source: song.source,
  length: Number.isFinite(song.length) ? song.length : 0,
  thumbnail: song.thumbnail ?? null,
  addedBy: userId,
});

/** Appends songs, skipping ones already in the playlist. Returns how many were added. */
export const addSongs = async (playlistId: string, songs: PlaylistSongInput[], userId: string) => {
  const existing = await prisma.playlistSong.findMany({where: {playlistId}, select: {query: true, position: true}});
  const have = new Set(existing.map(song => song.query));
  let next = existing.reduce((max, song) => Math.max(max, song.position + 1), 0);
  const fresh = songs.filter(song => {
    if (have.has(song.query)) {
      return false;
    }

    have.add(song.query);
    return true;
  }).slice(0, Math.max(0, MAX_SONGS_PER_PLAYLIST - existing.length));

  if (fresh.length > 0) {
    await prisma.$transaction([
      ...fresh.map(song => prisma.playlistSong.create({data: {...songRow(song, userId), playlistId, position: next++}})),
      prisma.playlist.update({where: {id: playlistId}, data: {updatedAt: new Date()}}),
    ]);
  }

  return {added: fresh.length, skipped: songs.length - fresh.length};
};

export const removeSongs = async (playlistId: string, songIds: string[]) => {
  const {count} = await prisma.playlistSong.deleteMany({where: {playlistId, id: {in: songIds}}});
  await prisma.playlist.update({where: {id: playlistId}, data: {updatedAt: new Date()}});
  return count;
};

export const renamePlaylist = async (guildId: string, playlistId: string, rawName: string) => {
  const name = cleanPlaylistName(rawName);
  if (!name) {
    throw new Error('give the playlist a name');
  }

  const clash = await getPlaylist(guildId, name);
  if (clash && clash.id !== playlistId) {
    throw new Error(`a playlist called "${name}" already exists`);
  }

  await prisma.playlist.update({where: {id: playlistId}, data: {name}});
  return name;
};

export const deletePlaylist = async (playlistId: string) => {
  await prisma.playlist.delete({where: {id: playlistId}});
};

export const MAX_IMPORT = 200;

export const songFromMetadata = (song: SongMetadata): PlaylistSongInput => ({
  title: song.title,
  artist: song.artist,
  query: song.source === MediaSource.Youtube && /^[\w-]{11}$/.test(song.url) ? `https://www.youtube.com/watch?v=${song.url}` : song.url,
  source: MediaSource[song.source] ?? 'Youtube',
  length: song.length,
  thumbnail: song.thumbnailUrl,
});

/**
 * Turns a Spotify / YouTube / SoundCloud / Bandcamp playlist (or album) link into a saved
 * server playlist, reusing the same lookup /play uses.
 */
export const importPlaylist = async ({guildId, userId, link, name, getSongs}: {
  guildId: string;
  userId: string;
  link: string;
  name?: string;
  getSongs: (query: string, limit: number) => Promise<[SongMetadata[], string]>;
}) => {
  const url = link.trim();
  if (!/^(https?:\/\/|spotify:)/.test(url)) {
    throw new Error('paste a Spotify, YouTube, SoundCloud or Bandcamp playlist or album link');
  }

  const [songs, note] = await getSongs(url, MAX_IMPORT);
  if (songs.length === 0) {
    throw new Error('couldn\'t read any songs from that link (is the playlist public?)');
  }

  const title = cleanPlaylistName(name ?? '') || cleanPlaylistName(songs[0].playlist?.title ?? '') || 'Imported playlist';
  let finalName = title;
  // Names are tried one at a time until a free one turns up.
  // eslint-disable-next-line no-await-in-loop
  for (let n = 2; await getPlaylist(guildId, finalName); n++) {
    finalName = cleanPlaylistName(`${title.slice(0, NAME_MAX - 4)} (${n})`);
  }

  const playlist = await createPlaylist(guildId, finalName, userId, songs.map(songFromMetadata));
  return {playlist, note};
};
