import {ChatInputCommandInteraction, GuildMember} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import {getMemberVoiceChannel} from '../utils/channels.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import {setStayInVoice} from '../utils/voice-settings.js';

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('247')
    .setDescription('24/7 mode: stay in the voice channel all the time (on/off)');

  public requiresVC = true;

  constructor(@inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const player = this.playerManager.get(interaction.guild!.id);
    await interaction.deferReply();
    const {stayInVoice} = await getGuildSettings(player.guildId);
    const channel = getMemberVoiceChannel(interaction.member as GuildMember)?.[0];
    await interaction.editReply(`🌙 ${await setStayInVoice(player, !stayInVoice, channel)}`);
  }
}
