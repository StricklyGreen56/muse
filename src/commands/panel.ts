import {
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  Message,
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
import {moreRows} from '../utils/more-menu.js';
import {button, buttonRow} from '../utils/ui.js';
import Config from '../services/config.js';
import StickyPanels from '../services/sticky-panels.js';
import {quizChannels} from '../services/quiz.js';
import path from 'node:path';

const PREFIX = 'pnl';
const PLAY_MODAL_ID = `${PREFIX}:playmodal`;
const QUERY_INPUT_ID = 'query';
const PANEL_TITLE = 'Music';
const PANEL_TITLES = new Set([PANEL_TITLE, '🎶 Music controls']); // Including panels posted by older versions

/** The pinned control panel: every button is stateless, so it keeps working after restarts. */
export const buildControlPanel = () => ({
  embeds: [new EmbedBuilder()
    .setColor(0x1DB954)
    .setTitle(PANEL_TITLE)
    .setDescription('Join a voice channel and add a song to get started.')],
  components: [buttonRow(
    button(`${PREFIX}:play`, {label: 'Add song', style: ButtonStyle.Success}),
    button('pl:open:list', {label: 'Playlists'}),
    button('radio:open', {label: 'Radio'}),
    button('hist:open:songs', {label: 'History'}),
    button(`${PREFIX}:more`, {label: 'More'}),
  )],
});

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('panel')
    .setDescription('post a music control panel with buttons in this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild.toString())
    .addBooleanOption(option => option
      .setName('sticky')
      .setDescription('keep the panel as the newest message in this channel [default: yes]')
      .setRequired(false));

  public readonly handledComponentPrefix = PREFIX;

  private readonly sticky?: StickyPanels;

  constructor(
    @inject(TYPES.Services.AddQueryToQueue) private readonly addQueryToQueue: AddQueryToQueue,
    @inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager,
    @inject(TYPES.Client) client?: Client,
    @inject(TYPES.Config) config?: Config,
  ) {
    if (client && config?.DATA_DIR) {
      this.sticky = new StickyPanels(
        client,
        path.join(config.DATA_DIR, 'sticky-panels.json'),
        () => ({...buildControlPanel(), allowedMentions: {parse: []}}),
        (message: Message) => message.author.id === client.user?.id && PANEL_TITLES.has(message.embeds[0]?.title ?? ''),
        channelId => quizChannels.has(channelId) || this.hasPlayerCard(client, channelId),
      );
    }
  }

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const {channel} = interaction;
    if (!channel || !('send' in channel)) {
      throw new Error('run this in a text channel');
    }

    const sticky = interaction.options.getBoolean('sticky') ?? true;
    await interaction.deferReply({ephemeral: true});
    const message = await channel.send({...buildControlPanel(), allowedMentions: {parse: []}});

    if (sticky && this.sticky) {
      await this.sticky.register(channel.id, message.id);
      await interaction.editReply('👍 Sticky control panel posted. It stays at the bottom, and steps aside for the player while music is on. Run `/panel sticky:False` to stop that.');
    } else {
      await this.sticky?.unregister(channel.id);
      await interaction.editReply('👍 Control panel posted. Pin it (right-click → Pin Message) so everyone can find it.');
    }
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, action] = interaction.customId.split(':');

    if (action === 'play') {
      await interaction.showModal({
        custom_id: PLAY_MODAL_ID,
        title: 'Add a song',
        components: [{
          type: ComponentType.ActionRow,
          components: [{
            type: ComponentType.TextInput,
            custom_id: QUERY_INPUT_ID,
            label: 'Song name or link',
            style: TextInputStyle.Short,
            placeholder: 'e.g. never gonna give you up, or a Spotify/YouTube/Bandcamp link',
            min_length: 1,
            max_length: 400,
            required: true,
          }],
        }],
      });
      return;
    }

    if (action === 'more') {
      await interaction.reply({
        content: 'To play a file, press and hold (or right-click) a message that has one, then **Apps** → **Play this**.',
        components: moreRows(), ephemeral: true,
      });
      return;
    }

    if (action === 'queue') {
      const player = this.playerManager.get(interaction.guild!.id);
      if (!player.getCurrent()) {
        await interaction.reply({content: '🤷 nothing is playing right now. Hit **Add song** to start.', ephemeral: true});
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

  /** While music plays, the player card in that channel has the controls, so a second set would only be clutter. */
  private hasPlayerCard(client: Client, channelId: string): boolean {
    const channel = client.channels.cache.get(channelId);
    return Boolean(channel && 'guildId' in channel && channel.guildId) && this.playerManager.all((channel as {guildId: string}).guildId).some(player => {
      const session = player.listeningSession?.snapshot();
      return Boolean(player.getCurrent() && session?.messageId) && session!.channelId === channelId && !session!.endedAt;
    });
  }
}
