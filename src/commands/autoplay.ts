import {ChatInputCommandInteraction} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import {setAutoplay} from '../utils/voice-settings.js';

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('autoplay')
    .setDescription('keep playing similar songs when the queue ends (on/off)');

  public requiresVC = true;

  constructor(@inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const player = this.playerManager.get(interaction.guild!.id);
    await interaction.deferReply();
    const {autoplay} = await getGuildSettings(player.guildId);
    await interaction.editReply(`♾️ ${await setAutoplay(player, !autoplay)}`);
  }
}
