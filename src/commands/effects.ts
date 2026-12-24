import {ButtonStyle, ChatInputCommandInteraction, EmbedBuilder, MessageComponentInteraction} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import type Player from '../services/player.js';
import {describeEffects, EFFECT_PRESETS, NO_EFFECTS, SPEEDS} from '../utils/audio-effects.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import {getMemberVoiceChannel} from '../utils/channels.js';
import {setAutoplay, setStayInVoice} from '../utils/voice-settings.js';
import {button, buttonRow, select, selectRow} from '../utils/ui.js';

const PREFIX = 'fx';

const EQ_PRESETS: Record<string, {label: string; description: string; bass: number; mid: number; treble: number}> = {
  flat: {label: 'Flat EQ', description: 'No EQ', bass: 0, mid: 0, treble: 0},
  warm: {label: 'More bass', description: 'Bass up a little', bass: 5, mid: 0, treble: 0},
  bright: {label: 'More treble', description: 'Clearer highs', bass: 0, mid: 0, treble: 5},
  vocal: {label: 'Vocals', description: 'Voices forward, bass back', bass: -3, mid: 4, treble: 2},
  party: {label: 'Party', description: 'Bass and treble up', bass: 5, mid: -2, treble: 4},
  night: {label: 'Late night', description: 'Less bass and treble', bass: -6, mid: 0, treble: -3},
};

export const buildSoundPanel = async (player: Player) => {
  const {effects} = player;
  const settings = await getGuildSettings(player.guildId);
  const eq = Object.entries(EQ_PRESETS).find(([, preset]) => preset.bass === effects.bass && preset.mid === effects.mid && preset.treble === effects.treble)?.[0];
  const embed = new EmbedBuilder()
    .setColor(0x1DB954)
    .setTitle('🎛️ Sound and modes')
    .setDescription([
      `**Sound:** ${describeEffects(effects) || 'normal'}`,
      `**♾️ Autoplay:** ${settings.autoplay ? 'on. Similar songs keep playing when the queue ends' : 'off'}`,
      `**🌙 24/7:** ${settings.stayInVoice ? 'on. I stay in the voice channel' : 'off'}`,
      '',
      '*Changes apply for everyone and restart the song where it was. Sound goes back to normal when the bot leaves.*',
    ].join('\n'));

  return {
    embeds: [embed],
    components: [
      selectRow(select(`${PREFIX}:preset`, 'Effect', Object.entries(EFFECT_PRESETS).map(([value, preset]) => ({
        value, label: preset.label, description: preset.description, emoji: {name: preset.emoji}, default: value === effects.preset,
      })))),
      selectRow(select(`${PREFIX}:speed`, `Speed (${effects.speed}x)`, SPEEDS.map(speed => ({
        value: String(speed), label: speed === 1 ? 'Normal speed' : `${speed}x speed`, default: speed === effects.speed,
      })))),
      selectRow(select(`${PREFIX}:eq`, 'EQ (custom)', Object.entries(EQ_PRESETS).map(([value, preset]) => ({
        value, label: preset.label, description: preset.description, default: value === eq,
      })))),
      buttonRow(
        button(`${PREFIX}:autoplay`, {label: `Autoplay: ${settings.autoplay ? 'on' : 'off'}`, emoji: '♾️', style: settings.autoplay ? ButtonStyle.Success : ButtonStyle.Secondary}),
        button(`${PREFIX}:stay`, {label: `24/7: ${settings.stayInVoice ? 'on' : 'off'}`, emoji: '🌙', style: settings.stayInVoice ? ButtonStyle.Success : ButtonStyle.Secondary}),
        button(`${PREFIX}:reset`, {label: 'Reset sound', disabled: !describeEffects(effects)}),
      ),
    ],
  };
};

/** /effects and the 🎛️ Sound button: effects, EQ, speed, autoplay and 24/7 in one private panel. */
@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('effects')
    .setDescription('bass boost, nightcore, slowed, 8D, speed and EQ')
    .addStringOption(option => option
      .setName('preset')
      .setDescription('apply an effect right away')
      .addChoices(...Object.entries(EFFECT_PRESETS).map(([value, {label}]) => ({name: label, value}))));

  public readonly handledComponentPrefix = PREFIX;

  constructor(@inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const player = this.playerManager.get(interaction.guild!.id);
    const preset = interaction.options.getString('preset');
    await interaction.deferReply({ephemeral: true});
    if (preset) {
      this.requireListener(interaction, player);
      await player.setEffects({preset});
    }

    await interaction.editReply(await buildSoundPanel(player));
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, action] = interaction.customId.split(':');
    const player = this.playerManager.get(interaction.guild!.id);
    if (action === 'open') {
      await interaction.deferReply({ephemeral: true});
      await interaction.editReply(await buildSoundPanel(player));
      return;
    }

    this.requireListener(interaction, player);
    await interaction.deferUpdate();
    const value = interaction.isStringSelectMenu() ? interaction.values[0] : '';
    switch (action) {
      case 'preset':
        await player.setEffects({preset: value});
        break;
      case 'speed':
        await player.setEffects({speed: value});
        break;
      case 'eq':
        await player.setEffects({...EQ_PRESETS[value]});
        break;
      case 'reset':
        await player.setEffects({...NO_EFFECTS});
        break;
      case 'autoplay':
        await setAutoplay(player, !(await getGuildSettings(player.guildId)).autoplay);
        break;
      case 'stay':
        await setStayInVoice(player, !(await getGuildSettings(player.guildId)).stayInVoice, this.voiceChannel(interaction));
        break;
      default:
        return;
    }

    await interaction.editReply(await buildSoundPanel(player));
  }

  private voiceChannel(interaction: ChatInputCommandInteraction | MessageComponentInteraction) {
    const member = interaction.guild!.members.cache.get(interaction.user.id);
    return getMemberVoiceChannel(member)?.[0];
  }

  private requireListener(interaction: ChatInputCommandInteraction | MessageComponentInteraction, player: Player) {
    const channel = this.voiceChannel(interaction);
    const botChannelId = player.voiceConnection?.joinConfig.channelId;
    if (!channel || (botChannelId && channel.id !== botChannelId)) {
      throw new Error(botChannelId ? 'join my voice channel to change this' : 'join a voice channel first');
    }
  }
}
