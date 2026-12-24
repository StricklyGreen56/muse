import {ButtonInteraction, ButtonStyle, ChatInputCommandInteraction, ComponentType, EmbedBuilder, escapeMarkdown, MessageComponentInteraction, ModalSubmitInteraction, TextInputStyle} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable, optional} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import {aiMixReady} from '../services/ai-mix-ready.js';
import {createMix, type Mix} from '../services/ai-mix.js';
import SpotifyCatalog from '../services/spotify-catalog.js';
import ThirdParty from '../services/third-party.js';
import {isUserInVoice} from '../utils/channels.js';
import PanelStore, {PANEL_EXPIRED} from '../utils/panel-state.js';
import {createPlaylist, getPlaylist, NAME_MAX} from '../utils/playlists.js';
import {truncate} from '../utils/string.js';
import {button, buttonRow} from '../utils/ui.js';

const PREFIX = 'mix';
const PROGRESS_GAP_MS = 2500;

/** /mix and the ✨ AI Mix button: describe a mood and get a playlist, or leave it empty for one based on the server's history. */
@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('mix')
    .setDescription('AI Mix: describe what you want to hear and get a playlist')
    .addStringOption(option => option
      .setName('prompt')
      .setDescription('a mood, genre, artists… (leave empty for a mix based on what this server plays)')
      .setMaxLength(300));

  public readonly handledComponentPrefix = PREFIX;

  private readonly mixes = new PanelStore<{mix: Mix; prompt: string}>();
  private readonly busy = new Set<string>();
  private readonly catalog?: SpotifyCatalog;

  constructor(
    @inject(TYPES.Services.AddQueryToQueue) private readonly addQueryToQueue: AddQueryToQueue,
    @inject(TYPES.ThirdParty) @optional() thirdParty?: ThirdParty,
  ) {
    this.catalog = thirdParty ? new SpotifyCatalog(thirdParty.spotify) : undefined;
  }

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.make(interaction, interaction.options.getString('prompt') ?? '');
  }

  public async handleModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
    await this.make(interaction, interaction.fields.getTextInputValue('prompt'));
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, id, action] = interaction.customId.split(':');
    if (id === 'open') {
      this.requireSetup();
      await interaction.showModal({
        custom_id: `${PREFIX}:new`,
        title: 'AI Mix',
        components: [{
          type: ComponentType.ActionRow,
          components: [{
            type: ComponentType.TextInput, custom_id: 'prompt', label: 'What do you want to hear?', style: TextInputStyle.Paragraph,
            placeholder: 'e.g. late night drive, 2000s rap, hype for ranked. Leave empty for a mix based on us.', max_length: 300, required: false,
          }],
        }],
      });
      return;
    }

    const saved = this.mixes.get(id);
    if (!saved) {
      await interaction.reply({content: `🚫 ope: ${PANEL_EXPIRED}`, ephemeral: true});
      return;
    }

    if (action === 'again') {
      await this.make(interaction as ButtonInteraction, saved.prompt);
    } else if (action === 'save') {
      await interaction.deferReply({ephemeral: true});
      const playlist = await this.save(interaction.guild!.id, interaction.user.id, saved.mix);
      await interaction.editReply(`💾 Saved **${escapeMarkdown(playlist.name)}** with ${playlist.songs.length} songs. Find it under 🎵 Playlists.`);
    } else if (action === 'play') {
      if (!isUserInVoice(interaction.guild!, interaction.user)) {
        throw new Error('gotta be in a voice channel');
      }

      await this.addQueryToQueue.addToQueue({
        interaction, query: '', queries: saved.mix.songs.map(song => song.query),
        addToFrontOfQueue: false, shuffleAdditions: false, shouldSplitChapters: false, skipCurrentTrack: false,
      });
    }
  }

  private requireSetup() {
    if (!aiMixReady()) {
      throw new Error('AI Mix isn\'t set up on this bot yet');
    }
  }

  private async save(guildId: string, userId: string, mix: Mix) {
    let {name} = mix;
    // eslint-disable-next-line no-await-in-loop
    for (let n = 2; await getPlaylist(guildId, name); n++) {
      name = `${mix.name.slice(0, NAME_MAX - 5)} (${n})`;
    }

    return createPlaylist(guildId, name, userId, mix.songs);
  }

  private async make(interaction: ChatInputCommandInteraction | ModalSubmitInteraction | ButtonInteraction, prompt: string) {
    this.requireSetup();
    if (this.busy.has(interaction.user.id)) {
      throw new Error('your last mix is still being made, give it a minute');
    }

    this.busy.add(interaction.user.id);
    try {
      await interaction.deferReply({ephemeral: true});
      let updatedAt = 0;
      let updates: Promise<unknown> = Promise.resolve();
      const mix = await createMix({
        guildId: interaction.guild!.id, prompt, catalog: this.catalog, onProgress: message => {
          if (Date.now() - updatedAt >= PROGRESS_GAP_MS) {
            updatedAt = Date.now();
            updates = updates.then(async () => interaction.editReply(`✨ ${message}`)).catch(() => undefined);
          }
        },
      });
      await updates; // So a late progress note can't replace the result
      const id = this.mixes.create({mix, prompt});
      await interaction.editReply({
        content: '',
        embeds: [new EmbedBuilder()
          .setColor(0x1DB954)
          .setTitle(truncate(`✨ ${mix.name}`, 250))
          .setDescription(truncate(mix.songs.map((song, index) => `${index + 1}. **${escapeMarkdown(truncate(song.title, 60))}** · ${escapeMarkdown(truncate(song.artist, 40))}`).join('\n'), 4000))
          .setFooter({text: prompt.trim() ? truncate(`“${prompt.trim()}”`, 200) : 'Based on what this server plays'})],
        components: [buttonRow(
          button(`${PREFIX}:${id}:play`, {label: 'Add to queue', emoji: '▶️', style: ButtonStyle.Success}),
          button(`${PREFIX}:${id}:save`, {label: 'Save as playlist', emoji: '💾', style: ButtonStyle.Primary}),
          button(`${PREFIX}:${id}:again`, {label: 'Try again', emoji: '🎲'}),
        )],
      });
    } finally {
      this.busy.delete(interaction.user.id);
    }
  }
}
