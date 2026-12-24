import {AutocompleteInteraction, ButtonStyle, ChatInputCommandInteraction, ComponentType, EmbedBuilder, MessageComponentInteraction, ModalSubmitInteraction, TextInputStyle} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import {findStations, isRadioQuery, RADIO_GENRES, type Station} from '../services/radio-browser.js';
import {isUserInVoice} from '../utils/channels.js';
import {truncate} from '../utils/string.js';
import {button, buttonRow, select, selectRow} from '../utils/ui.js';

const PREFIX = 'radio';

const describeStation = (station: Station) => [station.country, station.tags.slice(0, 2).join(', '), station.bitrate ? `${station.bitrate} kbps` : ''].filter(Boolean).join(' · ') || 'Internet radio';

/** /radio and the 📻 Radio button: pick a genre or search, then pick a station. */
@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('radio')
    .setDescription('play an internet radio station')
    .addStringOption(option => option
      .setName('station')
      .setDescription('station name or genre (leave empty to browse)')
      .setAutocomplete(true));

  public readonly handledComponentPrefix = PREFIX;

  constructor(@inject(TYPES.Services.AddQueryToQueue) private readonly addQueryToQueue: AddQueryToQueue) {}

  public async handleAutocompleteInteraction(interaction: AutocompleteInteraction): Promise<void> {
    const stations = await findStations({name: interaction.options.getString('station') ?? '', limit: 25});
    await interaction.respond(stations.slice(0, 25).map(station => ({name: truncate(`${station.name} (${describeStation(station)})`, 100), value: station.query})));
  }

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const station = interaction.options.getString('station')?.trim();
    if (!station) {
      await interaction.deferReply({ephemeral: true});
      await interaction.editReply(await this.browser({}));
      return;
    }

    this.requireVoice(interaction);
    if (isRadioQuery(station)) {
      await this.play(interaction, station);
      return;
    }

    const byName = await findStations({name: station, limit: 1});
    const [found] = byName.length > 0 ? byName : await findStations({genre: station, limit: 1});
    if (!found) {
      throw new Error('no radio station by that name');
    }

    await this.play(interaction, found.query);
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, action] = interaction.customId.split(':');
    const value = interaction.isStringSelectMenu() ? interaction.values[0] : '';
    if (action === 'open') {
      await interaction.deferReply({ephemeral: true});
      await interaction.editReply(await this.browser({}));
    } else if (action === 'genre') {
      await interaction.deferUpdate();
      await interaction.editReply(await this.browser({genre: value}));
    } else if (action === 'search') {
      await interaction.showModal({
        custom_id: `${PREFIX}:find`,
        title: 'Find a radio station',
        components: [{
          type: ComponentType.ActionRow,
          components: [{type: ComponentType.TextInput, custom_id: 'name', label: 'Station name', style: TextInputStyle.Short, placeholder: 'e.g. KEXP, BBC Radio 1', min_length: 2, max_length: 100, required: true}],
        }],
      });
    } else if (action === 'play' && isRadioQuery(value)) {
      this.requireVoice(interaction);
      await this.play(interaction, value);
    }
  }

  public async handleModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
    await interaction.deferReply({ephemeral: true});
    await interaction.editReply(await this.browser({name: interaction.fields.getTextInputValue('name').trim()}));
  }

  private requireVoice(interaction: ChatInputCommandInteraction | MessageComponentInteraction) {
    if (!isUserInVoice(interaction.guild!, interaction.user)) {
      throw new Error('gotta be in a voice channel');
    }
  }

  private async play(interaction: ChatInputCommandInteraction | MessageComponentInteraction, query: string) {
    await this.addQueryToQueue.addToQueue({
      interaction, query, addToFrontOfQueue: true, shuffleAdditions: false, shouldSplitChapters: false, skipCurrentTrack: false,
    });
  }

  private async browser({name, genre}: {name?: string; genre?: string}) {
    const stations = await findStations({name, genre, limit: 25});
    const heading = name ? `Stations matching “${name}”` : genre ? `${genre} stations` : 'Popular stations';
    return {
      embeds: [new EmbedBuilder().setColor(0x1DB954).setTitle('📻 Radio')
        .setDescription(`**${heading}**\n${stations.length > 0 ? 'Pick a station. It plays next, and keeps going until someone skips it.' : 'Nothing found. Try another name or genre.'}`)
        .setFooter({text: 'Stations from radio-browser.info'})],
      components: [
        ...(stations.length > 0 ? [selectRow(select(`${PREFIX}:play`, 'Pick a station…', stations.map(station => ({label: station.name, description: describeStation(station), value: station.query}))))] : []),
        selectRow(select(`${PREFIX}:genre`, 'Browse a genre…', RADIO_GENRES.map(label => ({label, value: label, default: label === genre})))),
        buttonRow(button(`${PREFIX}:search`, {label: 'Search by name', emoji: '🔎', style: ButtonStyle.Primary})),
      ],
    };
  }
}
