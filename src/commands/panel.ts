import {
  ButtonStyle,
  ChatInputCommandInteraction,
  ComponentType,
  EmbedBuilder,
  MessageComponentInteraction,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  TextInputStyle,
} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import PlayerManager from '../managers/player.js';
import {isUserInVoice} from '../utils/channels.js';
import {buildQueueEmbed} from '../utils/build-embed.js';
import {button, buttonRow, UiRow} from '../utils/ui.js';

const PREFIX = 'pnl';
const PLAY_MODAL_ID = `${PREFIX}:playmodal`;
const QUERY_INPUT_ID = 'query';

/** The pinned control panel: every button is stateless, so it keeps working after restarts. */
export const buildControlPanel = () => {
  const embed = new EmbedBuilder()
    .setColor(0x1DB954)
    .setTitle('🎶 Music controls')
    .setDescription([
      '**➕ Play a song** — type a song name or paste a YouTube / Spotify / SoundCloud link',
      '**📋 Queue** — what\'s playing and what\'s up next',
      '**🗑️ Remove songs** — take songs out of the queue',
      '**📜 History** — everything we\'ve played; pick songs to queue them again',
      '**🎧 Sessions** — replay a whole past listening session',
      '**📊 Stats** — top songs, artists and listeners',
      '',
      '*Everything opens privately, just for you. Join a voice channel before adding songs.*',
    ].join('\n'));

  const components: UiRow[] = [
    buttonRow(
      button(`${PREFIX}:play`, {label: 'Play a song', emoji: '➕', style: ButtonStyle.Success}),
      button(`${PREFIX}:queue`, {label: 'Queue', emoji: '📋'}),
      button('rm:open:panel', {label: 'Remove songs', emoji: '🗑️'}),
    ),
    buttonRow(
      button('hist:open:songs', {label: 'History', emoji: '📜', style: ButtonStyle.Primary}),
      button('hist:open:sessions', {label: 'Sessions', emoji: '🎧'}),
      button('hist:open:stats', {label: 'Stats', emoji: '📊'}),
    ),
  ];

  return {embeds: [embed], components};
};

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('panel')
    .setDescription('post a music control panel with buttons in this channel (pin it!)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild.toString());

  public readonly handledComponentPrefix = PREFIX;

  constructor(
    @inject(TYPES.Services.AddQueryToQueue) private readonly addQueryToQueue: AddQueryToQueue,
    @inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager,
  ) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.reply({...buildControlPanel(), allowedMentions: {parse: []}});
    await interaction.followUp({content: '👍 Control panel posted. Pin it (right-click → Pin Message) so everyone can find it.', ephemeral: true});
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, action] = interaction.customId.split(':');

    if (action === 'play') {
      await interaction.showModal({
        custom_id: PLAY_MODAL_ID,
        title: 'Play a song',
        components: [{
          type: ComponentType.ActionRow,
          components: [{
            type: ComponentType.TextInput,
            custom_id: QUERY_INPUT_ID,
            label: 'Song name or link',
            style: TextInputStyle.Short,
            placeholder: 'e.g. never gonna give you up, or a Spotify/YouTube link',
            min_length: 1,
            max_length: 400,
            required: true,
          }],
        }],
      });
      return;
    }

    if (action === 'queue') {
      const player = this.playerManager.get(interaction.guild!.id);
      if (!player.getCurrent()) {
        await interaction.reply({content: '🤷 nothing is playing right now. Hit **➕ Play a song** to start.', ephemeral: true});
        return;
      }

      await interaction.reply({embeds: [buildQueueEmbed(player, 1, 15)], ephemeral: true});
    }
  }

  public async handleModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
    if (interaction.customId !== PLAY_MODAL_ID) {
      return;
    }

    const query = interaction.fields.getTextInputValue(QUERY_INPUT_ID).trim();
    if (!query) {
      await interaction.reply({content: '🚫 ope: type a song name or paste a link', ephemeral: true});
      return;
    }

    if (!interaction.member || !isUserInVoice(interaction.guild!, interaction.user)) {
      await interaction.reply({content: '🚫 ope: gotta be in a voice channel', ephemeral: true});
      return;
    }

    await this.addQueryToQueue.addToQueue({
      interaction,
      query,
      addToFrontOfQueue: false,
      shuffleAdditions: false,
      shouldSplitChapters: false,
      skipCurrentTrack: false,
    });
  }
}
