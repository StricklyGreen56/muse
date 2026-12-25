import {createServer, IncomingMessage, ServerResponse} from 'node:http';
import {randomBytes} from 'node:crypto';
import {readFile, writeFile, rename, mkdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client, Guild, GuildMember, PermissionFlagsBits, VoiceChannel} from 'discord.js';
import PlayerManager, {asListener} from '../managers/player.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import {MediaSource, STATUS} from '../services/player-types.js';
import type {QueuedSong, SongMetadata} from '../services/player-types.js';
import {cleanSongQuery, findAlternativeVersions} from '../services/youtube-api.js';
import {cleanArtistName, findLyrics} from '../utils/lyrics.js';
import type SpotifyCatalog from '../services/spotify-catalog.js';
import {spotifyError} from '../services/spotify-catalog.js';
import type {CatalogAlbum, CatalogArtist, CatalogTrack} from '../services/spotify-catalog.js';
import {aggregateSongs, computeWrapped, fetchHistoryEntries, fetchSessions, HistorySong, songToQuery, yearOf} from '../utils/history.js';
import {resolvePositions} from '../commands/remove.js';
import type QuizCommand from '../commands/quiz.js';
import {currentSong} from '../commands/like.js';
import {blendFor, blendPeople} from '../utils/blend.js';
import {fetchRatings, rateSong, songRatings, type RatedSong, type Rating} from '../utils/ratings.js';
import {memberName, warmNames} from '../utils/member-names.js';
import {addSongs, canEditPlaylist, createPlaylist, deletePlaylist, importPlaylist, listPlaylists, removeSongs, renamePlaylist, requirePlaylist, songFromQueue} from '../utils/playlists.js';
import shuffle from 'array-shuffle';
import {extraBots, inviteLink} from '../services/extra-bots.js';
import {ytDlpVersion} from '../services/health.js';
import {recentProblems} from '../services/problems.js';
import {aiMixReady} from '../services/ai-mix-ready.js';
import {createMix, type Mix} from '../services/ai-mix.js';
import {findStations, isRadioQuery, RADIO_GENRES, stationLogos} from '../services/radio-browser.js';
import {describeEffects} from '../utils/audio-effects.js';
import {assertPublicUrl} from '../utils/public-url.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import {getMemberVoiceChannel} from '../utils/channels.js';

import {setAutoplay, setStayInVoice} from '../utils/voice-settings.js';

interface VoteSkipLike {
  vote(guild: Guild, userId: string): Promise<string>;
  status(guild: Guild): {votes: number; needed: number; voters: string[]};
}

type QuizLike = Pick<QuizCommand, 'view' | 'start' | 'stop' | 'answer'>;

interface Session {
  userId: string;
  name: string;
  avatar: string;
  expires: number;
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const SESSION_DAYS = 30;
const PARTY_EMOJI = ['🔥', '❤️', '😂', '🕺', '😭', '👏', '💀', '🙌'];
const IMAGE_HOSTS = [/^i\d?\.ytimg\.com$/, /^cdn\.discordapp\.com$/, /^media\.discordapp\.net$/, /^i\.scdn\.co$/, /\.sndcdn\.com$/, /^lh3\.googleusercontent\.com$/, /^yt3\.ggpht\.com$/, /^f\d\.bcbits\.com$/, /^thumbnailer\.mixcloud\.com$/, /^i\.vimeocdn\.com$/];
const STATIC_FILES: Record<string, string> = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/app.js': 'app.js',
  '/app.css': 'app.css',
};
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

export const isAllowedImage = (raw: string) => {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && IMAGE_HOSTS.some(host => host.test(url.hostname));
  } catch {
    return false;
  }
};

/**
 * Image URLs shown in the page go through /img so they also load inside a Discord Activity.
 * Artwork from a site /img won't fetch is left out, so the page shows its placeholder.
 */
export const proxiedImage = (url?: string | null) => (url && (isAllowedImage(url) || stationLogos.has(url)) ? `/img?u=${encodeURIComponent(url)}` : null);

/** Turns a /img?u=... address from the page back into the original image URL, if it's one we'd show. */
const unproxiedImage = (art: unknown) => {
  if (typeof art !== 'string') {
    return null;
  }

  const raw = art.startsWith('/img?') ? new URLSearchParams(art.slice(5)).get('u') ?? '' : art;
  return isAllowedImage(raw) ? raw : null;
};

const historyArt = (song: Pick<HistorySong, 'source' | 'url'>) => (song.source === 'Youtube' && /^[\w-]{11}$/.test(song.url) ? proxiedImage(`https://i.ytimg.com/vi/${song.url}/mqdefault.jpg`) : null);

const youtubeId = (query: string) => /[?&]v=([\w-]{11})/.exec(query)?.[1];

/** A song on the page, in the form ratings and history use. */
const songFromPage = (raw: Record<string, unknown>): RatedSong => {
  const query = String(raw.query ?? '');
  if (!/^https?:\/\//.test(query) || query.length > 1000) {
    throw new Error('that can\'t be rated');
  }

  const id = youtubeId(query);
  return {
    title: String(raw.title ?? '').slice(0, 300) || 'Untitled', artist: String(raw.artist ?? '').slice(0, 200),
    url: id ?? query, source: id ? 'Youtube' : 'Web', length: Number(raw.length) || 0,
  };
};

const songLink = (song: QueuedSong) => (song.source === MediaSource.Youtube ? `https://www.youtube.com/watch?v=${song.url}` : (/^https?:/.test(song.url) ? song.url : null));

/**
 * The web dashboard and Discord Activity: one small HTTP server inside the bot,
 * so it shares the live player, queue and history with Discord.
 */
export default class Dashboard {
  private readonly sessions = new Map<string, Session>();
  private readonly loginStates = new Map<string, number>();
  // Latest background playlist import per person, shown on their page.
  private readonly mixes = new Map<string, {id: number; running: boolean; message: string; prompt: string; mix: Mix | null}>();
  // Listening-party reactions, per voice channel, kept for a few seconds.
  private readonly reactions = new Map<string, Array<{id: number; userId: string; name: string; emoji: string; at: number}>>();
  private nextReactionId = 1;
  private readonly imports = new Map<string, {id: number; running: boolean; message: string}>();
  private readonly sessionFile: string;
  private readonly webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');

  constructor(
    private readonly client: Client,
    private readonly playerManager: PlayerManager,
    private readonly addQueryToQueue: AddQueryToQueue,
    private readonly voteSkip: VoteSkipLike | undefined,
    private readonly options: {
      clientSecret: string;
      publicUrl?: string;
      dataDir: string;
      getSongs?: (query: string, limit: number) => Promise<[SongMetadata[], string]>;
      spotify?: SpotifyCatalog;
      quiz?: QuizLike;
    },
  ) {
    this.sessionFile = path.join(options.dataDir, 'dashboard-sessions.json');
  }

  async start(port: number) {
    await this.loadSessions();
    const server = createServer((request, response) => {
      void this.handle(request, response);
    });
    await new Promise<void>(resolve => {
      server.listen(port, '0.0.0.0', resolve);
    });
    console.log(`Dashboard listening on port ${port}${this.options.publicUrl ? ` (${this.options.publicUrl})` : ''}`);
    return server;
  }

  private get clientId() {
    return this.client.application?.id ?? this.client.user?.id ?? '';
  }

  async handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? '/', 'http://local');
    try {
      if (request.method === 'GET' && STATIC_FILES[url.pathname]) {
        await this.serveStatic(response, STATIC_FILES[url.pathname]);
        return;
      }

      if (request.method === 'GET' && url.pathname === '/healthz') {
        // For uptime monitors: says only whether the bot is connected.
        const ok = this.client.isReady();
        this.json(response, ok ? 200 : 503, {ok});
        return;
      }

      if (request.method === 'GET' && url.pathname === '/img') {
        await this.serveImage(response, url.searchParams.get('u') ?? '');
        return;
      }

      if (request.method === 'GET' && url.pathname === '/login') {
        this.redirectToLogin(response);
        return;
      }

      if (request.method === 'GET' && url.pathname === '/auth/callback') {
        await this.finishWebLogin(response, url);
        return;
      }

      if (url.pathname.startsWith('/api/')) {
        const result = await this.api(request, url);
        this.json(response, 200, result.body, result.headers);
        return;
      }

      throw new HttpError(404, 'not found');
    } catch (error: unknown) {
      const status = error instanceof HttpError ? error.status : 400;
      const message = error instanceof Error ? error.message : 'something went wrong';
      if (!(error instanceof HttpError)) {
        console.warn(`Dashboard ${request.method ?? ''} ${url.pathname}: ${message}`);
      }

      if (!response.headersSent) {
        this.json(response, status, {error: message});
      }
    }
  }

  private async api(request: IncomingMessage, url: URL): Promise<{body: unknown; headers?: Record<string, string>}> {
    const route = `${request.method ?? 'GET'} ${url.pathname}`;

    if (route === 'GET /api/config') {
      return {body: {clientId: this.clientId, webLogin: Boolean(this.options.publicUrl)}};
    }

    if (route === 'POST /api/token') {
      // Discord Activity login: the SDK hands us a code, we trade it for a token.
      const {code} = await this.body(request) as {code?: string};
      const token = await this.exchangeCode(code ?? '');
      const sessionId = await this.createSession(token.access_token);
      return {body: {access_token: token.access_token, session: sessionId}};
    }

    const session = this.session(request);
    if (route === 'POST /api/logout') {
      const id = this.sessionId(request);
      if (id) {
        this.sessions.delete(id);
        await this.saveSessions();
      }

      return {body: {ok: true}, headers: {'Set-Cookie': 'sm_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax'}};
    }

    if (route === 'GET /api/me') {
      const guilds = [];
      for (const guild of this.client.guilds.cache.values()) {
        // eslint-disable-next-line no-await-in-loop
        if (await this.member(guild, session.userId)) {
          guilds.push({id: guild.id, name: guild.name, icon: proxiedImage(guild.iconURL({size: 64}))});
        }
      }

      return {body: {user: {id: session.userId, name: session.name, avatar: proxiedImage(session.avatar)}, guilds}};
    }

    const guildId = url.searchParams.get('guild') ?? '';
    const {guild, member} = await this.guildFor(guildId, session.userId);

    return asListener({guildId: guild.id, channelId: member.voice?.channelId}, async () => this.guildApi(request, url, guild, member));
  }

  // eslint-disable-next-line complexity
  private async guildApi(request: IncomingMessage, url: URL, guild: Guild, member: GuildMember): Promise<{body: unknown; headers?: Record<string, string>}> {
    const route = `${request.method ?? 'GET'} ${url.pathname}`;
    if (route === 'GET /api/state') {
      return {body: await this.state(guild, member)};
    }

    if (route === 'GET /api/history') {
      const artist = url.searchParams.get('artist');
      const entries = await fetchHistoryEntries({guildId: guild.id, search: url.searchParams.get('q') ?? undefined, period: 'all'});
      const songs = aggregateSongs(artist ? entries.filter(entry => cleanArtistName(entry.artist ?? '') === artist) : entries, url.searchParams.get('sort') === 'top' ? 'top' : 'recent')
        .slice(0, Math.min(Number(url.searchParams.get('limit')) || 25, 200));
      await warmNames(guild, songs.map(song => song.lastRequestedBy));
      return {body: songs.map(song => this.historySong(guild, song))};
    }

    if (route === 'GET /api/artists') {
      const entries = await fetchHistoryEntries({guildId: guild.id, period: 'all'});
      const artists = new Map<string, {name: string; plays: number; songs: Set<string>; art: string | null; last: number}>();
      for (const entry of entries) {
        const name = cleanArtistName(entry.artist ?? '');
        if (!name) {
          continue;
        }

        const artist = artists.get(name) ?? {name, plays: 0, songs: new Set<string>(), art: historyArt(entry), last: 0};
        artist.plays++;
        artist.songs.add(entry.url);
        artist.last = Math.max(artist.last, entry.startedAt.getTime());
        artists.set(name, artist);
      }

      const sorted = [...artists.values()].sort((a, b) => url.searchParams.get('sort') === 'recent' ? b.last - a.last : b.plays - a.plays);
      return {body: sorted.slice(0, 200).map(artist => ({name: artist.name, plays: artist.plays, songs: artist.songs.size, art: artist.art}))};
    }

    if (route === 'GET /api/sessions') {
      const sessions = (await fetchSessions(guild.id)).slice(0, 60);
      await warmNames(guild, sessions.flatMap(session => session.requesters));
      return {body: sessions.map(session => ({
        id: session.id,
        startedAt: session.startedAt.toISOString(),
        endedAt: session.endedAt?.toISOString() ?? null,
        songs: session.songs,
        people: session.requesters.map(id => memberName(guild, id)),
        preview: session.firstTitles,
      }))};
    }

    if (route === 'GET /api/session') {
      const entries = await fetchHistoryEntries({guildId: guild.id, sessionId: url.searchParams.get('id') ?? '', period: 'all'});
      const songs = aggregateSongs(entries, 'order');
      await warmNames(guild, songs.map(song => song.lastRequestedBy));
      return {body: songs.map(song => this.historySong(guild, song))};
    }

    if (route === 'GET /api/wrapped') {
      const year = Number(url.searchParams.get('year')) || yearOf(new Date());
      const mine = url.searchParams.get('me') === '1';
      const data = computeWrapped(await fetchHistoryEntries({guildId: guild.id, userId: mine ? member.id : undefined, period: 'all'}), year);
      await warmNames(guild, [...data.topDjs.map(dj => dj.userId), data.mostSkippedDj?.userId ?? '', data.firstSong?.requestedBy ?? '']);
      return {body: {
        year,
        mine,
        plays: data.stats.plays,
        uniqueSongs: data.stats.uniqueSongs,
        sessions: data.stats.sessions,
        minutes: Math.round(data.stats.secondsListened / 60),
        skipRate: data.stats.plays ? Math.round((data.stats.skips / data.stats.plays) * 100) : 0,
        busiestDay: data.stats.busiestDay ?? null,
        topSongs: data.topSongs.map(song => this.historySong(guild, song)),
        topArtists: data.topArtists,
        topDjs: data.topDjs.map(dj => ({name: memberName(guild, dj.userId), plays: dj.plays})),
        longestSession: data.longestSession ? {startedAt: data.longestSession.startedAt.toISOString(), minutes: Math.round(data.longestSession.seconds / 60), songs: data.longestSession.songs} : null,
        mostSkipped: data.mostSkipped ? this.historySong(guild, data.mostSkipped) : null,
        mostSkippedDj: data.mostSkippedDj ? {name: memberName(guild, data.mostSkippedDj.userId), percent: Math.round((data.mostSkippedDj.skipped / data.mostSkippedDj.plays) * 100)} : null,
        repeat: data.repeat ? {song: this.historySong(guild, data.repeat.song), day: data.repeat.day, plays: data.repeat.plays} : null,
      }};
    }

    if (route.startsWith('GET /api/spotify/')) {
      const {spotify} = this.options;
      if (!spotify) {
        throw new HttpError(404, 'Spotify isn\'t set up on this bot');
      }

      const id = url.searchParams.get('id') ?? '';
      const validId = /^[A-Za-z\d]{10,40}$/.test(id);
      const artistOut = (artist: CatalogArtist) => ({...artist, image: proxiedImage(artist.image)});
      const albumOut = (album: CatalogAlbum) => ({...album, art: proxiedImage(album.art)});
      const trackOut = (track: CatalogTrack) => ({...track, art: proxiedImage(track.art)});
      try {
        if (route === 'GET /api/spotify/search') {
          const q = (url.searchParams.get('q') ?? '').trim();
          if (!q) {
            return {body: {artists: [], albums: []}};
          }

          const found = await spotify.search(q);
          return {body: {artists: found.artists.map(artistOut), albums: found.albums.map(albumOut)}};
        }

        if (route === 'GET /api/spotify/artist') {
          const name = (url.searchParams.get('name') ?? '').trim();
          let artistId = validId ? id : null;
          if (!artistId) {
            artistId = name ? (await spotify.findArtist(name))?.id ?? null : null;
          }

          if (!artistId) {
            return {body: {artist: null, top: [], albums: [], problems: []}};
          }

          const page = await spotify.artistPage(artistId, name);
          return {body: {artist: page.artist ? artistOut(page.artist) : null, top: page.top.map(trackOut), albums: page.albums.map(albumOut), problems: page.problems}};
        }

        if (route === 'GET /api/spotify/album' && validId) {
          const {album, tracks} = await spotify.album(id);
          return {body: {album: albumOut(album), tracks: tracks.map(trackOut)}};
        }
      } catch (error: unknown) {
        if (error instanceof HttpError) {
          throw error;
        }

        const reason = spotifyError(error);
        console.error(`Spotify lookup failed (${route}): ${reason}`);
        return {body: {spotifyError: reason, artist: null, top: [], albums: [], problems: [reason], artists: [], album: null, tracks: []}};
      }

      throw new HttpError(400, 'bad Spotify request');
    }

    if (route === 'GET /api/lyrics') {
      const current = this.playerManager.get(guild.id).getCurrent();
      if (!current) {
        return {body: {key: null, found: false, synced: null, plain: null, instrumental: false}};
      }

      const key = `${current.source}|${current.url}|${current.offset}`;
      const lyrics = await findLyrics({key, title: current.title, artist: current.artist, duration: current.length});
      return {body: {key, ...lyrics}};
    }

    if (route === 'GET /api/alternatives') {
      const current = this.playerManager.get(guild.id).getCurrent();
      if (!current) {
        return {body: []};
      }

      const results = await findAlternativeVersions(cleanSongQuery(current.title, current.artist), current.url, 10);
      return {body: results.map(result => ({
        query: `https://www.youtube.com/watch?v=${result.id}`,
        title: result.title,
        artist: result.channel.replace(/\s*-\s*Topic$/i, ''),
        duration: result.duration,
        art: proxiedImage(`https://i.ytimg.com/vi/${result.id}/mqdefault.jpg`),
      }))};
    }

    if (route === 'GET /api/search') {
      const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
      if (!q) {
        return {body: []};
      }

      const results = await findAlternativeVersions(q, undefined, 8);
      return {
        body: results.map(result => ({
          query: `https://www.youtube.com/watch?v=${result.id}`,
          title: result.title,
          artist: result.channel.replace(/\s*-\s*Topic$/i, ''),
          duration: result.duration,
          art: proxiedImage(`https://i.ytimg.com/vi/${result.id}/mqdefault.jpg`),
        })),
      };
    }

    if (route === 'GET /api/mix') {
      const job = this.mixes.get(`${guild.id}:${member.id}`);
      return {body: job ? {...job, mix: job.mix && {...job.mix, songs: job.mix.songs.map(({title, artist, query, length, thumbnail}) => ({title, artist, query, length, art: proxiedImage(thumbnail)}))}} : null};
    }

    if (route === 'GET /api/liked') {
      const liked = (await fetchRatings(guild.id, member.id)).filter(rating => rating.value > 0);
      return {body: liked.map(song => ({query: songToQuery(song), title: song.title, artist: cleanArtistName(song.artist), length: song.length, art: historyArt(song)}))};
    }

    if (route === 'GET /api/people') {
      const people = (await blendPeople(guild.id)).slice(0, 50);
      await warmNames(guild, people.map(person => person.userId));
      return {body: people.map(({userId, plays}) => ({id: userId, name: memberName(guild, userId), plays}))};
    }

    if (route === 'GET /api/blend') {
      const ids = (url.searchParams.get('people') ?? '').split(',').filter(Boolean).slice(0, 20);
      await warmNames(guild, ids);
      const blend = await blendFor(guild.id, ids, id => memberName(guild, id));
      return {body: {
        match: blend.match,
        topArtist: blend.topArtist && cleanArtistName(blend.topArtist),
        people: ids.map(id => memberName(guild, id)),
        songs: blend.songs.map(song => ({
          query: songToQuery(song), title: song.title, artist: cleanArtistName(song.artist), length: song.length, art: historyArt(song), from: song.people.map(id => memberName(guild, id)),
        })),
      }};
    }

    if (route === 'GET /api/quiz') {
      return {body: this.options.quiz?.view(guild, member.id) ?? null};
    }

    if (route === 'GET /api/reactions') {
      const channelId = member.voice?.channelId;
      return {body: channelId ? this.recentReactions(channelId).map(({id, name, emoji}) => ({id, name, emoji})) : []};
    }

    if (route === 'GET /api/status') {
      return {body: await this.status(guild, member)};
    }

    if (route === 'GET /api/radio') {
      const genre = url.searchParams.get('genre') ?? '';
      const stations = await findStations({name: (url.searchParams.get('q') ?? '').slice(0, 100), genre: RADIO_GENRES.includes(genre) ? genre : '', limit: 60});
      return {body: {genres: RADIO_GENRES, stations: stations.map(({query, name, country, tags, bitrate, logo}) => ({query, name, country, tags, bitrate, art: proxiedImage(logo)}))}};
    }

    if (route === 'GET /api/playlists') {
      const playlists = await listPlaylists(guild.id);
      await warmNames(guild, playlists.map(playlist => playlist.createdBy));
      return {body: playlists.map(playlist => ({
        id: playlist.id,
        name: playlist.name,
        songCount: playlist.songCount,
        by: memberName(guild, playlist.createdBy),
        canEdit: canEditPlaylist(member, playlist),
      }))};
    }

    if (route === 'GET /api/playlist') {
      const playlist = await requirePlaylist(guild.id, url.searchParams.get('id') ?? '');
      return {body: {
        id: playlist.id,
        name: playlist.name,
        canEdit: canEditPlaylist(member, playlist),
        songs: playlist.songs.map(song => ({
          id: song.id,
          title: song.title,
          artist: song.artist,
          length: song.length,
          query: song.query,
          art: proxiedImage(song.thumbnail ?? (/[?&]v=([\w-]{11})/.exec(song.query) ? `https://i.ytimg.com/vi/${/[?&]v=([\w-]{11})/.exec(song.query)![1]}/mqdefault.jpg` : null)),
        })),
      }};
    }

    if (route === 'POST /api/action') {
      const body = await this.body(request) as Record<string, unknown>;
      const message = await this.action(guild, member, body);
      return {body: {ok: true, message, state: await this.state(guild, member)}};
    }

    throw new HttpError(404, 'not found');
  }

  private historySong(guild: Guild, song: HistorySong) {
    return {
      key: song.key,
      query: songToQuery(song),
      title: song.title,
      artist: cleanArtistName(song.artist),
      length: song.length,
      plays: song.plays,
      skips: song.skips,
      lastPlayed: song.lastPlayed.toISOString(),
      by: memberName(guild, song.lastRequestedBy),
      art: historyArt(song),
    };
  }

  private recentReactions(channelId: string) {
    return (this.reactions.get(channelId) ?? []).filter(reaction => Date.now() - reaction.at < 6000);
  }

  private async status(guild: Guild, member: GuildMember) {
    const canInvite = member.permissions.has(PermissionFlagsBits.ManageGuild);
    return {
      connected: this.client.isReady(),
      ping: Math.max(0, Math.round(this.client.ws.ping)),
      startedAt: new Date(Date.now() - (process.uptime() * 1000)).toISOString(),
      memoryMb: Math.round(process.memoryUsage().rss / 1_048_576),
      ytDlp: {version: await ytDlpVersion(), autoUpdate: process.env.YT_DLP_AUTO_UPDATE === 'true'},
      rooms: this.playerManager.all(guild.id).filter(player => player.channelId).map(player => ({
        channel: guild.channels.cache.get(player.channelId!)?.name ?? 'unknown channel',
        song: player.getCurrent()?.title ?? null,
      })),
      helpers: extraBots.map(({number, client, error}) => ({
        name: client.user?.username ?? `Bot ${number}`,
        state: error ? 'could not log in' : client.isReady() ? client.guilds.cache.has(guild.id) ? 'ready' : 'not in this server' : 'connecting',
        invite: canInvite && client.isReady() && !client.guilds.cache.has(guild.id) ? inviteLink(client) : null,
      })),
      problems: recentProblems(guild.id).slice(0, 15).map(({title, reason, at}) => ({title, reason: reason.slice(0, 200), at: at.toISOString()})),
    };
  }

  private async state(guild: Guild, member: GuildMember) {
    const player = this.playerManager.get(guild.id);
    const current = player.getCurrent();
    const botChannelId = player.voiceConnection?.joinConfig.channelId;
    const channel = botChannelId ? guild.channels.cache.get(botChannelId) as VoiceChannel | undefined : undefined;
    const listeners = channel ? [...channel.members.values()].filter(m => !m.user.bot) : [];
    await warmNames(guild, [current?.requestedBy ?? '', ...player.getQueue().slice(0, 100).map(song => song.requestedBy), ...listeners.map(m => m.id)]);
    const name = (id: string) => memberName(guild, id);
    const vote = this.voteSkip?.status(guild);
    const settings = await getGuildSettings(guild.id);
    const rating = current && !current.isLive ? await songRatings(guild.id, current, member.id).catch(() => null) : null;

    return {
      guild: {id: guild.id, name: guild.name},
      me: {
        id: member.id,
        inVoice: Boolean(member.voice.channelId),
        inBotChannel: Boolean(botChannelId) && member.voice.channelId === botChannelId,
      },
      voice: channel ? {
        name: channel.name,
        listeners: listeners.map(m => ({id: m.id, name: name(m.id), avatar: proxiedImage(m.displayAvatarURL({size: 64}))})),
      } : null,
      current: current ? {
        title: current.title,
        artist: cleanArtistName(current.artist),
        link: songLink(current),
        art: proxiedImage(current.thumbnailUrl),
        length: current.length,
        position: player.getPosition(),
        paused: player.status === STATUS.PAUSED,
        isLive: current.isLive,
        rate: player.playbackRate,
        requestedBy: {id: current.requestedBy, name: name(current.requestedBy)},
      } : null,
      rating,
      onHold: player.isOnHold,
      quizOn: (this.options.quiz?.view(guild, member.id)?.phase ?? 'over') !== 'over',
      vote: vote && current ? {votes: vote.votes, needed: vote.needed, mine: vote.voters.includes(member.id)} : null,
      queue: player.getQueue().slice(0, 100).map((song, index) => ({
        position: index + 1,
        url: song.url,
        offset: song.offset,
        title: song.title,
        artist: cleanArtistName(song.artist),
        length: song.length,
        art: proxiedImage(song.thumbnailUrl),
        requestedBy: {id: song.requestedBy, name: name(song.requestedBy)},
      })),
      queueSize: player.queueSize(),
      // Music in other voice channels, when a second bot is set up.
      elsewhere: this.playerManager.all(guild.id).filter(other => other !== player && other.getCurrent() && other.channelId).map(other => ({
        channel: guild.channels.cache.get(other.channelId!)?.name ?? 'another channel',
        title: other.getCurrent()!.title,
      })),
      volume: player.getVolume(),
      effects: player.effects,
      effectsLabel: describeEffects(player.effects),
      autoplay: settings.autoplay,
      stay: settings.stayInVoice,
      loop: player.loopCurrentSong ? 'song' : player.loopCurrentQueue ? 'queue' : 'off',
      canGoBack: player.canGoBack(),
      currentKey: current ? `${current.source}|${current.url}|${current.offset}` : null,
      aiMix: aiMixReady(),
      importStatus: this.imports.get(`${guild.id}:${member.id}`) ?? null,
    };
  }

  private async action(guild: Guild, member: GuildMember, body: Record<string, unknown>): Promise<string> {
    const player = this.playerManager.get(guild.id);
    const action = String(body.action ?? '');
    const botChannelId = player.voiceConnection?.joinConfig.channelId;
    const inBotChannel = Boolean(botChannelId) && member.voice.channelId === botChannelId;
    const requireListener = () => {
      if (!inBotChannel) {
        throw new Error('join the bot\'s voice channel to control the music');
      }
    };

    switch (action) {
      case 'add': {
        const query = String(body.query ?? '').trim().slice(0, 500);
        if (!query) {
          throw new Error('type a song name or paste a link');
        }

        const added = await this.addQueryToQueue.addFromDashboard({guild, userId: member.id, query, addToFrontOfQueue: body.playNext === true});
        return added.count === 1 ? `Added ${added.title}` : `Added ${added.title} and ${added.count - 1} more`;
      }

      case 'playNow': {
        const query = String(body.query ?? '').trim().slice(0, 500);
        if (!query) {
          throw new Error('nothing to play');
        }

        const current = player.getCurrent();
        // Cutting off someone else's song still takes a vote, so it goes next instead.
        const canCut = Boolean(current) && inBotChannel && current!.requestedBy === member.id;
        const added = await this.addQueryToQueue.addFromDashboard({guild, userId: member.id, query, addToFrontOfQueue: true});
        if (canCut) {
          await player.forward(1);
          player.refreshPlayingMessage();
          return `Playing ${added.title}`;
        }

        return current ? `${added.title} plays next (skipping someone else's song takes a vote)` : `Playing ${added.title}`;
      }

      case 'addMany': {
        const queries = Array.isArray(body.queries) ? body.queries.map(String).slice(0, 50) : [];
        if (queries.length === 0) {
          throw new Error('pick some songs first');
        }

        const added = await this.addQueryToQueue.addFromDashboard({guild, userId: member.id, queries, addToFrontOfQueue: body.playNext === true});
        return `Added ${added.count} song${added.count === 1 ? '' : 's'}`;
      }

      case 'pause':
        requireListener();
        if (player.status === STATUS.PLAYING) {
          player.pause();
          player.refreshPlayingMessage();
        }

        return 'Paused';
      case 'resume':
        requireListener();
        if (player.isOnHold) {
          throw new Error('the music goes on after the quiz');
        }

        if (player.status === STATUS.PAUSED && player.getCurrent()) {
          await player.play();
          player.refreshPlayingMessage();
        }

        return 'Playing';
      case 'seek': {
        requireListener();
        const current = player.getCurrent();
        if (!current || current.isLive) {
          throw new Error('nothing to seek in');
        }

        const seconds = Math.max(0, Math.min(Number(body.seconds) || 0, Math.max(0, current.length - 2)));
        await player.seek(seconds, {preservePausedState: true});
        player.refreshPlayingMessage();
        return `Jumped to ${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
      }

      case 'volume': {
        requireListener();
        const level = Math.max(0, Math.min(100, Math.round(Number(body.level))));
        if (!Number.isFinite(level)) {
          throw new Error('bad volume');
        }

        player.setVolume(level);
        return `Volume ${level}%`;
      }

      case 'previous':
        requireListener();
        if (!player.canGoBack()) {
          throw new Error('nothing before this song');
        }

        await player.back();
        player.refreshPlayingMessage();
        return 'Previous song';
      case 'loop': {
        requireListener();
        const mode = String(body.mode ?? 'off');
        player.loopCurrentSong = mode === 'song';
        player.loopCurrentQueue = mode === 'queue';
        player.refreshPlayingMessage();
        return mode === 'song' ? 'Looping this song' : mode === 'queue' ? 'Looping the queue' : 'Loop off';
      }

      case 'mix': {
        const key = `${guild.id}:${member.id}`;
        if (this.mixes.get(key)?.running) {
          throw new Error('your last mix is still being made, give it a minute');
        }

        const prompt = String(body.prompt ?? '').trim().slice(0, 300);
        const job = {id: Date.now(), running: true, message: 'Picking songs…', prompt, mix: null as Mix | null};
        this.mixes.set(key, job);
        // Takes up to a minute, so the page checks back for it.
        void createMix({guildId: guild.id, prompt, catalog: this.options.spotify, onProgress(message) {
          job.message = message;
        }}).then(mix => {
          Object.assign(job, {running: false, message: '', mix});
        }, (error: unknown) => {
          Object.assign(job, {running: false, message: error instanceof Error ? error.message : 'something went wrong'});
        });
        return 'Making your mix…';
      }

      case 'react': {
        requireListener();
        const emoji = String(body.emoji ?? '');
        if (!PARTY_EMOJI.includes(emoji)) {
          throw new Error('pick one of the reactions');
        }

        const recent = this.recentReactions(botChannelId!);
        if (recent.filter(reaction => reaction.userId === member.id && Date.now() - reaction.at < 1000).length < 5) {
          recent.push({id: this.nextReactionId++, userId: member.id, name: memberName(guild, member.id), emoji, at: Date.now()});
          this.reactions.set(botChannelId!, recent.slice(-60));
        }

        return '';
      }

      case 'effects': {
        requireListener();
        await player.setEffects(body.effects && typeof body.effects === 'object' ? body.effects as Record<string, unknown> : {});
        return `Sound: ${describeEffects(player.effects) || 'normal'}`;
      }

      case 'autoplay':
        requireListener();
        return setAutoplay(player, body.on === true);
      case 'stay':
        if (botChannelId) {
          requireListener();
        }

        return setStayInVoice(player, body.on === true, getMemberVoiceChannel(member)?.[0]);
      case 'swap': {
        requireListener();
        const query = String(body.query ?? '');
        if (!/^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(query)) {
          throw new Error('pick one of the listed versions');
        }

        const added = await this.addQueryToQueue.addFromDashboard({guild, userId: member.id, queries: [query], addToFrontOfQueue: true});
        await player.forward(1);
        player.refreshPlayingMessage();
        return `Swapped in ${added.title}`;
      }

      case 'shuffle':
        requireListener();
        player.shuffle();
        player.refreshPlayingMessage();
        return 'Shuffled the queue';
      case 'voteskip': {
        if (!this.voteSkip) {
          throw new Error('vote skip is not available');
        }

        const message = await this.voteSkip.vote(guild, member.id);
        player.refreshPlayingMessage();
        return message.replace(/\*\*/g, '');
      }

      case 'move': {
        requireListener();
        const queue = player.getQueue();
        const refOf = (raw: unknown) => {
          const {position, url, offset} = (raw ?? {}) as Record<string, unknown>;
          return {position: Number(position), url: String(url ?? ''), offset: Number(offset ?? 0), title: ''};
        };

        const [from] = resolvePositions(queue, [refOf(body.song)]);
        if (!from) {
          throw new Error('that song isn\'t in the queue anymore');
        }

        // The page says which song it should follow, since the queue may have moved on meanwhile.
        const [after] = body.after ? resolvePositions(queue, [refOf(body.after)]) : [];
        if (body.after && !after && player.getCurrent()?.url !== refOf(body.after).url) {
          throw new Error('the queue just changed, try again');
        }

        const {title} = queue[from - 1];
        const to = after ? (after > from ? after : after + 1) : 1;
        if (to !== from && after !== from) {
          player.move(from, to);
          player.refreshPlayingMessage();
        }

        return `Moved ${title}`;
      }

      case 'rate': {
        const value = Math.sign(Number(body.value) || 0) as Rating;
        const song = body.song ? songFromPage(body.song as Record<string, unknown>) : currentSong(player);
        if (!song) {
          throw new Error('there\'s no song to rate');
        }

        await rateSong(guild.id, member.id, song, value);
        player.forgetAutoplayPick();
        player.refreshPlayingMessage();
        return value > 0 ? `You like ${song.title}` : value < 0 ? `Autoplay won't pick ${song.title} while you're listening` : `Took back your rating for ${song.title}`;
      }

      case 'quizStart':
      case 'quizStop':
      case 'quizAnswer': {
        const {quiz} = this.options;
        if (!quiz) {
          throw new Error('the quiz isn\'t available');
        }

        if (action === 'quizStart') {
          await quiz.start(guild, member, Number(body.rounds));
          return 'Quiz starting. The music waits until it\'s over';
        }

        if (action === 'quizStop') {
          quiz.stop(guild, member.id);
          return 'Quiz stopped';
        }

        await quiz.answer(guild, member.id, {id: Number(body.id), round: Number(body.round), choice: Number(body.choice)});
        return '';
      }

      case 'remove': {
        requireListener();
        const ref = {position: Number(body.position), url: String(body.url ?? ''), offset: Number(body.offset ?? 0), title: ''};
        const [position] = resolvePositions(player.getQueue(), [ref]);
        if (!position) {
          throw new Error('that song isn\'t in the queue anymore');
        }

        const {title} = player.getQueue()[position - 1];
        player.removeFromQueue(position, 1);
        player.refreshPlayingMessage();
        return `Removed ${title}`;
      }

      case 'plPlay': {
        const playlist = await requirePlaylist(guild.id, String(body.id ?? ''));
        const queries = playlist.songs.map(song => song.query);
        if (queries.length === 0) {
          throw new Error('that playlist is empty');
        }

        const added = await this.addQueryToQueue.addFromDashboard({
          guild, userId: member.id, queries: (body.shuffle === true ? shuffle(queries) : queries).slice(0, 100), addToFrontOfQueue: body.playNext === true,
        });
        return `Playing ${playlist.name} (${added.count} song${added.count === 1 ? '' : 's'})`;
      }

      case 'plCreate': {
        const fromQueue = body.fromQueue === true;
        const current = player.getCurrent();
        const songs = fromQueue ? [...(current ? [current] : []), ...player.getQueue()].map(songFromQueue) : [];
        const playlist = await createPlaylist(guild.id, String(body.name ?? ''), member.id, songs);
        return `Made ${playlist.name}${songs.length > 0 ? ` with ${songs.length} song${songs.length === 1 ? '' : 's'}` : ''}`;
      }

      case 'plImport': {
        const {getSongs} = this.options;
        if (!getSongs) {
          throw new Error('importing isn\'t available');
        }

        const key = `${guild.id}:${member.id}`;
        if (this.imports.get(key)?.running) {
          throw new Error('you already have an import running; give it a minute');
        }

        const link = String(body.link ?? '').trim().slice(0, 400);
        const status = {id: Date.now(), running: true, message: 'Importing… big playlists take a minute or two.'};
        this.imports.set(key, status);
        // Runs in the background: matching every song can outlast a web request.
        void importPlaylist({guildId: guild.id, userId: member.id, link, name: String(body.name ?? ''), getSongs})
          .then(({playlist, note}) => {
            this.imports.set(key, {id: Date.now(), running: false, message: `Imported ${playlist.name}: ${playlist.songs.length} songs${note ? ` (${note})` : ''}`});
          })
          .catch((error: unknown) => {
            this.imports.set(key, {id: Date.now(), running: false, message: `🚫 Import failed: ${error instanceof Error ? error.message : 'something went wrong'}`});
          });
        return status.message;
      }

      case 'plSave': {
        // Save the current song, or a song from search/history, to a playlist (anyone can add).
        const playlist = await requirePlaylist(guild.id, String(body.id ?? ''));
        let song;
        if (body.query) {
          song = {title: String(body.title ?? 'Untitled').slice(0, 300), artist: String(body.artist ?? '').slice(0, 200), query: String(body.query).slice(0, 1000), source: 'Youtube', length: Number(body.length) || 0};
        } else {
          const current = player.getCurrent();
          if (!current) {
            throw new Error('nothing is playing to save');
          }

          song = songFromQueue(current);
        }

        const {added} = await addSongs(playlist.id, [song], member.id);
        return added ? `Saved ${song.title} to ${playlist.name}` : `${song.title} is already in ${playlist.name}`;
      }

      case 'plSaveMany': {
        // Save a whole album (or any list of songs) to a playlist; anyone can add.
        const playlist = await requirePlaylist(guild.id, String(body.id ?? ''));
        const raw = Array.isArray(body.songs) ? body.songs.slice(0, 300) as Array<Record<string, unknown>> : [];
        const songs = raw
          .filter(song => typeof song.query === 'string' && (/^https?:\/\//.test(song.query) || isRadioQuery(song.query)))
          .map(song => ({
            title: String(song.title ?? 'Untitled').slice(0, 300),
            artist: String(song.artist ?? '').slice(0, 200),
            query: String(song.query).slice(0, 1000),
            source: 'Youtube',
            length: Number(song.length) || 0,
            thumbnail: unproxiedImage(song.art),
          }));
        if (songs.length === 0) {
          throw new Error('no songs to save');
        }

        const {added} = await addSongs(playlist.id, songs, member.id);
        if (added === 0) {
          return `Those songs are already in ${playlist.name}`;
        }

        return added === songs.length ? `Saved ${added === 1 ? songs[0].title : `${added} songs`} to ${playlist.name}` : `Saved ${added} new songs to ${playlist.name} (${songs.length - added} were already there)`;
      }

      case 'plRemove': {
        const playlist = await requirePlaylist(guild.id, String(body.id ?? ''));
        if (!canEditPlaylist(member, playlist)) {
          throw new Error('only the person who made this playlist (or a server manager) can change it');
        }

        await removeSongs(playlist.id, [String(body.songId ?? '')]);
        return 'Removed from the playlist';
      }

      case 'plRename': {
        const playlist = await requirePlaylist(guild.id, String(body.id ?? ''));
        if (!canEditPlaylist(member, playlist)) {
          throw new Error('only the person who made this playlist (or a server manager) can rename it');
        }

        const name = await renamePlaylist(guild.id, playlist.id, String(body.name ?? ''));
        return `Renamed to ${name}`;
      }

      case 'plDelete': {
        const playlist = await requirePlaylist(guild.id, String(body.id ?? ''));
        if (!canEditPlaylist(member, playlist)) {
          throw new Error('only the person who made this playlist (or a server manager) can delete it');
        }

        await deletePlaylist(playlist.id);
        return `Deleted ${playlist.name}`;
      }

      default:
        throw new Error('unknown action');
    }
  }

  // ---------- auth ----------

  private redirectToLogin(response: ServerResponse) {
    if (!this.options.publicUrl) {
      throw new HttpError(404, 'web login is not set up (DASHBOARD_URL)');
    }

    const state = randomBytes(16).toString('hex');
    this.loginStates.set(state, Date.now() + (10 * 60 * 1000));
    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      scope: 'identify',
      redirect_uri: `${this.options.publicUrl}/auth/callback`,
      state,
      prompt: 'none',
    });
    response.writeHead(302, {Location: `https://discord.com/oauth2/authorize?${params.toString()}`});
    response.end();
  }

  private async finishWebLogin(response: ServerResponse, url: URL) {
    const state = url.searchParams.get('state') ?? '';
    const expires = this.loginStates.get(state);
    this.loginStates.delete(state);
    if (!expires || expires < Date.now()) {
      throw new HttpError(400, 'login expired, try again');
    }

    const token = await this.exchangeCode(url.searchParams.get('code') ?? '', `${this.options.publicUrl!}/auth/callback`);
    const sessionId = await this.createSession(token.access_token);
    response.writeHead(302, {
      Location: '/',
      'Set-Cookie': `sm_session=${sessionId}; Path=/; Max-Age=${SESSION_DAYS * 86_400}; HttpOnly; Secure; SameSite=Lax`,
    });
    response.end();
  }

  private async exchangeCode(code: string, redirectUri?: string): Promise<{access_token: string}> {
    if (!code) {
      throw new HttpError(400, 'missing code');
    }

    const params = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.options.clientSecret,
      grant_type: 'authorization_code',
      code,
      ...(redirectUri ? {redirect_uri: redirectUri} : {}),
    });
    const result = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: params,
    });
    if (!result.ok) {
      console.warn(`Discord token exchange failed: ${result.status} ${await result.text().catch(() => '')}`);
      throw new HttpError(401, 'Discord login failed');
    }

    return await result.json() as {access_token: string};
  }

  private async createSession(accessToken: string) {
    const result = await fetch('https://discord.com/api/users/@me', {headers: {Authorization: `Bearer ${accessToken}`}});
    if (!result.ok) {
      throw new HttpError(401, 'Discord login failed');
    }

    const user = await result.json() as {id: string; username: string; global_name?: string; avatar?: string};
    const id = randomBytes(24).toString('hex');
    this.sessions.set(id, {
      userId: user.id,
      name: user.global_name ?? user.username,
      avatar: user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64` : `https://cdn.discordapp.com/embed/avatars/${/^\d+$/.test(user.id) ? Number(BigInt(user.id) / 4_194_304n) % 6 : 0}.png`,
      expires: Date.now() + (SESSION_DAYS * 86_400_000),
    });
    await this.saveSessions();
    return id;
  }

  private sessionId(request: IncomingMessage) {
    const header = request.headers['x-session'];
    if (typeof header === 'string' && header) {
      return header;
    }

    const cookie = /(?:^|;\s*)sm_session=([a-f\d]+)/.exec(request.headers.cookie ?? '');
    return cookie?.[1];
  }

  private session(request: IncomingMessage): Session {
    const id = this.sessionId(request);
    const session = id ? this.sessions.get(id) : undefined;
    if (!session || session.expires < Date.now()) {
      throw new HttpError(401, 'log in with Discord');
    }

    return session;
  }

  private async member(guild: Guild, userId: string) {
    return guild.members.cache.get(userId) ?? guild.members.fetch(userId).catch(() => null);
  }

  private async guildFor(guildId: string, userId: string) {
    const guild = this.client.guilds.cache.get(guildId);
    const member = guild ? await this.member(guild, userId) : null;
    if (!guild || !member) {
      throw new HttpError(403, 'you\'re not in that server');
    }

    return {guild, member};
  }

  // ---------- plumbing ----------

  private async serveStatic(response: ServerResponse, file: string) {
    const body = await readFile(path.join(this.webRoot, file));
    response.writeHead(200, {
      'Content-Type': CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
      // The page itself is never cached; its code files have versioned addresses (app.js?v=…).
      'Cache-Control': file === 'index.html' ? 'no-store' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(body);
  }

  private async serveImage(response: ServerResponse, raw: string) {
    // Station logos come from anywhere, so they get stricter checks than the known image sites.
    const isLogo = !isAllowedImage(raw);
    if (isLogo) {
      if (!stationLogos.has(raw)) {
        throw new HttpError(400, 'image not allowed');
      }

      await assertPublicUrl(new URL(raw)).catch(() => {
        throw new HttpError(404, 'image not found');
      });
    }

    const result = await fetch(raw, {redirect: 'error', signal: AbortSignal.timeout(10_000)}).catch(() => {
      throw new HttpError(404, 'image not found');
    });
    const type = result.headers.get('content-type') ?? '';
    // An SVG can carry scripts, which would run as part of this site.
    if (!result.ok || !result.body || !(isLogo ? /^image\/(png|jpe?g|gif|webp|avif|x-icon|vnd\.microsoft\.icon)\b/i : /^image\//).test(type)) {
      throw new HttpError(404, 'image not found');
    }

    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of result.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > 5_000_000) {
        throw new HttpError(413, 'image too large');
      }

      chunks.push(chunk);
    }

    const body = Buffer.concat(chunks);

    response.writeHead(200, {'Content-Type': type, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff'});
    response.end(body);
  }

  private async body(request: IncomingMessage): Promise<unknown> {
    if (!(request.headers['content-type'] ?? '').includes('application/json')) {
      throw new HttpError(415, 'expected JSON');
    }

    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > 32_000) {
        throw new HttpError(413, 'request too large');
      }

      chunks.push(chunk as Buffer);
    }

    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
    } catch {
      throw new HttpError(400, 'bad JSON');
    }
  }

  private json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers});
    response.end(JSON.stringify(body));
  }

  private async loadSessions() {
    try {
      const saved = JSON.parse(await readFile(this.sessionFile, 'utf8')) as Record<string, Session>;
      for (const [id, session] of Object.entries(saved)) {
        if (session.expires > Date.now()) {
          this.sessions.set(id, session);
        }
      }
    } catch {
      // First run.
    }
  }

  private async saveSessions() {
    await mkdir(path.dirname(this.sessionFile), {recursive: true});
    const temporary = `${this.sessionFile}.tmp`;
    await writeFile(temporary, JSON.stringify(Object.fromEntries(this.sessions)), {mode: 0o600});
    await rename(temporary, this.sessionFile);
  }
}
