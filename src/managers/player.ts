import {AsyncLocalStorage} from 'node:async_hooks';
import {inject, injectable} from 'inversify';
import type {Except} from 'type-fest';
import {TYPES} from '../types.js';
import Player, {type PlayerOptions} from '../services/player.js';
import FileCacheProvider from '../services/file-cache.js';
import type YoutubeAPI from '../services/youtube-api.js';
import Config from '../services/config.js';
import {findSimilarSong} from '../services/autoplay.js';
import ListeningSession from '../services/listening-session.js';
import SessionHistoryStore from '../services/session-history-store.js';

/** Another bot account that only plays audio, so a second voice channel can have its own music. */
export interface VoiceAccount extends NonNullable<PlayerOptions['voice']> {
  canJoin: (guildId: string, channelId: string) => boolean;
}

interface Listener {
  guildId: string;
  /** The voice channel of the person asking. */
  channelId?: string | null;
  /** The message whose button they pressed. */
  messageId?: string;
  player?: Player;
}

const listener = new AsyncLocalStorage<Listener>();
// Long enough to look a song up and join, so two channels asking at once don't both get the same bot.
const CLAIM_MS = 60_000;

/** Runs a command or dashboard request so that players are picked by who is asking. */
export const asListener = async <T>(who: Except<Listener, 'player'>, run: () => Promise<T>): Promise<T> => listener.run({...who}, run);

@injectable()
export default class {
  // Per server: the main bot's player first, then one for each extra bot that has been needed.
  private readonly guildPlayers = new Map<string, Player[]>();
  private readonly voiceAccounts: VoiceAccount[] = [];
  private readonly claims = new Map<Player, {channelId: string; until: number}>();
  private readonly fileCache: FileCacheProvider;
  private readonly youtubeAPI: YoutubeAPI;
  private readonly config: Config;

  constructor(@inject(TYPES.FileCache) fileCache: FileCacheProvider,
    @inject(TYPES.Services.YoutubeAPI) youtubeAPI: YoutubeAPI,
    @inject(TYPES.Config) config: Config,
    @inject(TYPES.Services.SessionHistoryStore) private readonly sessionHistoryStore?: SessionHistoryStore) {
    this.fileCache = fileCache;
    this.youtubeAPI = youtubeAPI;
    this.config = config;
  }

  addVoiceAccount(account: VoiceAccount): void {
    this.voiceAccounts.push(account);
  }

  /**
   * The player for the person asking: the one in their voice channel, else the
   * one whose card they clicked, else a free bot, else the main bot.
   * Pass claimChannelId when about to play there, so nobody else gets that bot meanwhile.
   */
  get(guildId: string, claimChannelId?: string): Player {
    const who = listener.getStore();
    const context = who?.guildId === guildId ? who : undefined;
    if (this.voiceAccounts.length === 0) {
      return this.slot(guildId, 0);
    }

    if (context?.player && !claimChannelId) {
      return context.player;
    }

    const player = this.choose(guildId, claimChannelId ?? context?.channelId, claimChannelId ? undefined : context?.messageId);
    if (claimChannelId && !player.channelId) {
      this.claims.set(player, {channelId: claimChannelId, until: Date.now() + CLAIM_MS});
    }

    if (context) {
      context.player = player;
    }

    return player;
  }

  /**
   * Returns a player only when the guild already has one. Reaction events use
   * this to avoid allocating idle players for unrelated Discord messages.
   */
  getExisting(guildId: string): Player | undefined {
    return this.guildPlayers.get(guildId)?.[0];
  }

  /** Every player this server has used, the main bot's first. */
  all(guildId: string): Player[] {
    return (this.guildPlayers.get(guildId) ?? []).filter(Boolean);
  }

  /** 0 for the main bot, 1 and up for the extra ones. */
  slotOf(player: Player): number {
    return this.guildPlayers.get(player.guildId)?.indexOf(player) ?? 0;
  }

  bySlot(guildId: string, index: number): Player {
    return this.slot(guildId, index);
  }

  /** Whether that bot is logged in and allowed into the channel. */
  canUse(guildId: string, index: number, channelId: string): boolean {
    return index === 0 || Boolean(this.voiceAccounts[index - 1]?.canJoin(guildId, channelId));
  }

  everyPlayer(): Player[] {
    return [...this.guildPlayers.keys()].flatMap(guildId => this.all(guildId));
  }

  private choose(guildId: string, channelId?: string | null, messageId?: string): Player {
    const players = this.all(guildId);
    const here = channelId ? players.find(player => this.channelOf(player) === channelId) : undefined;
    const clicked = messageId ? players.find(player => player.listeningSession?.snapshot()?.messageId === messageId) : undefined;
    if (here ?? clicked) {
      return (here ?? clicked)!;
    }

    if (!channelId) {
      return players.find(player => this.channelOf(player)) ?? this.slot(guildId, 0);
    }

    const main = this.slot(guildId, 0);
    if (!this.channelOf(main)) {
      return main;
    }

    const free = this.voiceAccounts.findIndex((account, index) => {
      const player = this.guildPlayers.get(guildId)?.[index + 1];
      return (!player || !this.channelOf(player)) && account.canJoin(guildId, channelId);
    });
    return free === -1 ? main : this.slot(guildId, free + 1);
  }

  private channelOf(player: Player): string | undefined {
    if (player.channelId) {
      this.claims.delete(player);
      return player.channelId;
    }

    const claim = this.claims.get(player);
    return claim && claim.until > Date.now() ? claim.channelId : undefined;
  }

  private slot(guildId: string, index: number): Player {
    const players = this.guildPlayers.get(guildId) ?? [];
    this.guildPlayers.set(guildId, players);
    players[index] ??= new Player(
      this.fileCache,
      guildId,
      async song => this.youtubeAPI.findAudioFallback(song),
      this.config.PLAYING_MESSAGE_UPDATE_INTERVAL_SECONDS,
      this.sessionHistoryStore ? new ListeningSession(guildId, this.sessionHistoryStore) : undefined,
      {findSimilarSong, showChannel: () => this.voiceAccounts.length > 0, voice: index === 0 ? undefined : this.voiceAccounts[index - 1]},
    );
    return players[index];
  }
}
