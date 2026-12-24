import {aggregateSongs, cleanArtist, computeStats, fetchHistoryEntries} from '../utils/history.js';
import type {PlaylistSongInput} from '../utils/playlists.js';
import type SpotifyCatalog from './spotify-catalog.js';
import {aiMixReady} from './ai-mix-ready.js';
import {findAlternativeVersions, type AlternativeVersion} from './youtube-api.js';

// Cloudflare Workers AI: free up to a daily allowance, which covers a few dozen mixes.
const DEFAULT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const MIX_SIZE = 25;
const ASK_FOR = 32; // Some won't exist or won't be found.
const PROMPT_MAX = 300;

export interface Suggestion {
  title: string;
  artist: string;
}

export interface Mix {
  name: string;
  songs: PlaylistSongInput[];
  missing: number;
}

export type MixCatalog = Pick<SpotifyCatalog, 'findTrack'>;

const text = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Reads the model's answer. It's asked for JSON, but may wrap it in words or get cut off, so keep every whole song. */
export const parseSuggestions = (answer: unknown): {name: string; songs: Suggestion[]} => {
  const raw = typeof answer === 'string' ? answer : JSON.stringify(answer ?? '');
  const seen = new Set<string>();
  const songs: Suggestion[] = [];
  for (const [chunk] of raw.matchAll(/\{[^{}]*\}/g)) {
    try {
      const item = JSON.parse(chunk) as Record<string, unknown>;
      const song = {title: text(item.title, 150), artist: text(item.artist, 100)};
      const key = `${song.title}|${song.artist}`.toLowerCase();
      if (song.title && song.artist && !seen.has(key)) {
        seen.add(key);
        songs.push(song);
      }
    } catch {
      // Not a song.
    }
  }

  const name = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw)?.[1] ?? '';
  return {name: text(name.replace(/\\(.)/g, '$1'), 50), songs};
};

const askModel = async (messages: Array<{role: string; content: string}>, env: NodeJS.ProcessEnv): Promise<unknown> => {
  const model = env.CLOUDFLARE_AI_MODEL?.trim() ? env.CLOUDFLARE_AI_MODEL.trim() : DEFAULT_MODEL;
  let response: Response;
  try {
    response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID!.trim())}/ai/run/${model}`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${env.CLOUDFLARE_AI_TOKEN!.trim()}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({messages, max_tokens: 2500, temperature: 0.8}),
      signal: AbortSignal.timeout(90_000),
    });
  } catch {
    throw new Error('the AI didn\'t answer, try again in a minute');
  }

  const body = await response.json().catch(() => null) as null | {
    result?: {response?: unknown; choices?: Array<{message?: {content?: unknown}}>};
    errors?: Array<{message?: string}>;
  };
  if (!response.ok) {
    const reason = body?.errors?.[0]?.message ?? '';
    console.warn(`AI Mix: Cloudflare answered ${response.status} ${reason}`);
    if (response.status === 401 || response.status === 403) {
      throw new Error('Cloudflare refused the AI token. Check CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_TOKEN');
    }

    if (response.status === 429 || /neuron|allocation|limit/i.test(reason)) {
      throw new Error('today\'s free AI allowance is used up. It resets at midnight UTC');
    }

    throw new Error('the AI had a problem, try again in a minute');
  }

  return body?.result?.response ?? body?.result?.choices?.[0]?.message?.content;
};

const words = (value: string) => value.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/[([{].*?[)\]}]/g, ' ').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The first result that really is this song: the title's words are there, and so is the artist. */
export const matchVersion = (song: Suggestion, hits: AlternativeVersion[]): AlternativeVersion | undefined => {
  const titleWords = words(song.title);
  const artistWords = words(song.artist).filter(word => word !== 'the');
  return hits.find(hit => {
    const inTitle = new Set(words(hit.title));
    const inAll = new Set([...words(hit.channel), ...inTitle]);
    // "Kid Cudi" uploads as "KidCudiVEVO", so also look for the name without spaces.
    const joined = `${hit.channel} ${hit.title}`.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    return titleWords.length > 0 && titleWords.filter(word => inTitle.has(word)).length / titleWords.length >= 0.7
      && (artistWords.length === 0 || artistWords.some(word => inAll.has(word)) || joined.includes(artistWords.join('')));
  });
};

const seconds = (duration: string) => duration.split(':').reduce((total, part) => (total * 60) + (Number(part) || 0), 0);

const taste = async (guildId: string) => {
  const entries = await fetchHistoryEntries({guildId, period: 'all'});
  const top = aggregateSongs(entries, 'top').slice(0, 30);
  const artists = computeStats(entries).topArtists.slice(0, 15).map(({artist}) => artist);
  return {artists, songs: top.map(song => `${song.title} by ${cleanArtist(song.artist)}`)};
};

/** Prompt -> song list -> checked on Spotify (when set up) -> matched to uploads. Only song names are sent to the AI, never people. */
export const createMix = async ({guildId, prompt, catalog, onProgress = () => undefined, env = process.env}: {
  guildId: string;
  prompt: string; // Empty: based on what this server plays
  catalog?: MixCatalog;
  onProgress?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
}): Promise<Mix> => {
  if (!aiMixReady(env)) {
    throw new Error('AI Mix isn\'t set up yet: it needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_TOKEN');
  }

  const wish = text(prompt, PROMPT_MAX);
  const us = wish ? null : await taste(guildId);
  if (us && us.songs.length < 5) {
    throw new Error('there isn\'t enough history here yet. Play a few more songs, or describe what you want');
  }

  onProgress('Picking songs…');
  const answer = await askModel([
    {role: 'system', content: [
      `You make music playlists for a group of friends. Reply with JSON only: {"name": "short playlist name", "songs": [{"title": "...", "artist": "..."}]} with ${ASK_FOR} songs.`,
      'Only real, released songs, with their exact official title and main artist. Original studio versions, no covers, live, sped-up or clean edits.',
      'No repeats, and at most 2 songs per artist unless the request names an artist. Order them so they flow well.',
    ].join(' ')},
    {role: 'user', content: us
      ? `Our most played songs: ${us.songs.join('; ')}. Our top artists: ${us.artists.join(', ')}. Make a mix we would love: about a third from artists we already play (different songs than listed), the rest new to us.`
      : `Make a playlist for this request: ${wish}`},
  ], env);
  const {name, songs: suggestions} = parseSuggestions(answer);
  if (suggestions.length === 0) {
    throw new Error('the AI didn\'t come up with any songs. Try describing it differently');
  }

  const found: Array<PlaylistSongInput | null> = Array.from({length: suggestions.length}, () => null);
  let done = 0;
  onProgress(`Finding ${suggestions.length} songs…`);
  await Promise.all(suggestions.map(async (suggestion, index) => {
    // A Spotify outage shouldn't sink the mix, so only a clear "no such song" drops one here.
    const track = catalog ? await catalog.findTrack(suggestion.title, suggestion.artist).catch(() => undefined) : undefined;
    if (track !== null) {
      const song = track ? {title: track.title, artist: track.artists[0] ?? track.artist} : suggestion;
      const hit = matchVersion(song, await findAlternativeVersions(`${song.artist} ${song.title}`, undefined, 20).catch(() => []));
      found[index] = hit ? {
        title: song.title,
        artist: song.artist,
        query: `https://www.youtube.com/watch?v=${hit.id}`,
        source: 'Youtube',
        length: hit.duration ? seconds(hit.duration) : track?.length ?? 0,
        thumbnail: track?.art ?? `https://i.ytimg.com/vi/${hit.id}/mqdefault.jpg`,
      } : null;
    }

    done++;
    onProgress(`Finding songs… ${done}/${suggestions.length}`);
  }));

  const seen = new Set<string>();
  const matched = found.filter((song): song is PlaylistSongInput => {
    const isNew = song !== null && !seen.has(song.query);
    seen.add(song?.query ?? '');
    return isNew;
  });
  if (matched.length === 0) {
    throw new Error('couldn\'t find any of the AI\'s songs. Try again or describe it differently');
  }

  return {name: name ? name : wish ? wish.slice(0, 50) : 'Based on us', songs: matched.slice(0, MIX_SIZE), missing: suggestions.length - matched.length};
};
