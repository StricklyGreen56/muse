import {ChatInputCommandInteraction, escapeMarkdown, MessageComponentInteraction} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import type Player from '../services/player.js';
import {MediaSource} from '../services/player-types.js';
import {rateSong, songRatings, type RatedSong} from '../utils/ratings.js';
import {songHash} from '../utils/song-identity.js';
import {songName} from '../utils/spotify-links.js';
import {truncate} from '../utils/string.js';

const PREFIX = 'rate';

export const currentSong = (player: Player): RatedSong | null => {
  const song = player.getCurrent();
  return song && !song.isLive ? {title: song.title, artist: song.artist, url: song.url, source: MediaSource[song.source], length: song.length} : null;
};

/** Likes or dislikes a song. Doing it again takes it back. */
export const toggleRating = async (player: Player, userId: string, song: RatedSong, wanted: 1 | -1): Promise<string> => {
  const {mine} = await songRatings(player.guildId, song, userId);
  const value = mine === wanted ? 0 : wanted;
  await rateSong(player.guildId, userId, song, value);
  player.forgetAutoplayPick();
  player.refreshPlayingMessage();
  const title = `**${escapeMarkdown(truncate(songName(song).title, 100))}**`;
  if (value === 0) {
    return `Took back your ${wanted === 1 ? 'like' : 'dislike'} for ${title}.`;
  }

  return value === 1
    ? `👍 You like ${title}. Autoplay will play more like it.`
    : `👎 Got it. Autoplay won't pick ${title} while you're listening.`;
};

/** /like and the thumbs on the player card. */
@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('like')
    .setDescription('like the current song, so autoplay learns what you enjoy (again to take it back)');

  public readonly handledComponentPrefix = PREFIX;

  constructor(@inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await rateCurrent(interaction, this.playerManager.get(interaction.guild!.id), 1);
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, value, hash] = interaction.customId.split(':');
    await interaction.deferReply({ephemeral: true});
    const player = this.playerManager.get(interaction.guild!.id);
    // The next song may have started just before the button was pressed.
    const played = player.listeningSession?.snapshot()?.entries ?? [];
    const song = [currentSong(player), ...[...played].reverse()].find(item => item && songHash(item) === hash);
    if (!song) {
      throw new Error('that song isn\'t playing anymore');
    }

    await interaction.editReply(await toggleRating(player, interaction.user.id, song, value === 'up' ? 1 : -1));
  }
}

export const rateCurrent = async (interaction: ChatInputCommandInteraction, player: Player, value: 1 | -1) => {
  const song = currentSong(player);
  if (!song) {
    throw new Error(player.getCurrent() ? 'live radio can\'t be rated' : 'nothing is playing');
  }

  await interaction.deferReply({ephemeral: true});
  await interaction.editReply(await toggleRating(player, interaction.user.id, song, value));
};
