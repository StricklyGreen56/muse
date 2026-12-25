import {ChannelType, EmbedBuilder, escapeMarkdown, MessageFlags, PermissionFlagsBits, type ButtonInteraction, type Client, type GuildTextBasedChannel, type Message} from 'discord.js';
import {inject, injectable, optional} from 'inversify';
import {Routes} from 'discord-api-types/v10';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import type Player from './player.js';
import {STATUS} from './player-types.js';
import type {ListeningSessionEntry, ListeningSessionRecord} from './listening-session.js';
import SessionHistoryStore from './session-history-store.js';
import SessionHistoryPublisher from './session-history-publisher.js';
import SpotifyCatalog from './spotify-catalog.js';
import ThirdParty from './third-party.js';
import {lookUpSpotify} from '../utils/spotify-links.js';
import {likeCount, songRatings} from '../utils/ratings.js';
import canUsePlaybackCommand from '../utils/can-use-playback-command.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import {buildHistoryMessages, buildMoreMessage, buildQueueMessage, buildReceiptLine, buildSessionMessage, buildSessionMessages, buildStartedLines, SESSION_BUTTON_PREFIX} from '../utils/build-session-message.js';

// SUPPRESS_NOTIFICATIONS: a card per song shouldn't ping anyone. This discord.js has no name for it yet.
const SILENT = 4096 as never;

/** "X added" says nothing the card doesn't once X is what's playing. Replies with a note in brackets are kept. */
const isRedundant = ({content}: Message, player: Player) => {
  const current = player.getCurrent();
  const start = `**${escapeMarkdown(current?.title ?? '')}** added`;
  return Boolean(current) && content.startsWith(start) && !content.slice(start.length).includes('(')
    && !player.getQueue().some(song => song.title === current!.title);
};

/** Radio stations bring their own logo links, and Discord refuses the whole card over one it doesn't like. Try again without it. */
const withArtFallback = async <P extends {embeds: EmbedBuilder[]}, T>(payload: P, publish: (payload: P) => Promise<T>): Promise<T> => {
  try {
    return await publish(payload);
  } catch (error: unknown) {
    const isRefused = Boolean(error && typeof error === 'object' && 'code' in error && error.code === 50035);
    if (!isRefused || !payload.embeds.some(embed => embed.data.thumbnail)) {
      throw error;
    }

    console.warn(`Discord refused a player card, trying without its picture: ${(error as Error).message}`);
    return publish({...payload, embeds: payload.embeds.map(embed => new EmbedBuilder({...embed.data, thumbnail: undefined}))});
  }
};

const isMissingMessage = (error: unknown): boolean => Boolean(error && typeof error === 'object' && 'code' in error && error.code === 10008);
const playbackCommands: Record<string, string> = {
  previous: 'unskip', next: 'next', pause: 'pause', resume: 'resume', backward: 'seek', forward: 'fseek', shuffle: 'shuffle', stop: 'stop',
};

@injectable()
export default class SessionPlayer {
  private readonly publications = new Map<string, Promise<unknown>>();
  private readonly actions = new Map<string, Promise<unknown>>();
  private interruptedSessions: ListeningSessionRecord[] = [];
  private readonly historyPublisher: SessionHistoryPublisher;
  private readonly catalog?: SpotifyCatalog;
  // Finished songs that already have their "Started playing" line.
  private readonly lined = new WeakMap<Player, {sessionId: string; entryIds: Set<string>}>();

  constructor(
    @inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager,
    @inject(TYPES.Services.SessionHistoryStore) private readonly store: SessionHistoryStore,
    @inject(TYPES.ThirdParty) @optional() thirdParty?: ThirdParty,
  ) {
    this.historyPublisher = new SessionHistoryPublisher(store);
    this.catalog = thirdParty ? new SpotifyCatalog(thirdParty.spotify) : undefined;
  }

  public async ensureMessage(player: Player, channel: GuildTextBasedChannel, expectedSessionId?: string): Promise<string> {
    const controller = player.listeningSession;
    if (expectedSessionId && controller?.snapshot()?.id !== expectedSessionId) {
      throw new Error('This listening session has ended.');
    }

    // Save the origin before publication can fail. A later recovery request in
    // another channel must not move this session's private listening history.
    controller?.setChannel(channel.id);
    const captured = controller?.snapshot();
    if (!controller || !captured) {
      throw new Error('No listening session is available.');
    }

    // Pin this request before waiting for another publication or database write.
    // A Stop or new session must not erase the captured session's first recap.
    return this.serialize(this.publications, player.guildId, async () => {
      await controller.flush();
      let session = await this.capturedSession(player, captured.id);
      const originalChannelId = session.channelId ?? captured.channelId;
      const originalChannel = !originalChannelId || originalChannelId === channel.id
        ? channel : await channel.client.channels.fetch(originalChannelId);
      if (!originalChannel?.isTextBased() || !('guild' in originalChannel) || originalChannel.guild.id !== player.guildId) {
        throw new Error('The player channel is no longer accessible.');
      }

      let card: Message | undefined;
      if (session.messageId) {
        try {
          card = await originalChannel.messages.fetch({message: session.messageId, force: true});
        } catch (error) {
          if (!isMissingMessage(error)) {
            throw error;
          }
        }
      }

      session = await this.capturedSession(player, captured.id);
      if (!card) {
        card = await withArtFallback(buildSessionMessage(session, session.endedAt ? undefined : player), async payload => originalChannel.send(payload));
        // Persist a late card on its captured record, never on a newer session.
        if (controller.snapshot()?.id !== captured.id) {
          await this.archivePublication(player, captured.id, card, originalChannel);
          return `https://discord.com/channels/${player.guildId}/${card.channelId}/${card.id}`;
        }

        try {
          await controller.setMessage(card.channelId, card.id);
        } catch (error) {
          await card.delete().catch(() => undefined);
          throw error;
        }
      }

      const bound = await this.capturedSession(player, captured.id);
      if (bound.endedAt) {
        await this.publishMessages(card, originalChannel, bound);
        return `https://discord.com/channels/${player.guildId}/${card.channelId}/${card.id}`;
      }

      this.installUpdater(player, originalChannel, card, captured.id);
      await this.historyPublisher.publish(originalChannel, bound, buildSessionMessages(bound, player).slice(1), {force: true});
      player.refreshPlayingMessage();
      return `https://discord.com/channels/${player.guildId}/${card.channelId}/${card.id}`;
    });
  }

  /** Move the live player onto the latest public receipt in its original channel. */
  public async attachToReply(player: Player, channel: GuildTextBasedChannel, receipt: Promise<Message>): Promise<void> {
    // Observe send failures immediately, even while an earlier publication runs.
    const result = receipt.then(card => ({card}), (error: unknown) => ({error}));
    const controller = player.listeningSession;
    controller?.setChannel(channel.id);
    const captured = controller?.snapshot();
    if (!controller || !captured) {
      throw new Error('No listening session is available.');
    }

    // Reserve order synchronously, before the Discord send or any other await.
    await this.serialize(this.publications, player.guildId, async () => {
      const sent = await result;
      if ('error' in sent) {
        throw sent.error;
      }

      const {card} = sent;
      if (!this.isPublicReceipt(card, channel, player.guildId)) {
        throw new Error('The player needs a public bot receipt in its text channel.');
      }

      await controller.flush();
      let session = await this.capturedSession(player, captured.id);
      // A request elsewhere may have its own receipt, but never moves history.
      if (!this.canMoveToReceipt(session, card)) {
        if (card.channelId === session.channelId && card.id !== session.messageId) {
          await (isRedundant(card, player) ? card.delete() : card.edit(buildReceiptLine(card.content))).catch(() => undefined);
        }

        return;
      }

      let previous: Message | undefined;
      if (session.messageId) {
        try {
          previous = await channel.messages.fetch({message: session.messageId, force: true});
        } catch (error) {
          if (!isMissingMessage(error)) {
            throw error;
          }
        }
      }

      const previousId = session.messageId;
      const clear = {embeds: [], components: [], allowedMentions: {parse: [] as never[]}};
      let rendered: ListeningSessionRecord;
      try {
        session = await this.capturedSession(player, captured.id);
        const payload = buildSessionMessage(session, session.endedAt ? undefined : player);
        // First prove the new message is editable without enabling its controls.
        await withArtFallback(payload, async safe => card.edit({...safe, content: undefined, components: []}));
        if (previous) {
          await previous.edit(previous.content ? clear : {components: []});
        }

        await this.bindCapturedMessage(player, captured.id, channel.id, card.id);
        if (controller.snapshot()?.id === captured.id) {
          this.installUpdater(player, channel, card, captured.id);
        }

        rendered = await this.capturedSession(player, captured.id);
        await withArtFallback(buildSessionMessage(rendered, rendered.endedAt ? undefined : player), async safe =>
          card.edit({...safe, content: isRedundant(card, player) ? '' : undefined}));
      } catch (error) {
        await this.restorePublication(player, channel, {card, previous, previousId, captured});
        throw error;
      }

      if (previous) {
        const finished = rendered.endedAt ? [] : this.takeFinished(player, rendered);
        if (finished.length > 0) {
          await previous.edit(buildStartedLines(finished)).catch(() => undefined);
        } else if (previous.content) {
          await previous.edit(buildReceiptLine(previous.content)).catch(() => undefined);
        } else {
          // Only an empty standalone player can be removed.
          await previous.delete().catch(() => undefined);
        }
      }

      try {
        await this.historyPublisher.publish(channel, rendered, buildSessionMessages(rendered, rendered.endedAt ? undefined : player).slice(1), {force: true});
        if (rendered.endedAt) {
          await this.store.markRecovered(rendered.id);
          this.historyPublisher.forget(rendered.id);
        }
      } catch (error) {
        if (controller.snapshot()?.id === captured.id) {
          player.refreshPlayingMessage();
        }

        throw error;
      }
    });
  }

  /** Run before login so a newly started session cannot be marked interrupted. */
  public async prepareRecovery(): Promise<void> {
    this.interruptedSessions = await this.store.interruptOpenSessions();
  }

  public async recover(client: Client): Promise<void> {
    const interrupted = this.interruptedSessions;
    this.interruptedSessions = [];
    await Promise.all(interrupted.map(async session => this.serialize(this.publications, session.guildId, async () => {
      if (!session.channelId) {
        return;
      }

      try {
        const channel = await client.channels.fetch(session.channelId);
        if (!channel?.isTextBased() || !('guild' in channel) || channel.guild.id !== session.guildId) {
          throw new Error('The original player channel is no longer accessible.');
        }

        let card: Message | undefined;
        if (session.messageId) {
          try {
            card = await channel.messages.fetch({message: session.messageId, force: true});
          } catch (error) {
            if (!isMissingMessage(error)) {
              throw error;
            }
          }
        }

        if (!card) {
          // A crash before publication or a deleted card must not leave saved
          // history without a reachable entry point after restart.
          const replacement = await channel.send(buildSessionMessage(session));
          try {
            await this.store.save({...session, channelId: channel.id, messageId: replacement.id});
            card = replacement;
          } catch (error) {
            await replacement.delete().catch(() => undefined);
            throw error;
          }
        }

        // Acknowledge recovery only after every public continuation is saved.
        await this.publishMessages(card, channel, session);
      } catch {
        // Never move saved history into a different channel when its original
        // channel cannot be read or written.
        console.error(`Could not refresh archived listening-session card ${session.id}.`);
      }
    })));
  }

  public async handleButton(interaction: ButtonInteraction): Promise<void> {
    if (!interaction.customId.startsWith(SESSION_BUTTON_PREFIX)) {
      return;
    }

    // Start every acknowledgement immediately, but reserve transport order
    // before any REST or database wait can let a later click overtake this one.
    const acknowledgement = interaction.deferReply({ephemeral: true}).then(
      () => ({ok: true as const}),
      (error: unknown) => ({ok: false as const, error}),
    );
    const run = async () => {
      const result = await acknowledgement;
      if (!result.ok) {
        throw result.error;
      }

      await this.handleAcknowledgedButton(interaction);
    };

    const action = interaction.customId.slice(SESSION_BUTTON_PREFIX.length).split(':')[1];
    if (interaction.guild && Object.keys(playbackCommands).includes(action)) {
      await this.serialize(this.actions, interaction.guild.id, run);
    } else {
      await run();
    }
  }

  private async handleAcknowledgedButton(interaction: ButtonInteraction): Promise<void> {
    const parts = interaction.customId.slice(SESSION_BUTTON_PREFIX.length).split(':');
    const [sessionId, action, rawPage] = parts;
    const page = Number(rawPage);
    if (parts.length !== 3 || !/^[\da-f-]{36}$/i.test(sessionId) || !Number.isSafeInteger(page) || page < 0
      || !interaction.guild || !['history', 'queue', 'more', ...Object.keys(playbackCommands)].includes(action)) {
      await interaction.editReply('This player control is no longer available.');
      return;
    }

    await Promise.all(this.playerManager.all(interaction.guild.id).map(async player => player.listeningSession?.flush()));
    const session = await this.store.load(sessionId, interaction.guild.id);
    if (!session || !await this.canReadSession(interaction, session)) {
      await interaction.editReply('This listening session is not available in this channel.');
      return;
    }

    if (action === 'history') {
      // Old deployed buttons remain readable, but never require pagination.
      const [first, ...rest] = buildHistoryMessages(session);
      await interaction.editReply(first);
      for (const payload of rest) {
        // eslint-disable-next-line no-await-in-loop
        await interaction.followUp({...payload, ephemeral: true});
      }

      return;
    }

    if (!interaction.message.flags.has(MessageFlags.Ephemeral) && interaction.message.id !== session.messageId) {
      await interaction.editReply('The player moved. Use the controls on its latest queue receipt.');
      return;
    }

    const queuePageSize = action === 'queue'
      ? (await getGuildSettings(interaction.guild.id)).defaultQueuePageSize : undefined;
    const player = this.currentPlayer(session);
    if (!player) {
      await interaction.editReply('This listening session has ended. Its history is still available.');
      return;
    }

    if (action === 'queue' && !player.getCurrent()) {
      await interaction.editReply('The queue is empty.');
      return;
    }

    if (action === 'queue' || action === 'more') {
      await interaction.editReply(action === 'queue' ? buildQueueMessage(session, player, page, queuePageSize) : buildMoreMessage(session, player));
      return;
    }

    await this.handleTransportButton(interaction, session, action);
  }

  private async handleTransportButton(interaction: ButtonInteraction, session: ListeningSessionRecord, action: string): Promise<void> {
    const {guild} = interaction;
    const active = this.currentPlayer(session);
    if (!guild || !active || !session.messageId || !session.channelId) {
      await interaction.editReply('This listening session has ended.');
      return;
    }

    const channel = await guild.channels.fetch(session.channelId, {force: true});
    if (!channel?.isTextBased()) {
      await interaction.editReply('The player channel is no longer accessible.');
      return;
    }

    let card: Message;
    try {
      card = await channel.messages.fetch({message: session.messageId, force: true});
    } catch (error) {
      if (!isMissingMessage(error)) {
        throw error;
      }

      if (this.currentPlayer(session) !== active) {
        await interaction.editReply('This listening session has ended.');
        return;
      }

      await this.ensureMessage(active, channel, session.id);
      await interaction.editReply('The player card was replaced. Use its new controls.');
      return;
    }

    const {messageId} = session;
    const canControl = () => this.currentPlayer(session) === active
      && active.listeningSession?.snapshot()?.messageId === messageId
      && guild.members.cache.get(interaction.user.id)?.voice.channelId === active.voiceConnection?.joinConfig.channelId
      && Boolean(active.voiceConnection?.joinConfig.channelId);
    const command = playbackCommands[action];
    if (!canControl() || !await canUsePlaybackCommand(card, interaction.user.id, command) || !canControl()) {
      await interaction.editReply('Join the bot\'s voice channel and check your permission to use this command.');
      return;
    }

    await this.applyAction(active, action);
    active.refreshPlayingMessage();
    await active.listeningSession?.flush();
    // The shared card shows the result. Keep failures private, but leave no
    // extra confirmation message after a successful control action.
    await interaction.deleteReply();
  }

  private currentPlayer(session: ListeningSessionRecord): Player | undefined {
    return this.playerManager.all(session.guildId).find(player => {
      const current = player.listeningSession?.snapshot();
      return current?.id === session.id && !current.endedAt;
    });
  }

  private async capturedSession(player: Player, sessionId: string): Promise<ListeningSessionRecord> {
    const current = player.listeningSession?.snapshot();
    if (current?.id === sessionId) {
      return current;
    }

    await player.listeningSession?.flush();
    const saved = await this.store.load(sessionId, player.guildId);
    if (!saved) {
      throw new Error('The listening-session history is not available.');
    }

    return saved;
  }

  private canMoveToReceipt(session: ListeningSessionRecord, card: Message): boolean {
    return session.channelId === card.channelId && (!session.messageId || !/^\d+$/.test(session.messageId)
      || BigInt(card.id) > BigInt(session.messageId));
  }

  private async restorePublication(player: Player, channel: GuildTextBasedChannel, {card, previous, previousId, captured}: {
    card: Message; previous?: Message; previousId: string | null; captured: ListeningSessionRecord;
  }): Promise<void> {
    const load = async () => this.capturedSession(player, captured.id)
      .catch(async () => this.store.load(captured.id, player.guildId)).catch(() => undefined);
    const failed = await load();
    if (failed?.messageId === card.id) {
      await this.bindCapturedMessage(player, captured.id, channel.id, previousId).catch(() => undefined);
    }

    const restored = await load();
    // If persistence also rejects rollback, retain the newly bound card and
    // its retrying updater instead of clearing the only recoverable player.
    const retained = restored?.messageId === card.id ? card : previous;
    const abandoned = retained === card ? previous : card;
    if (abandoned) {
      await abandoned.edit(abandoned.content ? {embeds: [], components: []} : {components: []}).catch(() => undefined);
    }

    if (retained) {
      const current = player.listeningSession?.snapshot();
      if (restored?.messageId === retained.id && current?.id === captured.id) {
        this.installUpdater(player, channel, retained, captured.id);
      }

      const payload = buildSessionMessage(restored ?? captured, current?.id === captured.id ? player : undefined);
      await retained.edit({...payload, content: undefined}).catch(() => {
        if (current?.id === captured.id) {
          player.refreshPlayingMessage();
        }
      });
    }
  }

  /** Finished songs without a line yet. Each is handed out once. */
  private takeFinished(player: Player, session: ListeningSessionRecord): ListeningSessionEntry[] {
    const known = this.lined.get(player);
    const entryIds = known?.sessionId === session.id ? known.entryIds : new Set<string>();
    this.lined.set(player, {sessionId: session.id, entryIds});
    const finished = session.entries.filter(entry => entry.status !== 'playing' && !entryIds.has(entry.id));
    for (const entry of finished) {
      entryIds.add(entry.id);
    }

    return finished;
  }

  /** A new song gets a new card at the bottom, and the old card shrinks to one line. */
  private async startNextCard(player: Player, channel: GuildTextBasedChannel, sessionId: string): Promise<void> {
    await this.serialize(this.publications, player.guildId, async () => {
      const controller = player.listeningSession!;
      await controller.flush();
      const session = controller.snapshot();
      if (session?.id !== sessionId || session.endedAt || !session.messageId || !player.getCurrent()) {
        return;
      }

      const finished = this.takeFinished(player, session);
      if (finished.length === 0) {
        return;
      }

      const card = await withArtFallback(buildSessionMessage(session, player), async payload => channel.send({...payload, flags: SILENT}));
      try {
        if (controller.snapshot()?.id !== sessionId) {
          throw new Error('The session ended while its next card was being sent.');
        }

        await controller.setMessage(channel.id, card.id);
      } catch (error: unknown) {
        await card.delete().catch(() => undefined);
        throw error;
      }

      this.installUpdater(player, channel, card, sessionId);
      player.refreshPlayingMessage();
      await channel.messages.edit(session.messageId, buildStartedLines(finished));
    });
  }

  private lookUpCurrentSong(player: Player): void {
    const song = player.getCurrent();
    if (song && !song.isLive) {
      const shown = likeCount(player.guildId, song);
      void songRatings(player.guildId, song).then(({likes}) => {
        if (likes !== shown) {
          player.refreshPlayingMessage();
        }
      }, () => undefined); // Only the number on the button is missing.
    }

    if (song && this.catalog) {
      void lookUpSpotify(song, this.catalog).then(isFound => {
        if (isFound) {
          player.refreshPlayingMessage();
        }
      }, () => undefined); // Spotify being down only costs the link.
    }
  }

  private isPublicReceipt(card: Message, channel: GuildTextBasedChannel, guildId: string): boolean {
    return Boolean(channel.client.user?.id) && card.author.id === channel.client.user?.id
      && card.guildId === guildId && card.channelId === channel.id && channel.guild.id === guildId
      && !card.flags.has(MessageFlags.Ephemeral) && /^\d+$/.test(card.id) && Boolean(card.content.trim());
  }

  private installUpdater(player: Player, channel: GuildTextBasedChannel, card: Message, sessionId: string): void {
    const controller = player.listeningSession!;
    this.lookUpCurrentSong(player);
    player.onSongStarted = () => {
      this.lookUpCurrentSong(player);
      void this.startNextCard(player, channel, sessionId).catch((error: unknown) => {
        console.warn(`Could not post a new player card for guild ${player.guildId}: ${error instanceof Error ? error.message : String(error)}`);
      });
    };

    player.setPlayingMessageUpdater(async () => this.serialize(this.publications, player.guildId, async () => {
      await controller.flush();
      const current = controller.snapshot();
      const snapshot = current?.id === sessionId ? current : await this.capturedSession(player, sessionId);
      if (snapshot.messageId !== card.id || snapshot.channelId !== card.channelId) {
        return;
      }

      await this.publishMessages(card, channel, snapshot, current?.id === sessionId ? player : undefined);
    }), card.id, {keepAfterFinish: true, retryOnError: true});
  }

  private async bindCapturedMessage(player: Player, sessionId: string, channelId: string, messageId: string | null): Promise<void> {
    const controller = player.listeningSession!;
    if (controller.snapshot()?.id === sessionId) {
      await controller.setMessage(channelId, messageId);
      return;
    }

    const archived = await this.capturedSession(player, sessionId);
    if (!archived.endedAt) {
      throw new Error('The completed listening-session history is not available.');
    }

    await this.store.save({...archived, channelId, messageId});
  }

  private async archivePublication(player: Player, sessionId: string, card: Message, channel: GuildTextBasedChannel): Promise<void> {
    try {
      await player.listeningSession?.flush();
      const completed = await this.store.load(sessionId, player.guildId);
      if (!completed?.endedAt) {
        throw new Error('The completed listening-session history is not available.');
      }

      // The controller now owns a different session. Bind only the completed
      // record so this late card's history link still works after a restart.
      const bound = {...completed, channelId: card.channelId, messageId: card.id};
      await this.store.save(bound);
    } catch (error) {
      await card.delete().catch(() => undefined);
      throw error;
    }

    const bound = await this.store.load(sessionId, player.guildId);
    if (bound) {
      await this.publishMessages(card, channel, bound);
    }
  }

  private async publishMessages(card: Message, channel: GuildTextBasedChannel, session: ListeningSessionRecord, player?: Player): Promise<void> {
    const [first, ...history] = buildSessionMessages(session, player);
    // Once it's over, the card is just the recap line; until then keep the "added" text above it.
    await withArtFallback(first, async safe => card.edit({...safe, content: session.endedAt ? '' : undefined}));
    await this.historyPublisher.publish(channel, {...session, channelId: card.channelId, messageId: card.id}, history, {force: Boolean(session.endedAt)});
    if (session.endedAt) {
      await this.store.markRecovered(session.id);
      this.historyPublisher.forget(session.id);
    }
  }

  private async canReadSession(interaction: ButtonInteraction, session: ListeningSessionRecord): Promise<boolean> {
    if (!interaction.guild || !session.channelId || interaction.channelId !== session.channelId) {
      return false;
    }

    try {
      const [member, channel] = await Promise.all([
        interaction.guild.members.fetch({user: interaction.user.id, force: true}),
        interaction.guild.channels.fetch(session.channelId, {force: true}),
        interaction.guild.roles.fetch(),
      ]);
      if (!channel?.isTextBased()) {
        return false;
      }

      if (channel.isThread() && (!channel.parentId || !await interaction.guild.channels.fetch(channel.parentId, {force: true}))) {
        return false;
      }

      if (!channel.permissionsFor(member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
        return false;
      }

      if (channel.type === ChannelType.PrivateThread && !channel.permissionsFor(member)?.has(PermissionFlagsBits.ManageThreads)) {
        // The pinned ThreadMemberManager may return the entire member list
        // for an uncached user. Query that exact user afresh and check its ID.
        const membership = await channel.client.rest.get(Routes.threadMembers(channel.id, interaction.user.id));
        if (!membership || typeof membership !== 'object' || !('user_id' in membership) || membership.user_id !== interaction.user.id) {
          return false;
        }
      }

      return true;
    } catch {
      return false;
    }
  }

  private async applyAction(player: Player, action: string): Promise<void> {
    if (action === 'previous' && player.canGoBack()) {
      await player.back();
    } else if (action === 'next' && player.canGoForward(1)) {
      await player.forward(1);
    } else if (action === 'pause' && player.status === STATUS.PLAYING) {
      player.pause();
    } else if (action === 'resume' && player.status === STATUS.PAUSED && player.getCurrent()) {
      await player.play();
    } else if (action === 'stop') {
      player.stop();
    } else if (action === 'shuffle') {
      player.shuffle();
    } else if (action === 'backward' || action === 'forward') {
      const track = player.getCurrent();
      if (track && !track.isLive) {
        const target = Math.max(0, Math.min(track.length, player.getPosition() + (action === 'forward' ? 10 : -10)));
        await player.seek(target, {preservePausedState: true});
      }
    }
  }

  private async serialize<T>(pending: Map<string, Promise<unknown>>, key: string, action: () => Promise<T>): Promise<T> {
    const task = (pending.get(key) ?? Promise.resolve()).catch(() => undefined).then(action);
    pending.set(key, task);
    try {
      return await task;
    } finally {
      if (pending.get(key) === task) {
        pending.delete(key);
      }
    }
  }
}
