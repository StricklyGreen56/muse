import type {REST} from 'discord.js';
import {MediaSource} from '../services/player-types.js';
import {spotifyMatch} from './spotify-links.js';
import {SPOTIFY_PNG, YOUTUBE_PNG} from './song-icon-images.js';

const FALLBACK = '🎵';
const images = {spotify: SPOTIFY_PNG, youtube: YOUTUBE_PNG};
const icons = new Map<keyof typeof images, string>();

/** Uses this app's own emoji for the logos, adding them the first time. Without them, lines show 🎵. */
export const loadSongIcons = async (rest: Pick<REST, 'get' | 'post'>, applicationId: string) => {
  const route = `/applications/${applicationId}/emojis` as const;
  const {items} = await rest.get(route) as {items: Array<{id: string; name: string}>};
  await Promise.all((Object.keys(images) as Array<keyof typeof images>).map(async key => {
    const name = `song_${key}`;
    const emoji = items.find(item => item.name === name)
      ?? await rest.post(route, {body: {name, image: `data:image/png;base64,${images[key]}`}}) as {id: string};
    icons.set(key, `<:${name}:${emoji.id}>`);
  }));
};

export const songIcon = (track: {title: string; url: string; source: string | MediaSource}) => {
  if (spotifyMatch(track)) {
    return icons.get('spotify') ?? FALLBACK;
  }

  return (track.source === MediaSource.Youtube || track.source === 'Youtube' ? icons.get('youtube') : undefined) ?? FALLBACK;
};
