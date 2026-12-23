import 'reflect-metadata';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const dependencyMocks = vi.hoisted(() => ({
  ffprobe: vi.fn(),
  shuffle: vi.fn((tracks: unknown[]) => tracks),
  getWebMetadata: vi.fn(),
  assertPublicUrl: vi.fn(),
}));

vi.mock('fluent-ffmpeg', () => ({
  default: vi.fn((url: string) => ({
    ffprobe: (options: string[], callback: (error: Error | null, data?: unknown) => void) => dependencyMocks.ffprobe(url, options, callback),
  })),
}));

vi.mock('array-shuffle', () => ({
  default: dependencyMocks.shuffle,
}));

vi.mock('../src/services/player.js', () => ({
  MediaSource: {Youtube: 0, HLS: 1, SoundCloud: 2, Web: 3, File: 4},
}));

vi.mock('../src/utils/yt-dlp.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/yt-dlp.js')>(),
  getWebMetadata: dependencyMocks.getWebMetadata,
}));

vi.mock('../src/utils/public-url.js', () => ({assertPublicUrl: dependencyMocks.assertPublicUrl}));

import GetSongs from '../src/services/get-songs.js';
import SpotifyAPI from '../src/services/spotify-api.js';
import {YtDlpMediaUnavailableError} from '../src/utils/yt-dlp.js';

const makeSong = (title: string, url = title.toLowerCase().replaceAll(' ', '-')) => ({
  title,
  artist: 'Artist',
  url,
  length: 180,
  offset: 0,
  playlist: null,
  isLive: false,
  thumbnailUrl: null,
  source: 0,
});

const makeGetSongsHarness = () => {
  const youtubeAPI = {
    search: vi.fn().mockResolvedValue([]),
    getVideo: vi.fn().mockResolvedValue([]),
    getPlaylist: vi.fn().mockResolvedValue([]),
  };
  const spotifyAPI = {
    getAlbum: vi.fn(),
    getPlaylist: vi.fn(),
    getTrack: vi.fn(),
    getArtist: vi.fn(),
  };

  return {
    getSongs: new GetSongs(youtubeAPI as never, spotifyAPI as never),
    spotifyAPI,
    youtubeAPI,
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  dependencyMocks.ffprobe.mockImplementation((_url, _options, callback) => callback(null, {}));
  dependencyMocks.shuffle.mockImplementation((tracks: unknown[]) => tracks);
});

describe('GetSongs provider routing', () => {
  it.each([
    'https://soundcloud.com/artist/track',
    'https://www.soundcloud.com/artist/track',
    'https://m.soundcloud.com/artist/track',
    'https://on.soundcloud.com/share-id',
    'https://snd.sc/share-id',
  ])('extracts SoundCloud metadata for %s without probing its HTML as audio', async url => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    dependencyMocks.getWebMetadata.mockResolvedValue({
      title: 'SoundCloud track', uploader: 'Uploader', duration: 181.7,
      webpage_url: 'https://soundcloud.com/artist/track',
      url: 'https://media.example/expired-signed-audio', thumbnail: 'https://images.example/art.jpg',
    });

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([[{
      title: 'SoundCloud track', artist: 'Uploader', length: 181.7, offset: 0,
      url, source: 2, isLive: false,
      playlist: null, thumbnailUrl: 'https://images.example/art.jpg',
    }], '']);
    expect(dependencyMocks.getWebMetadata).toHaveBeenCalledWith(url, 20);
    expect(dependencyMocks.ffprobe).not.toHaveBeenCalled();
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('caps SoundCloud playlists in source order and retains page URLs', async () => {
    const {getSongs} = makeGetSongsHarness();
    const url = 'https://soundcloud.com/artist/sets/album';
    dependencyMocks.getWebMetadata
      .mockResolvedValueOnce({title: 'Album', entries: [
        {url: 'https://soundcloud.com/artist/first'},
        {url: 'https://soundcloud.com/artist/second'},
      ]})
      .mockResolvedValueOnce({title: 'First', duration: 100});
    const [songs] = await getSongs.getSongs(url, 1, false);
    expect(songs).toEqual([expect.objectContaining({
      title: 'First', url: 'https://soundcloud.com/artist/first',
      source: 2, length: 100, playlist: {title: 'Album', source: url},
    })]);
    expect(dependencyMocks.getWebMetadata).toHaveBeenCalledWith(url, 1);
    expect(dependencyMocks.getWebMetadata).toHaveBeenCalledWith('https://soundcloud.com/artist/first', 1);
    expect(dependencyMocks.getWebMetadata).toHaveBeenCalledTimes(2);
  });

  it('propagates SoundCloud failures without falling back to ffprobe or a YouTube search', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    dependencyMocks.getWebMetadata.mockRejectedValue(new Error('SoundCloud unavailable'));
    await expect(getSongs.getSongs('https://soundcloud.com/artist/removed', 20, false))
      .rejects.toThrow('SoundCloud unavailable');
    expect(dependencyMocks.ffprobe).not.toHaveBeenCalled();
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it.each([
    'This video is DRM protected',
    'ERROR: [soundcloud] artist/removed: Unable to download JSON metadata: HTTP Error 404: Not Found',
  ])('retains playable SoundCloud playlist entries when another is unavailable: %s', async detail => {
    const {getSongs} = makeGetSongsHarness();
    dependencyMocks.getWebMetadata
      .mockResolvedValueOnce({title: 'Album', entries: [
        {url: 'https://soundcloud.com/artist/first'},
        {url: 'https://soundcloud.com/artist/protected'},
        {url: 'https://soundcloud.com/artist/last'},
      ]})
      .mockResolvedValueOnce({title: 'First', duration: 100})
      .mockRejectedValueOnce(new YtDlpMediaUnavailableError(detail))
      .mockResolvedValueOnce({title: 'Last', duration: 200});
    const [songs] = await getSongs.getSongs('https://soundcloud.com/artist/sets/album', 3, false);
    expect(songs.map(song => song.title)).toEqual(['First', 'Last']);
  });

  it('uses YouTube search for a free-text query', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const result = [makeSong('Search result')];
    youtubeAPI.search.mockResolvedValue(result);

    await expect(getSongs.getSongs('lofi beats', 20, true)).resolves.toEqual([result, '']);
    expect(youtubeAPI.search).toHaveBeenCalledWith('lofi beats', true);
    expect(youtubeAPI.getVideo).not.toHaveBeenCalled();
    expect(youtubeAPI.getPlaylist).not.toHaveBeenCalled();
  });

  it.each([
    'Queen:Bohemian Rhapsody',
    'C418: Sweden',
  ])('uses YouTube search for colon-bearing free text %s', async query => {
    const {getSongs, spotifyAPI, youtubeAPI} = makeGetSongsHarness();
    const result = [makeSong('Search result')];
    youtubeAPI.search.mockResolvedValue(result);

    await expect(getSongs.getSongs(query, 20, true)).resolves.toEqual([result, '']);
    expect(youtubeAPI.search).toHaveBeenCalledWith(query, true);
    expect(youtubeAPI.getVideo).not.toHaveBeenCalled();
    expect(youtubeAPI.getPlaylist).not.toHaveBeenCalled();
    expect(spotifyAPI.getTrack).not.toHaveBeenCalled();
    expect(dependencyMocks.ffprobe).not.toHaveBeenCalled();
  });

  it('routes a YouTube URL directly to the video provider', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const result = [makeSong('YouTube result', 'abcdefghijk')];
    const url = 'https://www.youtube.com/watch?v=abcdefghijk';
    youtubeAPI.getVideo.mockResolvedValue(result);

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([result, '']);
    expect(youtubeAPI.getVideo).toHaveBeenCalledWith(url, false);
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('routes a Spotify URL through Spotify metadata and YouTube conversion', async () => {
    const {getSongs, spotifyAPI, youtubeAPI} = makeGetSongsHarness();
    const result = [makeSong('Spotify result', 'spotify-result')];
    const url = 'spotify:track:track-id';
    spotifyAPI.getTrack.mockResolvedValue({name: 'Spotify song', artist: 'Spotify artist'});
    youtubeAPI.search.mockResolvedValue(result);

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([result, '']);
    expect(spotifyAPI.getTrack).toHaveBeenCalledWith(url);
    expect(youtubeAPI.search).toHaveBeenCalledWith('"Spotify song" "Spotify artist"', false);
    expect(youtubeAPI.search).not.toHaveBeenCalledWith(url, false);
  });

  it('routes a direct-stream URL through ffprobe', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const url = 'https://radio.example/live.m3u8';

    const [songs, extraMessage] = await getSongs.getSongs(url, 20, false);

    expect(songs).toEqual([expect.objectContaining({
      url,
      title: url,
      artist: url,
      isLive: true,
    })]);
    expect(extraMessage).toBe('');
    expect(dependencyMocks.ffprobe).toHaveBeenCalledWith(url, expect.arrayContaining(['-v', 'error']), expect.any(Function));
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('propagates a YouTube provider rejection without searching the literal URL', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const error = new Error('YouTube provider failed');
    const url = 'https://www.youtube.com/watch?v=abcdefghijk';
    youtubeAPI.getVideo.mockRejectedValue(error);
    youtubeAPI.search.mockResolvedValue([makeSong('Wrong fallback')]);

    await expect(getSongs.getSongs(url, 20, false)).rejects.toBe(error);
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('propagates a Spotify provider rejection without searching the literal URL', async () => {
    const {getSongs, spotifyAPI, youtubeAPI} = makeGetSongsHarness();
    const error = new Error('Spotify provider failed');
    const url = 'spotify:track:track-id';
    spotifyAPI.getTrack.mockRejectedValue(error);
    youtubeAPI.search.mockResolvedValue([makeSong('Wrong fallback')]);

    await expect(getSongs.getSongs(url, 20, false)).rejects.toBe(error);
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it.each([
    'http://radio.example/live.m3u8',
    'https://radio.example/live.m3u8',
  ])('reports an unplayable link for %s without searching the literal URL', async url => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    dependencyMocks.ffprobe.mockImplementation((_url, _options, callback) => callback(new Error('ffprobe failed')));
    dependencyMocks.getWebMetadata.mockRejectedValue(new Error('Unsupported URL'));
    youtubeAPI.search.mockResolvedValue([makeSong('Wrong fallback')]);

    await expect(getSongs.getSongs(url, 20, false)).rejects.toThrow('couldn\'t find anything to play at that radio.example link');
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });
});

describe('GetSongs web pages, files and attachments', () => {
  it.each([
    'https://c418.bandcamp.com/track/sweden',
    'https://www.mixcloud.com/NTSRadio/show/',
    'https://vimeo.com/22439234',
  ])('reads %s with yt-dlp without probing the page', async url => {
    const {getSongs} = makeGetSongsHarness();
    dependencyMocks.getWebMetadata.mockResolvedValue({title: 'C418 - Sweden', track: 'Sweden', artist: 'C418', duration: 215.5, thumbnail: 'https://f4.bcbits.com/a.jpg'});

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([[{
      title: 'Sweden', artist: 'C418', url, length: 215.5, offset: 0, source: 3, isLive: false, playlist: null, thumbnailUrl: 'https://f4.bcbits.com/a.jpg',
    }], '']);
    expect(dependencyMocks.ffprobe).not.toHaveBeenCalled();
  });

  it('queues the playable songs of an album and says how many were missing', async () => {
    const {getSongs} = makeGetSongsHarness();
    dependencyMocks.getWebMetadata
      .mockResolvedValueOnce({title: 'Album', entries: [{url: 'https://a.bandcamp.com/track/1'}, {url: 'https://a.bandcamp.com/track/2'}]})
      .mockResolvedValueOnce({title: 'One', duration: 10})
      .mockRejectedValueOnce(new Error('not streamable'));

    const [songs, message] = await getSongs.getSongs('https://a.bandcamp.com/album/x', 20, false);
    expect(songs).toEqual([expect.objectContaining({title: 'One', artist: 'a.bandcamp.com', playlist: {title: 'Album', source: 'https://a.bandcamp.com/album/x'}})]);
    expect(message).toBe('1 song couldn\'t be loaded');
  });

  it('treats a page without a length as a stream', async () => {
    const {getSongs} = makeGetSongsHarness();
    dependencyMocks.getWebMetadata.mockResolvedValue({title: 'On air', is_live: true});
    const [[song]] = await getSongs.getSongs('https://www.mixcloud.com/live/x/', 20, false);
    expect(song).toMatchObject({isLive: true, length: 0, source: 3});
  });

  it.each([
    ['The web client only works when logged-in. Use --cookies', 'logged in'],
    ['This format is DRM protected', 'copy-protects'],
    ['HTTP Error 404: Not Found', 'doesn\'t exist'],
  ])('explains a yt-dlp failure in plain words: %s', async (detail, expected) => {
    const {getSongs} = makeGetSongsHarness();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    dependencyMocks.getWebMetadata.mockRejectedValue(new Error(detail));
    await expect(getSongs.getSongs('https://vimeo.com/1', 20, false)).rejects.toThrow(expected);
  });

  it('queues a direct file with its tags and length, so it can be seeked', async () => {
    const {getSongs} = makeGetSongsHarness();
    dependencyMocks.ffprobe.mockImplementation((_url, _options, callback) => callback(null, {
      streams: [{codec_type: 'audio'}], format: {duration: 372.7, tags: {TITLE: 'Song 1', artist: 'SoundHelix'}},
    }));
    const url = 'https://files.example/My_Song.mp3';
    const [[song]] = await getSongs.getSongs(url, 20, false);
    expect(song).toMatchObject({title: 'Song 1', artist: 'SoundHelix', url, length: 372.7, source: 4, isLive: false});
    expect(dependencyMocks.getWebMetadata).not.toHaveBeenCalled();
  });

  it('names an untagged file after its file name', async () => {
    const {getSongs} = makeGetSongsHarness();
    dependencyMocks.ffprobe.mockImplementation((_url, _options, callback) => callback(null, {streams: [{codec_type: 'audio'}], format: {duration: 5}}));
    const [[song]] = await getSongs.getSongs('https://files.example/a/My_Song%20(demo).mp3?x=1', 20, false);
    expect(song).toMatchObject({title: 'My Song (demo)', artist: 'files.example'});
  });

  it('does not queue an image as a song', async () => {
    const {getSongs} = makeGetSongsHarness();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    dependencyMocks.ffprobe.mockImplementation((_url, _options, callback) => callback(null, {streams: [{codec_type: 'video'}], format: {}}));
    await expect(getSongs.getSongs('https://files.example/a.png', 20, false)).rejects.toThrow('no audio');
    expect(dependencyMocks.getWebMetadata).not.toHaveBeenCalled();
  });

  it('refuses links into the private network before opening them', async () => {
    const {getSongs} = makeGetSongsHarness();
    dependencyMocks.assertPublicUrl.mockRejectedValueOnce(new Error('private network'));
    await expect(getSongs.getSongs('http://192.168.1.1/a.mp3', 20, false)).rejects.toThrow('private network');
    expect(dependencyMocks.ffprobe).not.toHaveBeenCalled();
    expect(dependencyMocks.getWebMetadata).not.toHaveBeenCalled();
  });

  it('probes a Discord file through its signed link but queues the permanent one', async () => {
    const {getSongs} = makeGetSongsHarness();
    dependencyMocks.ffprobe.mockImplementation((_url, _options, callback) => callback(null, {streams: [{codec_type: 'audio'}], format: {duration: 60}}));
    const plain = 'https://cdn.discordapp.com/attachments/1/2/demo.mp3';
    const signed = `${plain}?ex=${Math.floor((Date.now() / 1000) + 86_400).toString(16)}&is=1&hm=abc`;
    const [[song]] = await getSongs.getSongs(signed, 20, false);
    expect(dependencyMocks.ffprobe.mock.calls[0][0]).toBe(signed);
    expect(song).toMatchObject({url: plain, title: 'demo', artist: 'Discord file', source: 4});
  });
});

describe('GetSongs collection limits and conversion accounting', () => {
  it('caps a YouTube playlist in source order', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const playlist = [makeSong('First'), makeSong('Second'), makeSong('Third')];
    youtubeAPI.getPlaylist.mockResolvedValue(playlist);

    await expect(getSongs.getSongs('https://www.youtube.com/playlist?list=PL123', 2, false))
      .resolves.toEqual([[playlist[0], playlist[1]], '']);
    expect(youtubeAPI.getPlaylist).toHaveBeenCalledWith('PL123', false, 2);
  });

  it('counts a fulfilled empty Spotify conversion as one song not found', async () => {
    const {getSongs, spotifyAPI, youtubeAPI} = makeGetSongsHarness();
    spotifyAPI.getTrack.mockResolvedValue({name: 'Missing song', artist: 'Missing artist'});
    youtubeAPI.search.mockResolvedValue([]);

    await expect(getSongs.getSongs('spotify:track:missing-id', 20, false))
      .resolves.toEqual([[], '1 song was not found']);
  });
});

describe('SpotifyAPI album pagination', () => {
  it('collects every album page before applying the configured sample limit', async () => {
    const firstTrack = {name: 'First', artists: [{name: 'First artist'}]};
    const secondTrack = {name: 'Second', artists: [{name: 'Second artist'}]};
    const spotify = {
      getAlbum: vi.fn().mockResolvedValue({
        body: {name: 'Album', href: 'https://open.spotify.com/album/album-id'},
      }),
      getAlbumTracks: vi.fn()
        .mockResolvedValueOnce({
          body: {
            items: [firstTrack],
            next: 'https://api.spotify.com/v1/albums/album-id/tracks?offset=1&limit=1',
          },
        })
        .mockResolvedValueOnce({
          body: {items: [secondTrack], next: null},
        }),
    };
    dependencyMocks.shuffle.mockImplementation((tracks: unknown[]) => [...tracks].reverse());
    const spotifyAPI = new SpotifyAPI({spotify} as never);

    await expect(spotifyAPI.getAlbum('spotify:album:album-id', 1)).resolves.toEqual([
      [{name: 'Second', artist: 'Second artist'}],
      {title: 'Album', source: 'https://open.spotify.com/album/album-id'},
    ]);
    expect(spotify.getAlbumTracks).toHaveBeenNthCalledWith(1, 'album-id', {limit: 50});
    expect(spotify.getAlbumTracks).toHaveBeenNthCalledWith(2, 'album-id', {limit: 1, offset: 1});
    expect(dependencyMocks.shuffle).toHaveBeenCalledWith([firstTrack, secondTrack]);
  });
});
