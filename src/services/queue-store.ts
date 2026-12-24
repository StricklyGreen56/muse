import {promises as fs} from 'node:fs';
import path from 'node:path';
import {ChannelType, type Client, type GuildTextBasedChannel} from 'discord.js';
import type PlayerManager from '../managers/player.js';
import {getSizeWithoutBots} from '../utils/channels.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import type {PlayerSnapshot} from './player.js';
import type SessionPlayer from './session-player.js';

const SAVE_MS = 10_000;
const MAX_AGE_MS = 30 * 60_000;
const HELPER_WAIT_MS = 30_000;

export interface SavedPlayer extends PlayerSnapshot {
  guildId: string;
  slot: number; // 0 is the main bot, then the helpers
}

interface SavedFile {
  savedAt: number;
  players: SavedPlayer[];
}

/** Keeps what's playing on disk, so a restart or crash can pick up where it left off. */
export default class QueueStore {
  private readonly file: string;
  private last = '';
  private timer?: NodeJS.Timeout;

  constructor(dataDir: string, private readonly players: PlayerManager) {
    this.file = path.join(dataDir, 'queues.json');
  }

  start(): void {
    this.timer = setInterval(() => {
      void this.save().catch((error: unknown) => {
        console.warn(`Could not save the queue: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, SAVE_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async save(): Promise<void> {
    const players: SavedPlayer[] = this.players.everyPlayer().flatMap(player => {
      const snapshot = player.snapshot();
      return snapshot ? [{...snapshot, guildId: player.guildId, slot: this.players.slotOf(player)}] : [];
    });
    const content = JSON.stringify(players);
    if (content === this.last && players.length === 0) {
      return;
    }

    // Write beside it first, so a crash mid-write can't leave half a file.
    await fs.writeFile(`${this.file}.tmp`, JSON.stringify({savedAt: Date.now(), players}));
    await fs.rename(`${this.file}.tmp`, this.file);
    this.last = content;
  }

  /** Goes back to each channel that still has people in it (or 24/7 mode on) and continues the song. */
  async restore(client: Client, sessionPlayer: Pick<SessionPlayer, 'ensureMessage'>): Promise<number> {
    let saved: SavedFile;
    try {
      saved = JSON.parse(await fs.readFile(this.file, 'utf8')) as SavedFile;
    } catch {
      return 0; // First start, or an unreadable file.
    }

    if (!Array.isArray(saved.players) || Date.now() - saved.savedAt > MAX_AGE_MS) {
      return 0;
    }

    const results = await Promise.all(saved.players.map(async player => {
      try {
        return await this.restorePlayer(client, sessionPlayer, player);
      } catch (error: unknown) {
        console.warn(`Could not resume the queue in guild ${player.guildId}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    }));
    return results.filter(Boolean).length;
  }

  private async restorePlayer(client: Client, sessionPlayer: Pick<SessionPlayer, 'ensureMessage'>, saved: SavedPlayer): Promise<boolean> {
    const guild = client.guilds.cache.get(saved.guildId);
    const channel = guild?.channels.cache.get(saved.channelId);
    if (!guild || channel?.type !== ChannelType.GuildVoice) {
      return false;
    }

    const isEmpty = getSizeWithoutBots(channel) === 0;
    const {stayInVoice} = await getGuildSettings(saved.guildId);
    if (isEmpty && !(stayInVoice && saved.slot === 0)) {
      return false;
    }

    // Helper bots log in a moment after the main one.
    const deadline = Date.now() + HELPER_WAIT_MS;
    while (!this.players.canUse(saved.guildId, saved.slot, saved.channelId)) {
      if (Date.now() > deadline) {
        return false;
      }

      // eslint-disable-next-line no-await-in-loop
      await new Promise(resolve => {
        setTimeout(resolve, 1000);
      });
    }

    const player = this.players.bySlot(saved.guildId, saved.slot);
    if (player.channelId || player.getCurrent()) {
      return false; // Someone was faster and already started something.
    }

    await player.restore(channel, saved, {paused: isEmpty});
    const text = guild.channels.cache.get(player.getCurrent()?.addedInChannelId ?? '');
    if (text?.isTextBased()) {
      await sessionPlayer.ensureMessage(player, text as GuildTextBasedChannel).catch(() => {
        console.warn(`Resumed the queue in guild ${saved.guildId}, but couldn't post the player card.`);
      });
    }

    return true;
  }
}
