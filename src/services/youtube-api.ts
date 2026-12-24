import {inject, injectable} from 'inversify';
import {toSeconds, parse} from 'iso8601-duration';
import got, {Got} from 'got';
import pLimit from 'p-limit';
import {SongMetadata, QueuedPlaylist, MediaSource} from './player.js';
import {TYPES} from '../types.js';
import Config from './config.js';
import KeyValueCacheProvider from './key-value-cache.js';
import {ONE_HOUR_IN_SECONDS, ONE_MINUTE_IN_SECONDS} from '../utils/constants.js';
import {parseTime} from '../utils/time.js';
import getYouTubeID from 'get-youtube-id';
import {buildAudioFallbackQuery, rankAudioFallbackCandidates} from '../utils/youtube-audio-fallback.js';
import {execa} from 'execa';
import {getExecutable} from '../utils/yt-dlp.js';

// Set by the YouTube API service so search results can be filled in without injecting it everywhere.
let detailsKey = '';

interface SearchHit {
  id: string;
  title?: string;
  channel?: string;
}

const UNWANTED_VERSION_WORDS = ['lyrics', 'lyric', 'slowed', 'sped up', 'nightcore', 'reverb', 'live', 'reaction', 'karaoke', 'instrumental', 'cover', 'remix', '8d', 'bass boosted', '1 hour', 'loop'];

// Censored uploads: skipped for every search unless asked for by name.
const EDITED_VERSION_WORDS = ['clean', 'clean version', 'radio edit', 'radio version', 'edited', 'censored', 'tv edit', 'kidz bop'];

const hasWord = (text: string, word: string) => new RegExp(`\\b${word}\\b`).test(text);

/** A cover, live cut, lyric video, sped-up or censored upload, going by its title. */
export const isUnwantedVersion = (title: string) => [...UNWANTED_VERSION_WORDS, ...EDITED_VERSION_WORDS].some(word => hasWord(title.toLowerCase(), word));

/**
 * Orders search hits. Every search pushes clean / radio-edit uploads to the
 * bottom; Spotify tracks also prefer official audio over lyric videos, live
 * cuts, edits and covers.
 */
export const rankSearchHits = (hits: SearchHit[], spotifyQuery?: string, query = spotifyQuery ?? ''): string[] => {
  const wanted = query.toLowerCase();
  const score = (hit: SearchHit) => {
    const title = String(hit.title ?? '').toLowerCase();
    const channel = String(hit.channel ?? '').toLowerCase();
    let points = 0;
    for (const word of EDITED_VERSION_WORDS) {
      if (hasWord(title, word) && !wanted.includes(word)) {
        points -= 6;
      }
    }

    const wantsEdited = EDITED_VERSION_WORDS.some(word => wanted.includes(word));
    if (wantsEdited && EDITED_VERSION_WORDS.some(word => hasWord(title, word))) {
      points += 2;
    } else if (!wantsEdited && (hasWord(title, 'explicit') || hasWord(title, 'uncensored') || hasWord(title, 'dirty'))) {
      points += 1;
    }

    if (!spotifyQuery) {
      return points;
    }

    if (channel.endsWith(' - topic')) {
      points += 3;
    }

    if (title.includes('official audio')) {
      points += 2;
    } else if (title.includes('official')) {
      points += 1;
    }

    for (const word of UNWANTED_VERSION_WORDS) {
      if (hasWord(title, word) && !wanted.includes(word)) {
        points -= 3;
      }
    }

    return points;
  };

  return hits
    .map((hit, index) => ({hit, index, points: score(hit)}))
    .sort((a, b) => (b.points - a.points) || (a.index - b.index))
    .map(({hit}) => hit.id);
};

const ytDlpSearchLimit = pLimit(3);

const searchWithYtDlp = async (target: string): Promise<SearchHit[]> => {
  try {
    const {stdout} = await execa(getExecutable(), ['--flat-playlist', '-I', '1:5', '--print', '%(id)s|||%(title)s|||%(channel)s', target], {timeout: 30_000});
    return stdout.split('\n')
      .map(line => line.trim().split('|||'))
      .filter(([id]) => /^[\w-]{11}$/.test(id ?? ''))
      .map(([id, title, channel]) => ({id, title, channel}));
  } catch {
    return [];
  }
};

interface VideoDetailsResponse {
  id: string;
  contentDetails: {
    videoId: string;
    duration: string;
    contentRating?: {
      ytRating?: string;
    };
  };
  snippet: {
    title: string;
    channelTitle: string;
    liveBroadcastContent: string;
    description: string;
    thumbnails: {
      medium: {
        url: string;
      };
    };
  };
}

interface PlaylistResponse {
  id: string;
  contentDetails: {
    itemCount: number;
  };
  snippet: {
    title: string;
  };
}

interface PlaylistItemsResponse {
  items: PlaylistItem[];
  nextPageToken?: string;
}

interface PlaylistItem {
  id: string;
  contentDetails: {
    videoId: string;
  };
}

interface SearchResponse {
  items: SearchItem[];
}

interface SearchItem {
  id: {
    videoId: string;
  };
  snippet?: {
    title?: string;
    channelTitle?: string;
  };
}

@injectable()
export default class {
  private readonly youtubeKey: string;
  private readonly cache: KeyValueCacheProvider;
  private readonly got: Got;
  private readonly videoDetailsLimit = pLimit(3);

  constructor(@inject(TYPES.Config) config: Config, @inject(TYPES.KeyValueCache) cache: KeyValueCacheProvider) {
    this.youtubeKey = config.YOUTUBE_API_KEY;
    detailsKey = this.youtubeKey;
    this.cache = cache;

    this.got = got.extend({
      prefixUrl: 'https://www.googleapis.com/youtube/v3/',
      searchParams: {
        key: this.youtubeKey,
        responseType: 'json',
      },
    });
  }

  async search(query: string, shouldSplitChapters: boolean): Promise<SongMetadata[]> {
    const ids = await this.searchVideoIDs(query);

    if (ids.length === 0) {
      return [];
    }

    const videos = await this.getVideosByID(ids);
    const firstVideo = ids
      .map(id => videos.find(video => video.id === id))
      .find(Boolean);

    return firstVideo
      ? this.getMetadataFromVideo({video: firstVideo, shouldSplitChapters})
      : [];
  }

  async findAudioFallback(song: SongMetadata): Promise<SongMetadata | null> {
    if (song.source !== MediaSource.Youtube || song.isLive) {
      return null;
    }

    const query = buildAudioFallbackQuery(song);
    if (!query) {
      return null;
    }

    const ids = (await this.searchVideoIDs(query, {videoCategoryId: '10'}))
      .filter(id => id !== song.url);
    if (ids.length === 0) {
      return null;
    }

    const videos = await this.getVideosByID(ids);
    const candidates = ids
      .map(id => videos.find(video => video.id === id))
      .filter((video): video is VideoDetailsResponse => (
        Boolean(video)
        && video!.contentDetails.contentRating?.ytRating !== 'ytAgeRestricted'
      ))
      .flatMap(video => this.getMetadataFromVideo({video, shouldSplitChapters: false}));

    return rankAudioFallbackCandidates(song, candidates).at(0) ?? null;
  }

  async getVideo(url: string, shouldSplitChapters: boolean): Promise<SongMetadata[]> {
    const videoId = url.length === 11 ? url : getYouTubeID(url);

    if (!videoId) {
      throw new Error('Video could not be found.');
    }

    const result = await this.getVideosByID([videoId]);
    const video = result.at(0);

    if (!video) {
      throw new Error('Video could not be found.');
    }

    return this.getMetadataFromVideo({video, shouldSplitChapters});
  }

  async getPlaylist(listId: string, shouldSplitChapters: boolean, playlistLimit = Number.POSITIVE_INFINITY): Promise<SongMetadata[]> {
    if (playlistLimit < 1) {
      return [];
    }

    const playlistParams = {
      searchParams: {
        part: 'id, snippet, contentDetails',
        id: listId,
      },
    };
    const {items: playlists} = await this.cache.wrap(
      async () => this.got('playlists', playlistParams).json() as Promise<{items: PlaylistResponse[]}>,
      playlistParams,
      {
        expiresIn: ONE_MINUTE_IN_SECONDS,
      },
    );

    const playlist = playlists.at(0)!;

    if (!playlist) {
      throw new Error('Playlist could not be found.');
    }

    const queuedPlaylist = {title: playlist.snippet.title, source: playlist.id};
    const songsToReturn: SongMetadata[] = [];
    const requestedPageTokens = new Set<string>();

    let nextToken: string | undefined;

    do {
      if (nextToken) {
        requestedPageTokens.add(nextToken);
      }

      const playlistItemsParams = {
        searchParams: {
          part: 'id, contentDetails',
          playlistId: listId,
          maxResults: String(Math.min(50, Math.max(1, Math.floor(playlistLimit - songsToReturn.length)))),
          pageToken: nextToken,
        },
      };

      // eslint-disable-next-line no-await-in-loop
      const {items, nextPageToken} = await this.cache.wrap(
        async () => this.got('playlistItems', playlistItemsParams).json() as Promise<PlaylistItemsResponse>,
        playlistItemsParams,
        {
          expiresIn: ONE_MINUTE_IN_SECONDS,
        },
      );

      nextToken = nextPageToken;
      if (items.length === 0) {
        continue;
      }

      // Finish this page before fetching another: unavailable videos do not count
      // toward the limit, while each split chapter does.
      // eslint-disable-next-line no-await-in-loop
      const videoDetails = await this.getVideosByID(items.map(item => item.contentDetails.videoId));
      for (const video of items) {
        try {
          const tracks = this.getMetadataFromVideo({
            video: videoDetails.find(item => item.id === video.contentDetails.videoId)!,
            queuedPlaylist,
            shouldSplitChapters,
          });
          songsToReturn.push(...tracks.slice(0, playlistLimit - songsToReturn.length));
        } catch (_: unknown) {
          // Private and deleted videos can be missing metadata or a duration.
        }

        if (songsToReturn.length >= playlistLimit) {
          return songsToReturn;
        }
      }
    } while (nextToken && !requestedPageTokens.has(nextToken));

    return songsToReturn;
  }

  private getMetadataFromVideo({
    video,
    queuedPlaylist,
    shouldSplitChapters,
  }: {
    video: VideoDetailsResponse; // | YoutubePlaylistItem;
    queuedPlaylist?: QueuedPlaylist;
    shouldSplitChapters?: boolean;
  }): SongMetadata[] {
    const base: SongMetadata = {
      source: MediaSource.Youtube,
      title: video.snippet.title,
      artist: video.snippet.channelTitle,
      length: toSeconds(parse(video.contentDetails.duration)),
      offset: 0,
      url: video.id,
      playlist: queuedPlaylist ?? null,
      isLive: video.snippet.liveBroadcastContent === 'live',
      thumbnailUrl: video.snippet.thumbnails.medium.url,
    };

    if (!shouldSplitChapters) {
      return [base];
    }

    const chapters = this.parseChaptersFromDescription(video.snippet.description, base.length);

    if (!chapters) {
      return [base];
    }

    const tracks: SongMetadata[] = [];

    for (const [label, {offset, length}] of chapters) {
      tracks.push({
        ...base,
        offset,
        length,
        title: `${label} (${base.title})`,
      });
    }

    return tracks;
  }

  private parseChaptersFromDescription(description: string, videoDurationSeconds: number) {
    const chapters: Array<[string, {offset: number; length: number}]> = [];
    let foundFirstTimestamp = false;

    const foundTimestamps: Array<{name: string; offset: number}> = [];
    for (const line of description.split('\n')) {
      const timestamps = Array.from(line.matchAll(/(?:\d+:)+\d+/g));
      if (timestamps?.length !== 1) {
        continue;
      }

      if (!foundFirstTimestamp) {
        if (/^0+(?::0+)+$/u.test(timestamps[0][0])) {
          foundFirstTimestamp = true;
        } else {
          continue;
        }
      }

      const timestamp = timestamps[0][0];
      const seconds = parseTime(timestamp);
      const chapterName = line.split(timestamp)[1].trim();

      foundTimestamps.push({name: chapterName, offset: seconds});
    }

    const hasInvalidChapter = foundTimestamps.some(({name, offset}, index) => (
      !name
      || offset >= videoDurationSeconds
      || (index > 0 && offset <= foundTimestamps[index - 1].offset)
    ));

    if (foundTimestamps.length === 0 || hasInvalidChapter) {
      return null;
    }

    for (const [i, {name, offset}] of foundTimestamps.entries()) {
      chapters.push([name, {
        offset,
        length: i === foundTimestamps.length - 1
          ? videoDurationSeconds - offset
          : foundTimestamps[i + 1].offset - offset,
      }]);
    }

    return chapters;
  }

  private async searchVideoIDs(query: string, options: {videoCategoryId?: string} = {}): Promise<string[]> {
    const searchParams: Record<string, string> = {
      part: 'snippet',
      q: query,
      type: 'video',
      maxResults: '10',
    };

    if (options.videoCategoryId) {
      searchParams.videoCategoryId = options.videoCategoryId;
    }

    const params = {searchParams};
    // Spotify tracks arrive as: "Song name" "Artist"
    const isSpotify = /^".*" ".*"$/.test(query.trim());
    const plain = query.replace(/"/g, ' ').replace(/\s+/g, ' ').trim();
    let results: SearchHit[] = [];
    try {
      const {items} = await this.cache.wrap(
        async () => this.got('search', params).json() as Promise<SearchResponse>,
        params,
        {
          expiresIn: ONE_HOUR_IN_SECONDS,
        },
      );
      results = (items ?? [])
        .filter(item => Boolean(item.id?.videoId))
        .map(item => ({id: item.id.videoId, title: item.snippet?.title, channel: item.snippet?.channelTitle}));
    } catch (error: unknown) {
      const status = (error as {response?: {statusCode?: number}})?.response?.statusCode ?? '';
      console.error(`YouTube API search failed, using yt-dlp instead: ${status} ${error instanceof Error ? error.message : String(error)}`);
    }

    if (results.length > 0) {
      return rankSearchHits(results, isSpotify ? plain : undefined, plain);
    }

    // The API misses some songs (and has a daily search cap). yt-dlp searches like youtube.com does.
    const music = `https://music.youtube.com/search?q=${encodeURIComponent(plain)}#songs`;
    const regular = `ytsearch5:${plain}`;
    const targets = isSpotify ? [music, regular] : [regular, music];
    const found = await ytDlpSearchLimit(async () => {
      for (const target of targets) {
        // eslint-disable-next-line no-await-in-loop
        const hits = await searchWithYtDlp(target);
        if (hits.length > 0) {
          return hits;
        }
      }

      return [];
    });

    if (found.length === 0) {
      console.error(`yt-dlp fallback found nothing for: ${plain}`);
      return [];
    }

    console.log(`yt-dlp fallback found ${found.length} result(s) for: ${plain}`);
    return rankSearchHits(found, isSpotify ? plain : undefined, plain);
  }

  private async getVideosByID(videoIDs: string[]): Promise<VideoDetailsResponse[]> {
    const p = {
      searchParams: {
        part: 'id, snippet, contentDetails',
        id: videoIDs.join(','),
      },
    };

    const {items: videos} = await this.cache.wrap(
      async () => this.videoDetailsLimit(async () => this.got('videos', p).json() as Promise<{items: VideoDetailsResponse[]}>),
      p,
      {
        expiresIn: ONE_HOUR_IN_SECONDS,
      },
    );
    return videos;
  }
}

export interface AlternativeVersion {
  id: string;
  title: string;
  channel: string;
  duration: string;
}

/** Strip upload noise so a search finds the song itself, not this exact upload. */
export const cleanSongQuery = (title: string, artist: string) => {
  const cleanTitle = title
    .replace(/[([{][^)\]}]*(official|lyric|lyrics|video|audio|visualizer|hd|hq|4k|remaster(ed)?|explicit|clean)[^)\]}]*[)\]}]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanArtist = artist.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();
  const titleHasArtist = cleanArtist && cleanTitle.toLowerCase().includes(cleanArtist.toLowerCase());
  return `${cleanTitle}${titleHasArtist || !cleanArtist ? '' : ` ${cleanArtist}`}`.trim();
};

/** Seconds (or "245.0") as m:ss / h:mm:ss, the way YouTube shows lengths. */
export const formatDuration = (seconds: number) => {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return '';
  }

  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

/**
 * YouTube Music search results from yt-dlp only carry an id and a title, so the
 * artist and length come back blank. One videos.list call (1 quota unit for up
 * to 50 videos) fills them in.
 */
const fillMissingDetails = async (hits: AlternativeVersion[]) => {
  const missing = hits.filter(hit => !hit.channel || !hit.duration || hit.title === 'Untitled').map(hit => hit.id);
  if (missing.length === 0 || !detailsKey) {
    return;
  }

  try {
    const response = await got('https://www.googleapis.com/youtube/v3/videos', {
      searchParams: {part: 'snippet,contentDetails', id: missing.slice(0, 50).join(','), key: detailsKey},
      timeout: {request: 10_000},
    }).json<{items?: Array<{id: string; snippet?: {title?: string; channelTitle?: string}; contentDetails?: {duration?: string}}>}>();

    const byId = new Map((response.items ?? []).map(item => [item.id, item]));
    for (const hit of hits) {
      const item = byId.get(hit.id);
      if (!item) {
        continue;
      }

      if (!hit.channel && item.snippet?.channelTitle) {
        hit.channel = item.snippet.channelTitle;
      }

      if (hit.title === 'Untitled' && item.snippet?.title) {
        hit.title = item.snippet.title;
      }

      if (!hit.duration && item.contentDetails?.duration) {
        try {
          hit.duration = formatDuration(toSeconds(parse(item.contentDetails.duration)));
        } catch {
          // Live streams and premieres have no usable length.
        }
      }
    }
  } catch (error: unknown) {
    console.error(`Could not look up artist/length for search results: ${error instanceof Error ? error.message : String(error)}`);
  }
};

/** Other uploads of a song from YouTube Music and YouTube, without using the API quota for the search itself. */
export const findAlternativeVersions = async (query: string, excludeId?: string, limit = 10): Promise<AlternativeVersion[]> => {
  const targets = [
    `https://music.youtube.com/search?q=${encodeURIComponent(query)}#songs`,
    `ytsearch10:${query}`,
  ];
  const results = await ytDlpSearchLimit(async () => Promise.all(targets.map(async target => {
    try {
      const {stdout} = await execa(getExecutable(), ['--flat-playlist', '-I', '1:10', '--print', '%(id)s|||%(title)s|||%(channel,uploader)s|||%(duration)s', target], {timeout: 30_000});
      return stdout.split('\n')
        .map(line => line.trim().split('|||'))
        .filter(([id]) => /^[\w-]{11}$/.test(id ?? ''))
        .map(([id, title, channel, duration]) => ({
          id,
          title: title && title !== 'NA' ? title : 'Untitled',
          channel: channel && channel !== 'NA' ? channel : '',
          duration: duration && duration !== 'NA' ? formatDuration(Number(duration)) : '',
        }));
    } catch {
      return [];
    }
  })));

  const seen = new Set(excludeId ? [excludeId] : []);
  const flat = results.flat();
  const order = rankSearchHits(flat, undefined, query);
  flat.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const picked = flat.filter(hit => {
    if (seen.has(hit.id)) {
      return false;
    }

    seen.add(hit.id);
    return true;
  }).slice(0, limit);

  await fillMissingDetails(picked);
  return picked;
};
