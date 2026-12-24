import {ChatInputCommandInteraction, escapeMarkdown, Guild, MessageComponentInteraction, VoiceChannel} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import {getSizeWithoutBots} from '../utils/channels.js';
import type Player from '../services/player.js';
import type {QueuedSong} from '../services/player-types.js';
import {truncate} from '../utils/string.js';
import {resolveName} from '../utils/member-names.js';

const PREFIX = 'vote';

interface SkipVote {
  song: QueuedSong;
  voters: Set<string>;
}

/** Majority of the people (not bots) in the bot's voice channel, at least one. */
export const votesNeeded = (listeners: number) => Math.max(1, Math.ceil(listeners / 2));

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('voteskip')
    .setDescription('vote to skip the current song (half the listeners skips it)');

  public readonly handledComponentPrefix = PREFIX;

  private readonly votes = new WeakMap<Player, SkipVote>();

  constructor(@inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.reply({content: await this.vote(interaction.guild!, interaction.user.id), allowedMentions: {parse: []}});
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    await interaction.reply({content: await this.vote(interaction.guild!, interaction.user.id), allowedMentions: {parse: []}});
  }

  /** Current vote count for the playing song (for the dashboard). */
  public status(guild: Guild): {votes: number; needed: number; voters: string[]} {
    const player = this.playerManager.get(guild.id);
    const channelId = player.voiceConnection?.joinConfig.channelId;
    const channel = channelId ? guild.channels.cache.get(channelId) as VoiceChannel | undefined : undefined;
    const needed = votesNeeded(channel ? getSizeWithoutBots(channel) : 0);
    const vote = this.votes.get(player);
    const voters = vote && vote.song === player.getCurrent() ? [...vote.voters] : [];
    return {votes: voters.length, needed, voters};
  }

  /** Records a vote and skips once enough listeners agree. Returns the public reply. */
  public async vote(guild: Guild, userId: string): Promise<string> {
    const player = this.playerManager.get(guild.id);
    const current = player.getCurrent();
    if (!current) {
      throw new Error('nothing is playing');
    }

    const channelId = player.voiceConnection?.joinConfig.channelId;
    const channel = channelId ? guild.channels.cache.get(channelId) as VoiceChannel | undefined : undefined;
    if (!channel?.members.has(userId)) {
      throw new Error('you have to be in the bot\'s voice channel to vote');
    }

    const title = `**${escapeMarkdown(truncate(current.title, 80))}**`;
    const name = escapeMarkdown(await resolveName(guild, userId));

    let vote = this.votes.get(player);
    if (vote?.song !== current) {
      vote = {song: current, voters: new Set()};
      this.votes.set(player, vote);
    }

    // Skipping your own song needs no vote.
    const ownSong = current.requestedBy === userId;
    if (!ownSong && vote.voters.has(userId)) {
      return `🗳️ ${name}, you already voted to skip ${title} (${vote.voters.size}/${votesNeeded(getSizeWithoutBots(channel))})`;
    }

    vote.voters.add(userId);
    const needed = votesNeeded(getSizeWithoutBots(channel));
    if (!ownSong && vote.voters.size < needed) {
      return `🗳️ ${name} voted to skip ${title}: **${vote.voters.size}/${needed}** votes. Hit Vote skip to agree.`;
    }

    this.votes.delete(player);
    const reason = ownSong ? `${name} skipped their own song` : `the vote passed (${vote.voters.size}/${needed})`;
    try {
      await player.forward(1);
    } catch (error: unknown) {
      if (error instanceof Error && error.message === 'No songs in queue to forward to.') {
        player.stop();
        return `⏭️ ${reason}: skipped ${title}. That was the last song in the queue.`;
      }

      throw error;
    }

    return `⏭️ ${reason}: skipped ${title}.`;
  }
}
