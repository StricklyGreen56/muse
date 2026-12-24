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
import {aiMixReady} from '../services/ai-mix-ready.js';
import {TYPES} from '../types.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import PlayerManager from '../managers/player.js';
import {isUserInVoice} from '../utils/channels.js';
import {buildQueueEmbed} from '../utils/build-embed.js';
import {button, buttonRow, UiRow} from '../utils/ui.js';
import Config from '../services/config.js';
import StickyPanels from '../services/sticky-panels.js';
import path from 'node:path';

const PREFIX = 'pnl';
const PLAY_MODAL_ID = `${PREFIX}:playmodal`;
const QUERY_INPUT_ID = 'query';
const PANEL_TITLE = '🎶 Music controls';

/** The pinned control panel: every button is stateless, so it keeps working after restarts. */
export const buildControlPanel = () => {
  const embed = new EmbedBuilder()
    .setColor(0x1DB954)
    .setTitle(PANEL_TITLE)
    .setDescription([
      '**➕ Play a song** — type a song name or paste a link (YouTube, Spotify, SoundCloud, Bandcamp, Mixcloud, Vimeo, or straight to a file)',
      '**📎 Play a file** — right-click (or hold) any message with a song file or link → **Apps** → **Play this**',
      '**📋 Queue** — what\'s playing and what\'s up next',
      '**🗑️ Remove songs** — take songs out of the queue',
      '**📜 History** — everything we\'ve played; pick songs to queue them again',
      '**🎧 Sessions** — replay a whole past listening session',
      '**📊 Stats** — top songs, artists and listeners',
      '**🎁 Wrapped** — the server\'s year in music',
      '**🗳️ Vote skip** — half the room agrees, the song gets skipped',
      '**🔁 Wrong version?** — swap a lyric video or live cut for the right one',
      '**🎵 Playlists** — play the server\'s playlists or make your own',
      '**📻 Radio** — live stations from around the world',
      '**🎤 Lyrics** — follow along, privately',
      ...(aiMixReady() ? ['**✨ AI Mix** — describe a mood, get a playlist'] : []),
      '**🎛️ Sound** — bass boost, nightcore, slowed, 8D, speed, EQ, autoplay and 24/7',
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
      button('wrap:open:server', {label: 'Wrapped', emoji: '🎁'}),
    ),
    buttonRow(
      button('vote:skip', {label: 'Vote skip', emoji: '🗳️'}),
      button('swap:open', {label: 'Wrong version?', emoji: '🔁'}),
      button('pl:open:list', {label: 'Playlists', emoji: '🎵', style: ButtonStyle.Primary}),
    ),
    buttonRow(
      button('radio:open', {label: 'Radio', emoji: '📻', style: ButtonStyle.Primary}),
      button('fx:open', {label: 'Sound', emoji: '🎛️'}),
      button('lyr:open', {label: 'Lyrics', emoji: '🎤'}),
      ...(aiMixReady() ? [button('mix:open', {label: 'AI Mix', emoji: '✨', style: ButtonStyle.Success})] : []),
    ),
  ];

  return {embeds: [embed], components};
};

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
        (message: Message) => message.author.id === client.user?.id && message.embeds[0]?.title === PANEL_TITLE,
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
      await interaction.editReply('👍 Sticky control panel posted. It moves itself back to the bottom whenever chat pushes it up. Run `/panel sticky:False` to stop that.');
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
        title: 'Play a song',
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
