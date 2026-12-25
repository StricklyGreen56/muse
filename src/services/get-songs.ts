import {inject, injectable, optional} from 'inversify';
import * as spotifyURI from 'spotify-uri';
import {SongMetadata, QueuedPlaylist, MediaSource} from './player.js';
import {TYPES} from '../types.js';
import ffmpeg from 'fluent-ffmpeg';
import YoutubeAPI from './youtube-api.js';
import {isRadioQuery, stationSong} from './radio-browser.js';
import SpotifyAPI, {SpotifyTrack} from './spotify-api.js';
import {URL} from 'node:url';
import {getWebMetadata, YtDlpMediaUnavailableError} from '../utils/yt-dlp.js';
import {isDiscordAttachment, plainAttachmentUrl, signedAttachmentUrl} from '../utils/discord-attachments.js';
import {assertPublicUrl} from '../utils/public-url.js';
import debug from '../utils/debug.js';
import {rememberSpotify} from '../utils/spotify-links.js';
import pLimit from 'p-limit';

const PROBE_TIMEOUT_MICROSECONDS = 15_000_000;

// Sites that never serve audio at the page address, so yt-dlp reads them straight away.
const YT_DLP_HOSTS = /(^|\.)(bandcamp\.com|mixcloud\.com|vimeo\.com)$/;

class NoAudioError extends Error {}

/** "My_Song.mp3" -> "My Song" */
const fileTitle = (url: string) => {
  const {pathname, hostname} = new URL(url);
  let name = pathname.split('/').pop() ?? '';
  try {
    name = decodeURIComponent(name);
  } catch {}

  return name.replace(/\.\w{2,5}$/, '').replace(/_+/g, ' ').trim() || hostname;
};

const webPageProblem = ({hostname}: URL, detail: string) => {
  const site = hostname.replace(/^www\./, '');
  if (/logged-in|log ?in|sign in|--cookies|private/i.test(detail)) {
    return `${site} only plays that for people who are logged in, so I can't`;
  }

  if (detail.includes('DRM')) {
    return `${site} copy-protects that one, so I can't play it`;
  }

  if (/HTTP Error (404|410)/.test(detail)) {
    return `${site} says that page doesn't exist`;
  }

  return `I couldn't find anything to play at that ${site} link`;
};

@injectable()
export default class {
  private readonly youtubeAPI: YoutubeAPI;
  private readonly spotifyAPI?: SpotifyAPI;

  constructor(@inject(TYPES.Services.YoutubeAPI) youtubeAPI: YoutubeAPI, @inject(TYPES.Services.SpotifyAPI) @optional() spotifyAPI?: SpotifyAPI) {
    this.youtubeAPI = youtubeAPI;
    this.spotifyAPI = spotifyAPI;
  }

  async getSongs(query: string, playlistLimit: number, shouldSplitChapters: boolean): Promise<[SongMetadata[], string]> {
    const newSongs: SongMetadata[] = [];
    let extraMsg = '';
    let url: URL | undefined;

    // Test if it's a complete URL
    try {
      url = new URL(query);
    } catch (_: unknown) {
      url = undefined;
    }

    if (isRadioQuery(query)) {
      return [[await stationSong(query)], ''];
    }

    const supportedProtocols = ['http:', 'https:', 'spotify:'];

    if (!url || !supportedProtocols.includes(url.protocol)) {
      // Not a supported provider URL, so search YouTube as free text.
      const songs = await this.youtubeVideoSearch(query, shouldSplitChapters);

      if (songs) {
        newSongs.push(...songs);
      } else {
        throw new Error('that doesn\'t exist');
      }

      return [newSongs, extraMsg];
    }

    const YOUTUBE_HOSTS = [
      'www.youtube.com',
      'youtu.be',
      'youtube.com',
      'm.youtube.com',
      'music.youtube.com',
      'www.music.youtube.com',
    ];

    if (YOUTUBE_HOSTS.includes(url.host)) {
      // YouTube source
      if (url.searchParams.get('list')) {
        // YouTube playlist
        const songs = await this.youtubePlaylist(url.searchParams.get('list')!, shouldSplitChapters, playlistLimit);
        newSongs.push(...songs.slice(0, playlistLimit));
      } else {
        const songs = await this.youtubeVideo(url.href, shouldSplitChapters);

        if (songs) {
          newSongs.push(...songs);
        } else {
          throw new Error('that doesn\'t exist');
        }
      }
    } else if (['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com', 'on.soundcloud.com', 'snd.sc'].includes(url.host)) {
      newSongs.push(...(await this.ytDlpSource(url.href, playlistLimit, MediaSource.SoundCloud))[0]);
    } else if (url.protocol === 'spotify:' || url.host === 'open.spotify.com') {
      if (this.spotifyAPI === undefined) {
        throw new Error('Spotify is not enabled!');
      }

      const [convertedSongs, nSongsNotFound, totalSongs] = await this.spotifySource(query, playlistLimit, shouldSplitChapters);

      if (totalSongs > playlistLimit) {
        extraMsg = `a random sample of ${playlistLimit} songs was taken`;
      }

      if (totalSongs > playlistLimit && nSongsNotFound !== 0) {
        extraMsg += ' and ';
      }

      if (nSongsNotFound !== 0) {
        if (nSongsNotFound === 1) {
          extraMsg += '1 song was not found';
        } else {
          extraMsg += `${nSongsNotFound.toString()} songs were not found`;
        }
      }

      newSongs.push(...convertedSongs);
    } else {
      if (isDiscordAttachment(url.href)) {
        return [[await this.directMedia(url.href)], ''];
      }

      return YT_DLP_HOSTS.test(url.hostname)
        ? this.webPage(url, playlistLimit)
        : this.otherLink(url, playlistLimit);
    }

    return [newSongs, extraMsg];
  }

  private async youtubeVideoSearch(query: string, shouldSplitChapters: boolean): Promise<SongMetadata[]> {
    return this.youtubeAPI.search(query, shouldSplitChapters);
  }

  private async youtubeVideo(url: string, shouldSplitChapters: boolean): Promise<SongMetadata[]> {
    return this.youtubeAPI.getVideo(url, shouldSplitChapters);
  }

  private async youtubePlaylist(listId: string, shouldSplitChapters: boolean, playlistLimit: number): Promise<SongMetadata[]> {
    return this.youtubeAPI.getPlaylist(listId, shouldSplitChapters, playlistLimit);
  }

  private async spotifySource(url: string, playlistLimit: number, shouldSplitChapters: boolean): Promise<[SongMetadata[], number, number]> {
    if (this.spotifyAPI === undefined) {
      return [[], 0, 0];
    }

    const parsed = spotifyURI.parse(url);

    switch (parsed.type) {
      case 'album': {
        const [tracks, playlist] = await this.spotifyAPI.getAlbum(url, playlistLimit);
        return this.spotifyToYouTube(tracks, shouldSplitChapters, playlist);
      }

      case 'playlist': {
        const [tracks, playlist] = await this.spotifyAPI.getPlaylist(url, playlistLimit);
        return this.spotifyToYouTube(tracks, shouldSplitChapters, playlist);
      }

      case 'track': {
        const tracks = [await this.spotifyAPI.getTrack(url)];
        return this.spotifyToYouTube(tracks, shouldSplitChapters);
      }

      case 'artist': {
        const tracks = await this.spotifyAPI.getArtist(url, playlistLimit);
        return this.spotifyToYouTube(tracks, shouldSplitChapters);
      }

      default: {
        return [[], 0, 0];
      }
    }
  }

  /**
   * A pasted link that isn't from a known site: an audio file, a live stream,
   * or a page yt-dlp may know how to read.
   */
  private async otherLink(url: URL, playlistLimit: number): Promise<[SongMetadata[], string]> {
    await assertPublicUrl(url);

    try {
      return [[await this.directMedia(url.href)], ''];
    } catch (error: unknown) {
      // A picture or a silent clip opens fine, but there's nothing to hear.
      if (error instanceof NoAudioError) {
        throw error;
      }

      debug(`Not a direct media link, trying yt-dlp: ${error instanceof Error ? error.message : String(error)}`);
    }

    return this.webPage(url, playlistLimit);
  }

  private async directMedia(url: string): Promise<SongMetadata> {
    // Attachment links expire, so queue the permanent address and sign it again for playback.
    const isAttachment = isDiscordAttachment(url);
    const {format, streams} = await this.probe(await signedAttachmentUrl(url));
    if (streams && !streams.some(stream => stream.codec_type === 'audio')) {
      throw new NoAudioError('that file has no audio');
    }

    const tags = new Map([...(streams ?? []), format]
      .flatMap(part => Object.entries((part?.tags ?? {}) as Record<string, unknown>))
      .map(([name, value]) => [name.toLowerCase(), String(value).trim()]));
    const length = Number(format?.duration);
    const shared = {url: isAttachment ? plainAttachmentUrl(url) : url, offset: 0, playlist: null, thumbnailUrl: null};

    // Files know how long they are; a stream that never ends doesn't.
    if (!Number.isFinite(length) || length <= 0) {
      if (isAttachment) {
        throw new Error('I couldn\'t read that file');
      }

      return {...shared, source: MediaSource.HLS, isLive: true, title: tags.get('icy-name') || url, artist: url, length: 0}; // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
    }

    return {
      ...shared,
      source: MediaSource.File,
      isLive: false,
      title: tags.get('title') || fileTitle(url), // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
      artist: tags.get('artist') || (isAttachment ? 'Discord file' : new URL(url).hostname), // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
      length,
    };
  }

  private async probe(url: string): Promise<Partial<ffmpeg.FfprobeData>> {
    return new Promise((resolve, reject) => {
      ffmpeg(url).ffprobe(['-v', 'error', '-rw_timeout', String(PROBE_TIMEOUT_MICROSECONDS)], (error: unknown, data) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(data);
      });
    });
  }

  private async webPage(url: URL, playlistLimit: number): Promise<[SongMetadata[], string]> {
    let result: [SongMetadata[], number];
    try {
      result = await this.ytDlpSource(url.href, playlistLimit, MediaSource.Web);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`Could not read a link from ${url.hostname}: ${detail.replace(/https?:\/\/\S+/g, '[URL]').slice(0, 300)}`);
      throw new Error(webPageProblem(url, detail));
    }

    const [songs, missing] = result;
    return [songs, missing > 0 && songs.length > 0 ? `${missing} song${missing === 1 ? '' : 's'} couldn't be loaded` : ''];
  }

  /** Songs from a SoundCloud, Bandcamp, Mixcloud, Vimeo... page, and how many of them couldn't be read. */
  private async ytDlpSource(url: string, playlistLimit: number, source: MediaSource): Promise<[SongMetadata[], number]> {
    const metadata = await getWebMetadata(url, playlistLimit);
    const siteName = source === MediaSource.SoundCloud ? 'SoundCloud' : new URL(url).hostname.replace(/^www\./, '');
    const playlist = metadata.entries ? {title: metadata.title ?? `${siteName} playlist`, source: url} : null;
    const tracks = (metadata.entries ?? [metadata]).slice(0, playlistLimit);

    const limit = pLimit(4);
    const songs = await Promise.all(tracks.map(async track => limit(async () => {
      if (!track) {
        return [];
      }

      // Keep the page URL in the queue; signed audio URLs must be resolved at playback time.
      const trackUrl = playlist ? track.webpage_url ?? track.url : url;
      if (!trackUrl) {
        return [];
      }

      // Flat playlist entries can contain only a URL, with no title or duration.
      let details;
      try {
        details = playlist ? await getWebMetadata(trackUrl, 1) : track;
      } catch (error: unknown) {
        if (error instanceof YtDlpMediaUnavailableError || source === MediaSource.Web) {
          return [];
        }

        throw error;
      }

      if (details.entries || !details.title) {
        return [];
      }

      const length = Math.max(0, details.duration ?? 0);
      return [{
        url: trackUrl,
        source,
        // Without a length there is nothing to seek in or cache, so treat it like a stream.
        isLive: source === MediaSource.Web && (Boolean(details.is_live) || length === 0),
        // Bandcamp titles repeat the artist ("C418 - Sweden"); the track name doesn't.
        title: (source === MediaSource.Web ? details.track : undefined) ?? details.title,
        artist: details.artist ?? details.uploader ?? siteName,
        length,
        offset: 0,
        playlist,
        thumbnailUrl: details.thumbnail ?? null,
      }];
    })));
    const found = songs.flat();
    return [found, tracks.length - found.length];
  }

  private async spotifyToYouTube(tracks: SpotifyTrack[], shouldSplitChapters: boolean, playlist?: QueuedPlaylist | undefined): Promise<[SongMetadata[], number, number]> {
    const promisedResults = tracks.map(async track => this.youtubeAPI.search(`"${track.name}" "${track.artist}"`, shouldSplitChapters));
    const searchResults = await Promise.allSettled(promisedResults);

    let nSongsNotFound = 0;

    // Count songs that couldn't be found
    const songs: SongMetadata[] = searchResults.reduce((accum: SongMetadata[], result, index) => {
      if (result.status === 'fulfilled') {
        const {id, name, artist, art} = tracks[index];
        // More than one result means the video was split into chapters.
        if (id && result.value.length === 1) {
          rememberSpotify(result.value[0], {title: name, artist, url: `https://open.spotify.com/track/${id}`, art});
        }

        if (result.value.length === 0) {
          nSongsNotFound++;
        }

        for (const v of result.value) {
          accum.push({
            ...v,
            ...(playlist ? {playlist} : {}),
          });
        }
      } else {
        nSongsNotFound++;
      }

      return accum;
    }, []);

    return [songs, nSongsNotFound, tracks.length];
  }
}
