import {ChatInputCommandInteraction, EmbedBuilder, escapeMarkdown, MessageComponentInteraction} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import type Player from '../services/player.js';
import {activeLine, cleanArtistName, cleanTitle, findLyrics, type Lyrics} from '../utils/lyrics.js';
import {truncate} from '../utils/string.js';

const PREFIX = 'lyr';
const CHECK_MS = 500;
const MIN_EDIT_GAP_MS = 2000; // Discord slows down faster edits.
const FOLLOW_MS = 14 * 60_000; // Private messages can only be edited for 15 minutes.
const LINES_BEFORE = 2;
const LINES_AFTER = 5;

/** The lines around the one being sung, with that one highlighted. */
export const syncedView = (lyrics: Lyrics, position: number): string => {
  const lines = lyrics.synced ?? [];
  const now = activeLine(lines, position);
  const from = Math.max(0, now - LINES_BEFORE);
  return lines.slice(from, Math.max(now, 0) + LINES_AFTER + 1).map((line, index) => {
    const words = escapeMarkdown(line.text || '♪');
    return from + index === now ? `**▸ ${words}**` : from + index < now ? `*${words}*` : words;
  }).join('\n');
};

/** /lyrics and the 🎤 Lyrics button: a private message that follows along with the music. */
@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('lyrics')
    .setDescription('show the lyrics and follow along with the song');

  public readonly handledComponentPrefix = PREFIX;

  // One per person: opening it again replaces the earlier one.
  private readonly following = new Map<string, symbol>();

  constructor(@inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.open(interaction);
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    await this.open(interaction);
  }

  private async open(interaction: ChatInputCommandInteraction | MessageComponentInteraction) {
    const player = this.playerManager.get(interaction.guild!.id);
    if (!player.getCurrent()) {
      throw new Error('nothing is playing');
    }

    await interaction.deferReply({ephemeral: true});
    const token = Symbol('lyrics');
    this.following.set(interaction.user.id, token);
    const isCurrent = () => this.following.get(interaction.user.id) === token;
    void this.follow(interaction, player, isCurrent).catch(() => undefined).finally(() => {
      if (isCurrent()) {
        this.following.delete(interaction.user.id);
      }
    });
  }

  private async follow(interaction: ChatInputCommandInteraction | MessageComponentInteraction, player: Player, isCurrent: () => boolean) {
    const until = Date.now() + FOLLOW_MS;
    let shown = '';
    let editedAt = 0;
    let songKey = '';
    let lyrics: Lyrics | null = null;
    /* eslint-disable no-await-in-loop */
    while (isCurrent() && Date.now() < until) {
      const song = player.getCurrent();
      if (!song) {
        await interaction.editReply({embeds: [new EmbedBuilder().setColor(0x1DB954).setDescription('The music stopped.')]});
        return;
      }

      const key = `${song.source}|${song.url}|${song.offset}`;
      if (key !== songKey) {
        lyrics = song.isLive ? {found: false, synced: null, plain: null, instrumental: false}
          : await findLyrics({key, title: song.title, artist: song.artist, duration: song.length});
        songKey = key;
      }

      const text = this.text(lyrics!, player.getPosition());
      const signature = `${key}${text}`;
      if (signature !== shown && Date.now() - editedAt >= MIN_EDIT_GAP_MS) {
        await interaction.editReply({embeds: [new EmbedBuilder()
          .setColor(0x1DB954)
          .setTitle(truncate(`🎤 ${cleanTitle(song.title)} · ${cleanArtistName(song.artist)}`, 250))
          .setDescription(text)
          .setFooter({text: lyrics!.found ? 'Lyrics from LRCLIB (community). Only you can see this.' : 'Only you can see this. It keeps up with the next song.'})]});
        shown = signature;
        editedAt = Date.now();
      }

      await new Promise(resolve => {
        setTimeout(resolve, CHECK_MS).unref();
      });
    }
    /* eslint-enable no-await-in-loop */

    if (isCurrent()) {
      await interaction.editReply({content: 'Stopped following along. Press 🎤 Lyrics to start again.'});
    }
  }

  private text(lyrics: Lyrics, position: number): string {
    if (lyrics.instrumental) {
      return '♪ Instrumental';
    }

    if (lyrics.synced) {
      return truncate(syncedView(lyrics, position), 4000);
    }

    return lyrics.plain ? truncate(escapeMarkdown(lyrics.plain), 4000) : 'No lyrics found for this song.';
  }
}
