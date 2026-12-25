import type {REST} from 'discord.js';
import {MediaSource} from '../services/player-types.js';
import {spotifyMatch} from './spotify-links.js';
import {BUTTON_PNGS, SPOTIFY_PNG, YOUTUBE_PNG} from './song-icon-images.js';

const images = {spotify: SPOTIFY_PNG, youtube: YOUTUBE_PNG, ...BUTTON_PNGS};
type IconName = keyof typeof images;

const FALLBACKS: Record<IconName, string> = {spotify: '🎵', youtube: '🎵', previous: '⏮️', next: '⏭️', pause: '⏸️', play: '▶️', add: '➕', like: '👍', dislike: '👎'};
const icons = new Map<IconName, {id: string; name: string}>();

/** Uses this app's own emoji for logos and buttons, adding them the first time. Without them, normal emoji show. */
export const loadSongIcons = async (rest: Pick<REST, 'get' | 'post'>, applicationId: string) => {
  const route = `/applications/${applicationId}/emojis` as const;
  const {items} = await rest.get(route) as {items: Array<{id: string; name: string}>};
  await Promise.all((Object.keys(images) as IconName[]).map(async key => {
    const name = `song_${key}`;
    const emoji = items.find(item => item.name === name)
      ?? await rest.post(route, {body: {name, image: `data:image/png;base64,${images[key]}`}}) as {id: string};
    icons.set(key, {id: emoji.id, name});
  }));
};

export const buttonIcon = (key: IconName): {id?: string; name: string} => icons.get(key) ?? {name: FALLBACKS[key]};

export const songIcon = (track: {title: string; url: string; source: string | MediaSource}) => {
  const isYoutube = track.source === MediaSource.Youtube || track.source === 'Youtube';
  const icon = icons.get(spotifyMatch(track) ? 'spotify' : 'youtube');
  return icon && (isYoutube || spotifyMatch(track)) ? `<:${icon.name}:${icon.id}>` : FALLBACKS.spotify;
};
