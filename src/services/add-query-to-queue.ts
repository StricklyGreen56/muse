import {ChatInputCommandInteraction, Guild, GuildMember, GuildTextBasedChannel, MessageComponentInteraction, MessageContextMenuCommandInteraction, ModalSubmitInteraction, PermissionFlagsBits, escapeMarkdown} from 'discord.js';
import pLimit from 'p-limit';
import type {SongMetadata as ResolvedSong} from './player-types.js';
import {inject, injectable} from 'inversify';
import shuffle from 'array-shuffle';
import uniqueSongs from '../utils/unique-songs.js';
import {TYPES} from '../types.js';
import GetSongs from '../services/get-songs.js';
import {MediaSource, SongMetadata, STATUS} from './player.js';
import type Player from './player.js';
import SessionPlayer from './session-player.js';
import PlayerManager from '../managers/player.js';
import {getMemberVoiceChannel, getMostPopularVoiceChannel} from '../utils/channels.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import {SponsorBlock} from 'sponsorblock-api';
import Config from './config.js';
import KeyValueCacheProvider from './key-value-cache.js';
import {ONE_HOUR_IN_SECONDS} from '../utils/constants.js';
import formatSongReply from '../utils/format-song-reply.js';
import {resolveName} from '../utils/member-names.js';
import {prisma} from '../utils/db.js';
import {readFile} from 'node:fs/promises';
import path from 'node:path';

const isSameQueueEntry = (capturedId: number | null, currentId: number | null) => (
  capturedId !== null && capturedId === currentId
);

const normalizeSkipError = (error: unknown) => (
  error instanceof Error && error.message === 'No songs in queue to forward to.'
    ? new Error('no song to skip to')
    : error
);

@injectable()
export default class AddQueryToQueue {
  private readonly sponsorBlock?: SponsorBlock;
  private sponsorBlockDisabledUntil?: Date;
  private readonly sponsorBlockTimeoutDelay;
  private readonly cache: KeyValueCacheProvider;

  constructor(@inject(TYPES.Services.GetSongs) private readonly getSongs: GetSongs,
    @inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager,
    @inject(TYPES.Config) private readonly config: Config,
    @inject(TYPES.KeyValueCache) cache: KeyValueCacheProvider,
    @inject(TYPES.Services.SessionPlayer) private readonly sessionPlayer: SessionPlayer) {
    this.sponsorBlockTimeoutDelay = config.SPONSORBLOCK_TIMEOUT;
    this.sponsorBlock = config.ENABLE_SPONSORBLOCK
      ? new SponsorBlock('muse-sb-integration') // UserID matters only for submissions
      : undefined;
    this.cache = cache;
  }

  public async addToQueue({
    query,
    queries,
    addToFrontOfQueue,
    shuffleAdditions,
    shouldSplitChapters,
    skipCurrentTrack,
    interaction,
  }: {
    query: string;
    // Several exact sources (e.g. songs picked from /history), resolved one by one.
    queries?: string[];
    addToFrontOfQueue: boolean;
    shuffleAdditions: boolean;
    shouldSplitChapters: boolean;
    skipCurrentTrack: boolean;
    interaction: ChatInputCommandInteraction | MessageComponentInteraction | MessageContextMenuCommandInteraction | ModalSubmitInteraction;
  }): Promise<void> {
    const guildId = interaction.guild!.id;
    const [targetVoiceChannel] = getMemberVoiceChannel(interaction.member as GuildMember) ?? getMostPopularVoiceChannel(interaction.guild!);
    const player = this.playerManager.get(guildId, targetVoiceChannel.id);
    const currentQueueEntryId = player.getCurrentQueueEntryId();
    const wasPlayingSong = currentQueueEntryId !== null;

    // Acknowledge before database work can exhaust Discord's response window.
    await interaction.deferReply({ephemeral: false});

    const {playlistLimit} = await getGuildSettings(guildId);

    let newSongs: ResolvedSong[];
    let extraMsg: string;
    if (queries && queries.length > 0) {
      const limit = pLimit(4);
      const resolved = await Promise.all(queries.map(async q => limit(async () => {
        try {
          const [songs] = await this.getSongs.getSongs(q, 1, shouldSplitChapters);
          return songs.slice(0, 1);
        } catch {
          return [];
        }
      })));
      newSongs = resolved.flat();
      const missing = queries.length - newSongs.length;
      extraMsg = missing > 0 ? `${missing} song${missing === 1 ? ' is' : 's are'} no longer available` : '';
    } else {
      [newSongs, extraMsg] = await this.getSongs.getSongs(query, playlistLimit, shouldSplitChapters);
    }

    if (newSongs.length === 0) {
      throw new Error('no songs found');
    }

    if (shuffleAdditions) {
      newSongs = shuffle(uniqueSongs(newSongs));
    }

    if (this.config.ENABLE_SPONSORBLOCK) {
      newSongs = await Promise.all(newSongs.map(this.skipNonMusicSegments.bind(this)));
    }

    const queuedSongs = newSongs.map(song => ({
      ...song,
      addedInChannelId: interaction.channel!.id,
      requestedBy: interaction.member!.user.id,
    }));
    const needsConnection = player.voiceConnection === null;
    if (needsConnection) {
      // A failed join must not leave an unacknowledged request in the queue.
      // Resolve audio during the handshake without changing the saved queue.
      const connection = player.connect(targetVoiceChannel);
      player.prepareAudio(player.getCurrent() ?? queuedSongs[0]);
      await connection;
    } else {
      // Let an existing session recover without changing its channel or paused state.
      await player.ensureVoiceConnectionReady({disconnectOnTimeout: true});
    }

    queuedSongs.forEach((song, index) => {
      player.add(song, {immediate: addToFrontOfQueue, immediateOffset: index});
    });

    const firstSong = newSongs[0];

    let statusMsg = '';

    if (needsConnection) {
      // Resume / start playback
      await player.play();

      if (wasPlayingSong) {
        statusMsg = 'resuming playback';
      }
    } else if (player.status === STATUS.IDLE) {
      // Player is idle, start playback instead
      await player.play();
    }

    if (!player.getCurrent()) {
      throw new Error('no playable songs found');
    }

    let didSkipCurrentTrack = false;
    if (skipCurrentTrack && isSameQueueEntry(currentQueueEntryId, player.getCurrentQueueEntryId())) {
      try {
        await player.forward(1);
        didSkipCurrentTrack = true;
      } catch (error: unknown) {
        throw normalizeSkipError(error);
      }
    }

    // A radio station never ends by itself, so say why the new song isn't playing.
    const radioNote = !didSkipCurrentTrack && player.getCurrent()?.isLive && player.getCurrent() !== queuedSongs[0] ? 'skip the live stream to hear it' : '';
    extraMsg = [statusMsg, extraMsg, radioNote].filter(Boolean).join(', ');
    if (extraMsg !== '') {
      extraMsg = ` (${extraMsg})`;
    }

    const title = escapeMarkdown(firstSong.title);
    const responseContent = (publicationWarning = '') => {
      const suffix = `${didSkipCurrentTrack ? ' and current track skipped' : ''}${extraMsg}${publicationWarning}`;
      return newSongs.length === 1
        ? formatSongReply(title, '**', `** added to the${addToFrontOfQueue ? ' front of the' : ''} queue${suffix}`)
        : formatSongReply(title, '**', `** and ${newSongs.length - 1} other songs were added to the queue${suffix}`);
    };

    const receipt = interaction.editReply({content: responseContent(), allowedMentions: {parse: []}});
    // Capture this session before the reply resolves, so a delayed Discord
    // response cannot move a later session's player onto an older request.
    const publication = this.sessionPlayer.attachToReply(player, interaction.channel as GuildTextBasedChannel, receipt).then(() => '', (error: unknown) => {
      // The tracks have already been added. A Discord/persistence failure must
      // not make the requester retry and accidentally enqueue them twice.
      console.warn(`Could not publish the session player for guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`);
      return '\nThe player card could not be shown. Check my channel permissions, then use /now-playing.';
    });

    await receipt;
    const publicationWarning = await publication;
    if (publicationWarning) {
      await interaction.editReply({content: responseContent(publicationWarning), allowedMentions: {parse: []}});
    }
  }

  /**
   * Queue songs from the web dashboard / Discord Activity, where there is no
   * slash-command interaction. Posts the usual "u betcha" receipt in the music
   * channel so the player card follows it, like /play.
   */
  public async addFromDashboard({guild, userId, query, queries, addToFrontOfQueue}: {
    guild: Guild;
    userId: string;
    query?: string;
    queries?: string[];
    addToFrontOfQueue: boolean;
  }): Promise<{title: string; count: number}> {
    const member = await guild.members.fetch(userId);
    const voice = getMemberVoiceChannel(member);
    if (!voice) {
      throw new Error('join a voice channel first');
    }

    const player = this.playerManager.get(guild.id, voice[0].id);
    const {playlistLimit} = await getGuildSettings(guild.id);
    let newSongs: ResolvedSong[];
    if (queries && queries.length > 0) {
      const limit = pLimit(4);
      newSongs = (await Promise.all(queries.map(async q => limit(async () => {
        try {
          return (await this.getSongs.getSongs(q, 1, false))[0].slice(0, 1);
        } catch {
          return [];
        }
      })))).flat();
    } else {
      [newSongs] = await this.getSongs.getSongs(query ?? '', playlistLimit, false);
    }

    if (newSongs.length === 0) {
      throw new Error('no songs found');
    }

    if (this.config.ENABLE_SPONSORBLOCK) {
      newSongs = await Promise.all(newSongs.map(this.skipNonMusicSegments.bind(this)));
    }

    const channel = await this.musicChannel(guild, player);

    const queuedSongs = newSongs.map(song => ({...song, addedInChannelId: channel.id, requestedBy: userId}));
    if (player.voiceConnection === null) {
      const connection = player.connect(voice[0]);
      player.prepareAudio(player.getCurrent() ?? queuedSongs[0]);
      await connection;
    } else {
      await player.ensureVoiceConnectionReady({disconnectOnTimeout: true});
    }

    queuedSongs.forEach((song, index) => {
      player.add(song, {immediate: addToFrontOfQueue, immediateOffset: index});
    });

    if (player.status === STATUS.IDLE || !player.getCurrent()) {
      await player.play();
    }

    if (!player.getCurrent()) {
      throw new Error('that one won\'t play, try another');
    }

    const title = escapeMarkdown(newSongs[0].title);
    const name = escapeMarkdown(await resolveName(guild, member.id));
    const content = newSongs.length === 1
      ? formatSongReply(title, '**', `** added${addToFrontOfQueue ? ' to the front' : ''} by ${name}`)
      : formatSongReply(title, '**', `** and ${newSongs.length - 1} other songs added by ${name}`);
    const receipt = channel.send({content, allowedMentions: {parse: []}});
    await this.sessionPlayer.attachToReply(player, channel, receipt).catch((error: unknown) => {
      console.warn(`Could not publish the session player for guild ${guild.id}: ${error instanceof Error ? error.message : String(error)}`);
    });

    return {title: newSongs[0].title, count: newSongs.length};
  }

  /** The text channel to post in when something was started from the dashboard. */
  public async musicChannel(guild: Guild, player: Player): Promise<GuildTextBasedChannel> {
    const channel = this.dashboardChannel(guild, [
      player.getCurrent()?.addedInChannelId,
      player.listeningSession?.snapshot()?.channelId,
      ...await this.panelChannelIds(guild),
      await this.lastSessionChannelId(guild),
    ]);
    if (!channel) {
      throw new Error('I can\'t find a text channel I\'m allowed to post in');
    }

    return channel;
  }

  /** Channels where a sticky /panel lives in this server (where people use the bot). */
  private async panelChannelIds(guild: Guild): Promise<string[]> {
    try {
      const saved = JSON.parse(await readFile(path.join(this.config.DATA_DIR, 'sticky-panels.json'), 'utf8')) as Record<string, string>;
      return Object.keys(saved).filter(channelId => guild.channels.cache.has(channelId));
    } catch {
      return [];
    }
  }

  /** Where music was last played in this server. */
  private async lastSessionChannelId(guild: Guild): Promise<string | undefined> {
    try {
      const last = await prisma.listeningSession.findFirst({where: {guildId: guild.id}, orderBy: {startedAt: 'desc'}, select: {channelId: true}});
      return last?.channelId ?? undefined;
    } catch {
      return undefined;
    }
  }

  private dashboardChannel(guild: Guild, preferredIds: Array<string | null | undefined>): GuildTextBasedChannel | undefined {
    const {me} = guild.members;
    const canPost = (channel: unknown): channel is GuildTextBasedChannel => {
      const text = channel as GuildTextBasedChannel | undefined;
      return Boolean(text?.isTextBased?.() && me && text.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]));
    };

    for (const id of preferredIds) {
      const preferred = id ? guild.channels.cache.get(id) : undefined;
      if (canPost(preferred)) {
        return preferred;
      }
    }

    const system = guild.systemChannel;
    if (canPost(system)) {
      return system;
    }

    return guild.channels.cache.find(channel => canPost(channel)) as GuildTextBasedChannel | undefined;
  }

  private async skipNonMusicSegments(song: SongMetadata) {
    if (!this.sponsorBlock
          || (this.sponsorBlockDisabledUntil && new Date() < this.sponsorBlockDisabledUntil)
          || song.source !== MediaSource.Youtube
          || !song.url) {
      return song;
    }

    try {
      const segments = await this.cache.wrap(
        async () => this.sponsorBlock?.getSegments(song.url, ['music_offtopic']),
        {
          key: song.url, // Value is too short for hashing
          expiresIn: ONE_HOUR_IN_SECONDS,
        },
      ) ?? [];
      const originalStart = song.offset;
      const originalEnd = song.offset + song.length;
      const skipSegments = segments
        .filter(({startTime, endTime}) => endTime > originalStart && startTime < originalEnd)
        .sort((a, b) => a.startTime - b.startTime)
        .reduce((acc: Array<{startTime: number; endTime: number}>, {startTime, endTime}) => {
          const previousSegment = acc[acc.length - 1];
          // If segments overlap merge
          if (previousSegment && previousSegment.endTime > startTime) {
            acc[acc.length - 1].endTime = Math.max(previousSegment.endTime, endTime);
          } else {
            acc.push({startTime, endTime});
          }

          return acc;
        }, []);

      const intro = skipSegments[0];
      const outro = skipSegments.at(-1);
      // SponsorBlock timestamps refer to the full source, including when this
      // queue entry is only a chapter. Clamp both trims to that entry's interval.
      const start = intro && intro.startTime <= originalStart + 2
        ? Math.min(originalEnd, Math.max(originalStart, Math.floor(intro.endTime)))
        : originalStart;
      const end = outro && outro.endTime >= originalEnd - 2
        ? Math.max(start, Math.min(originalEnd, outro.startTime))
        : originalEnd;
      song.offset = start;
      song.length = Math.max(0, end - start);

      return song;
    } catch (e) {
      if (!(e instanceof Error)) {
        console.error('Unexpected event occurred while fetching skip segments : ', e);
        return song;
      }

      if (!e.message.includes('404')) {
        // Don't log 404 response, it just means that there are no segments for given video
        console.warn(`Could not fetch skip segments for "${song.url}" :`, e);
      }

      if (e.message.includes('504')) {
        // Stop fetching SponsorBlock data when servers are down
        this.sponsorBlockDisabledUntil = new Date(new Date().getTime() + (this.sponsorBlockTimeoutDelay * 60_000));
      }

      return song;
    }
  }
}
