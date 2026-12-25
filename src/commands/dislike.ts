import {ChatInputCommandInteraction} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {rateCurrent} from './like.js';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('dislike')
    .setDescription('tell autoplay to stay away from the current song (again to take it back)');

  constructor(@inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await rateCurrent(interaction, this.playerManager.get(interaction.guild!.id), -1);
  }
}
