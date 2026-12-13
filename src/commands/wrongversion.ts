import {ChatInputCommandInteraction, escapeMarkdown, MessageComponentInteraction} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import {AlternativeVersion, cleanSongQuery, findAlternativeVersions} from '../services/youtube-api.js';
import {isUserInVoice} from '../utils/channels.js';
import PanelStore, {PANEL_EXPIRED} from '../utils/panel-state.js';
import {truncate} from '../utils/string.js';
import {select, selectRow} from '../utils/ui.js';

const PREFIX = 'swap';

interface SwapPanel {
  guildId: string;
  songUrl: string;
  options: AlternativeVersion[];
}

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('wrongversion')
    .setDescription('wrong version playing? pick the right one and it swaps in');

  public requiresVC = true;

  public readonly handledComponentPrefix = PREFIX;

  private readonly panels = new PanelStore<SwapPanel>();

  constructor(
    @inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager,
    @inject(TYPES.Services.AddQueryToQueue) private readonly addQueryToQueue: AddQueryToQueue,
  ) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.open(interaction);
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, panelId] = interaction.customId.split(':');
    if (panelId === 'open') {
      await this.open(interaction);
      return;
    }

    const panel = this.panels.get(panelId);
    if (!panel || !interaction.isStringSelectMenu()) {
      await interaction.reply({content: `🚫 ope: ${PANEL_EXPIRED}`, ephemeral: true});
      return;
    }

    const player = this.playerManager.get(interaction.guild!.id);
    if (player.getCurrent()?.url !== panel.songUrl) {
      await interaction.reply({content: '🤷 that song already finished, so there\'s nothing to swap.', ephemeral: true});
      return;
    }

    if (!isUserInVoice(interaction.guild!, interaction.user)) {
      await interaction.reply({content: '🚫 ope: gotta be in a voice channel', ephemeral: true});
      return;
    }

    const choice = panel.options[Number(interaction.values[0])];
    if (!choice) {
      return;
    }

    // Queue the right version at the front and skip the wrong one.
    await this.addQueryToQueue.addToQueue({
      interaction,
      query: '',
      queries: [`https://www.youtube.com/watch?v=${choice.id}`],
      addToFrontOfQueue: true,
      shuffleAdditions: false,
      shouldSplitChapters: false,
      skipCurrentTrack: true,
    });
  }

  private async open(interaction: ChatInputCommandInteraction | MessageComponentInteraction) {
    const guild = interaction.guild!;
    const current = this.playerManager.get(guild.id).getCurrent();
    if (!current) {
      throw new Error('nothing is playing');
    }

    await interaction.deferReply({ephemeral: true});
    const query = cleanSongQuery(current.title, current.artist);
    const options = await findAlternativeVersions(query, current.url);
    if (options.length === 0) {
      await interaction.editReply(`🤷 couldn't find other versions of **${escapeMarkdown(truncate(current.title, 80))}**. Try \`/play\` with the exact song name instead.`);
      return;
    }

    const panelId = this.panels.create({guildId: guild.id, songUrl: current.url, options});
    await interaction.editReply({
      content: `🔁 Now playing: **${escapeMarkdown(truncate(current.title, 80))}**\nPick the right version and it swaps in right away. Results for “${escapeMarkdown(truncate(query, 60))}”.`,
      components: [selectRow(select(`${PREFIX}:${panelId}`, 'Pick the right version…', options.map((option, index) => ({
        label: option.title,
        description: [option.channel, option.duration].filter(Boolean).join(' · ') || 'YouTube',
        value: String(index),
      }))))],
    });
  }
}
