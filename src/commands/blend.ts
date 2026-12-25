import {ButtonStyle, ChatInputCommandInteraction, EmbedBuilder, escapeMarkdown, type Guild, MessageComponentInteraction} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import {type Blend, blendFor, blendPeople, MAX_BLEND_PEOPLE} from '../utils/blend.js';
import {isUserInVoice} from '../utils/channels.js';
import {songToQuery} from '../utils/history.js';
import {memberName, warmNames} from '../utils/member-names.js';
import PanelStore, {PANEL_EXPIRED} from '../utils/panel-state.js';
import {createPlaylistWithFreeName} from '../utils/playlists.js';
import {songName} from '../utils/spotify-links.js';
import {truncate} from '../utils/string.js';
import {button, buttonRow, select, selectRow} from '../utils/ui.js';

const PREFIX = 'blend';
const FRIENDS = ['friend', 'friend2', 'friend3', 'friend4'];

/** /blend and the Blend button: one playlist from what two or more people play. */
@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('blend')
    .setDescription('mix your taste with friends: a match score and a playlist for all of you')
    .addUserOption(option => option.setName(FRIENDS[0]).setDescription('who to blend with').setRequired(true))
    .addUserOption(option => option.setName(FRIENDS[1]).setDescription('one more'))
    .addUserOption(option => option.setName(FRIENDS[2]).setDescription('one more'))
    .addUserOption(option => option.setName(FRIENDS[3]).setDescription('one more'));

  public readonly handledComponentPrefix = PREFIX;

  private readonly blends = new PanelStore<{blend: Blend; name: string}>();

  constructor(@inject(TYPES.Services.AddQueryToQueue) private readonly addQueryToQueue: AddQueryToQueue) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const friends = FRIENDS.flatMap(name => interaction.options.getUser(name)?.id ?? []);
    await interaction.deferReply({ephemeral: true});
    await interaction.editReply(await this.result(interaction.guild!, [interaction.user.id, ...friends]));
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, id, action] = interaction.customId.split(':');
    const guild = interaction.guild!;
    if (id === 'open') {
      await interaction.deferReply({ephemeral: true});
      await interaction.editReply(await this.picker(guild, interaction.user.id));
      return;
    }

    if (id === 'pick' && interaction.isStringSelectMenu()) {
      await interaction.deferUpdate();
      await interaction.editReply(await this.result(guild, interaction.values));
      return;
    }

    const saved = this.blends.get(id);
    if (!saved) {
      await interaction.reply({content: `🚫 ope: ${PANEL_EXPIRED}`, ephemeral: true});
      return;
    }

    if (action === 'save') {
      await interaction.deferReply({ephemeral: true});
      const playlist = await createPlaylistWithFreeName(guild.id, saved.name, interaction.user.id, saved.blend.songs.map(song => ({...song, query: songToQuery(song)})));
      await interaction.editReply(`💾 Saved **${escapeMarkdown(playlist.name)}** with ${playlist.songs.length} songs. Find it under Playlists.`);
    } else if (action === 'play') {
      if (!isUserInVoice(guild, interaction.user)) {
        throw new Error('gotta be in a voice channel');
      }

      await this.addQueryToQueue.addToQueue({
        interaction, query: '', queries: saved.blend.songs.map(songToQuery),
        addToFrontOfQueue: false, shuffleAdditions: false, shouldSplitChapters: false, skipCurrentTrack: false,
      });
    }
  }

  private async picker(guild: Guild, userId: string) {
    const people = (await blendPeople(guild.id)).slice(0, 25);
    if (people.length < 2) {
      throw new Error('a blend needs at least two people who have added songs here');
    }

    await warmNames(guild, people.map(person => person.userId));
    const menu = select(`${PREFIX}:pick`, 'Pick two or more people', people.map(person => ({
      value: person.userId, label: memberName(guild, person.userId), description: `${person.plays} song${person.plays === 1 ? '' : 's'} added`, default: person.userId === userId,
    })), {multi: true});
    return {
      content: 'Who do you want to blend?',
      components: [selectRow({...menu, min_values: 2, max_values: Math.min(MAX_BLEND_PEOPLE, menu.options.length)})],
    };
  }

  private async result(guild: Guild, userIds: string[]) {
    await warmNames(guild, userIds);
    const name = (userId: string) => memberName(guild, userId);
    const people = [...new Set(userIds)];
    const blend = await blendFor(guild.id, people, name);
    const from = (ids: string[]) => (ids.length === 1 ? `from ${name(ids[0])}` : ids.length === people.length ? (people.length === 2 ? 'both of you' : 'all of you') : ids.map(name).join(' and '));
    const id = this.blends.create({blend, name: people.map(name).join(' + ')});
    return {
      content: '',
      embeds: [new EmbedBuilder()
        .setColor(0x1DB954)
        .setTitle(truncate(`${people.map(name).join(' + ')}: ${blend.match}% match`, 250))
        .setDescription(truncate([
          blend.topArtist ? `You agree most on **${escapeMarkdown(truncate(songName({title: '', url: '', artist: blend.topArtist}).artist ?? blend.topArtist, 60))}**.\n` : 'No artists in common yet, so this one is all introductions.\n',
          ...blend.songs.map((song, index) => {
            const {title, artist} = songName(song);
            return `${index + 1}. **${escapeMarkdown(truncate(title, 50))}**${artist ? ` · ${escapeMarkdown(truncate(artist, 30))}` : ''} · *${escapeMarkdown(truncate(from(song.people), 40))}*`;
          }),
        ].join('\n'), 4000))],
      components: [buttonRow(
        button(`${PREFIX}:${id}:play`, {label: 'Add to queue', style: ButtonStyle.Success}),
        button(`${PREFIX}:${id}:save`, {label: 'Save as playlist', style: ButtonStyle.Primary}),
        button(`${PREFIX}:open`, {label: 'Pick others'}),
      )],
    };
  }
}
