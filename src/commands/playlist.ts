import {
  AutocompleteInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  ComponentType,
  EmbedBuilder,
  escapeMarkdown,
  Guild,
  GuildMember,
  MessageComponentInteraction,
  ModalSubmitInteraction,
  TextInputStyle,
} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import shuffle from 'array-shuffle';
import Command from './index.js';
import {TYPES} from '../types.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import PlayerManager from '../managers/player.js';
import GetSongs from '../services/get-songs.js';
import {isUserInVoice} from '../utils/channels.js';
import PanelStore, {PANEL_EXPIRED} from '../utils/panel-state.js';
import {truncate} from '../utils/string.js';
import {button, buttonRow, select, selectRow, UiRow} from '../utils/ui.js';
import {memberName, warmNames} from '../utils/member-names.js';
import {
  addSongs,
  canEditPlaylist,
  createPlaylist,
  deletePlaylist,
  getPlaylist,
  importPlaylist,
  listPlaylists,
  MAX_IMPORT,
  NAME_MAX,
  PlaylistSongInput,
  removeSongs,
  renamePlaylist,
  requirePlaylist,
  songFromQueue,
} from '../utils/playlists.js';
import {MediaSource} from '../services/player-types.js';

const PREFIX = 'pl';
const SONGS_PER_PAGE = 15;
const MAX_PLAY = 100;
const COLOR = 0x1DB954;

interface ListPanel {
  kind: 'list';
  guildId: string;
  shownIds: string[];
}

interface DetailPanel {
  kind: 'detail';
  guildId: string;
  playlistId: string;
  page: number;
  shownSongIds: string[];
  confirmDelete: boolean;
}

interface SavePanel {
  kind: 'save';
  guildId: string;
  song: PlaylistSongInput;
  shownIds: string[];
}

type Panel = ListPanel | DetailPanel | SavePanel;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const clean = (text: string, max = 60) => escapeMarkdown(truncate(text.replace(/[\r\n]/g, ' ').trim() || 'Untitled', max)).replace(/[[\]]/g, '');
const time = (seconds: number) => {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('playlist')
    .setDescription('server playlists: save songs, play them back any time')
    .addSubcommand(sub => sub.setName('list').setDescription('browse this server\'s playlists'))
    .addSubcommand(sub => sub.setName('play').setDescription('play a playlist')
      .addStringOption(o => o.setName('name').setDescription('which playlist').setRequired(true).setAutocomplete(true))
      .addBooleanOption(o => o.setName('shuffle').setDescription('shuffle it'))
      .addBooleanOption(o => o.setName('next').setDescription('play it after the current song instead of at the end')))
    .addSubcommand(sub => sub.setName('show').setDescription('see a playlist\'s songs')
      .addStringOption(o => o.setName('name').setDescription('which playlist').setRequired(true).setAutocomplete(true)))
    .addSubcommand(sub => sub.setName('create').setDescription('make a new playlist')
      .addStringOption(o => o.setName('name').setDescription('name it').setRequired(true).setMaxLength(NAME_MAX))
      .addBooleanOption(o => o.setName('from_queue').setDescription('start it with what\'s playing and the whole queue')))
    .addSubcommand(sub => sub.setName('import').setDescription('save a Spotify, YouTube or SoundCloud playlist (or album) as a server playlist')
      .addStringOption(o => o.setName('link').setDescription('the playlist link').setRequired(true))
      .addStringOption(o => o.setName('name').setDescription('name it [default: the original playlist\'s name]').setMaxLength(NAME_MAX)))
    .addSubcommand(sub => sub.setName('add').setDescription('add a song to a playlist (the current song if you don\'t name one)')
      .addStringOption(o => o.setName('name').setDescription('which playlist').setRequired(true).setAutocomplete(true))
      .addStringOption(o => o.setName('song').setDescription('song name or link [default: what\'s playing now]')))
    .addSubcommand(sub => sub.setName('rename').setDescription('rename a playlist (yours, or any if you manage the server)')
      .addStringOption(o => o.setName('name').setDescription('which playlist').setRequired(true).setAutocomplete(true))
      .addStringOption(o => o.setName('new_name').setDescription('new name').setRequired(true).setMaxLength(NAME_MAX)))
    .addSubcommand(sub => sub.setName('delete').setDescription('delete a playlist (yours, or any if you manage the server)')
      .addStringOption(o => o.setName('name').setDescription('which playlist').setRequired(true).setAutocomplete(true)));

  public readonly handledComponentPrefix = PREFIX;

  private readonly panels = new PanelStore<Panel>();

  constructor(
    @inject(TYPES.Services.AddQueryToQueue) private readonly addQueryToQueue: AddQueryToQueue,
    @inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager,
    @inject(TYPES.Services.GetSongs) private readonly getSongs: GetSongs,
  ) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const guild = interaction.guild!;
    const member = interaction.member as GuildMember;
    const sub = interaction.options.getSubcommand();
    const name = interaction.options.getString('name') ?? '';

    switch (sub) {
      case 'list': {
        await interaction.deferReply({ephemeral: true});
        const id = this.panels.create({kind: 'list', guildId: guild.id, shownIds: []});
        await interaction.editReply(await this.render(id, guild, member));
        return;
      }

      case 'show': {
        const playlist = await requirePlaylist(guild.id, name);
        await interaction.deferReply({ephemeral: true});
        const id = this.panels.create({kind: 'detail', guildId: guild.id, playlistId: playlist.id, page: 0, shownSongIds: [], confirmDelete: false});
        await interaction.editReply(await this.render(id, guild, member));
        return;
      }

      case 'play': {
        const playlist = await requirePlaylist(guild.id, name);
        await this.play(interaction, playlist.songs.map(song => song.query), {
          shuffled: interaction.options.getBoolean('shuffle') ?? false,
          next: interaction.options.getBoolean('next') ?? false,
        });
        return;
      }

      case 'create': {
        const fromQueue = interaction.options.getBoolean('from_queue') ?? false;
        const songs = fromQueue ? this.currentAndQueue(guild.id) : [];
        if (fromQueue && songs.length === 0) {
          throw new Error('nothing is playing or queued to save');
        }

        const playlist = await createPlaylist(guild.id, name, member.id, songs);
        await interaction.reply({content: `🎵 Made **${clean(playlist.name)}**${songs.length > 0 ? ` with ${plural(playlist.songs.length, 'song')}` : ''}. Add songs with \`/playlist add\` or the **➕ Save song** button on the player.`, allowedMentions: {parse: []}});
        return;
      }

      case 'import': {
        await interaction.deferReply();
        await interaction.editReply('📥 Importing… matching every song on YouTube can take a minute or two for big playlists.');
        const {playlist, note} = await this.importLink(guild.id, member.id, interaction.options.getString('link', true), name);
        await interaction.editReply({content: this.importedMessage(playlist.name, playlist.songs.length, note), allowedMentions: {parse: []}});
        return;
      }

      case 'add': {
        const playlist = await requirePlaylist(guild.id, name);
        const query = interaction.options.getString('song')?.trim();
        await interaction.deferReply();
        const song = query ? await this.lookup(query) : this.current(guild.id);
        if (!song) {
          throw new Error('nothing is playing, so name a song to add');
        }

        const {added} = await addSongs(playlist.id, [song], member.id);
        await interaction.editReply({content: added ? `➕ Added **${clean(song.title)}** to **${clean(playlist.name)}**.` : `👍 **${clean(song.title)}** is already in **${clean(playlist.name)}**.`, allowedMentions: {parse: []}});
        return;
      }

      case 'rename': {
        const playlist = await requirePlaylist(guild.id, name);
        this.requireEditor(member, playlist);
        const newName = await renamePlaylist(guild.id, playlist.id, interaction.options.getString('new_name', true));
        await interaction.reply({content: `✏️ Renamed **${clean(playlist.name)}** to **${clean(newName)}**.`, allowedMentions: {parse: []}});
        return;
      }

      case 'delete': {
        const playlist = await requirePlaylist(guild.id, name);
        this.requireEditor(member, playlist);
        await deletePlaylist(playlist.id);
        await interaction.reply({content: `🗑️ Deleted **${clean(playlist.name)}** (${plural(playlist.songs.length, 'song')}).`, allowedMentions: {parse: []}});
        return;
      }

      default:
        throw new Error('unknown subcommand');
    }
  }

  public async handleAutocompleteInteraction(interaction: AutocompleteInteraction): Promise<void> {
    const typed = interaction.options.getFocused().toLowerCase().trim();
    const playlists = await listPlaylists(interaction.guild!.id);
    await interaction.respond(playlists
      .filter(playlist => playlist.name.toLowerCase().includes(typed))
      .slice(0, 25)
      .map(playlist => ({name: truncate(`${playlist.name} (${plural(playlist.songCount, 'song')})`, 100), value: playlist.name})));
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const guild = interaction.guild!;
    const member = interaction.member as GuildMember;
    const [, panelId, action, argument] = interaction.customId.split(':');

    // Stateless buttons on the /panel and the player card.
    if (panelId === 'open') {
      await interaction.deferReply({ephemeral: true});
      const id = this.panels.create({kind: 'list', guildId: guild.id, shownIds: []});
      await interaction.editReply(await this.render(id, guild, member));
      return;
    }

    if (panelId === 'save') {
      const song = this.current(guild.id);
      if (!song) {
        await interaction.reply({content: '🤷 nothing is playing to save', ephemeral: true});
        return;
      }

      await interaction.deferReply({ephemeral: true});
      const id = this.panels.create({kind: 'save', guildId: guild.id, song, shownIds: []});
      await interaction.editReply(await this.render(id, guild, member));
      return;
    }

    const panel = this.panels.get(panelId);
    if (!panel) {
      await interaction.reply({content: `🚫 ope: ${PANEL_EXPIRED}`, ephemeral: true});
      return;
    }

    const values = interaction.isStringSelectMenu() ? interaction.values : [];

    // Actions that open a pop-up box (must answer without deferring).
    if (action === 'new' || action === 'newqueue' || action === 'rename' || action === 'import') {
      const title = action === 'rename' ? 'Rename playlist' : action === 'import' ? 'Import a playlist' : 'New playlist';
      const nameInput = {
        type: ComponentType.ActionRow as const,
        components: [{type: ComponentType.TextInput as const, custom_id: 'name', label: action === 'import' ? 'Name (optional)' : 'Playlist name', style: TextInputStyle.Short, min_length: action === 'import' ? 0 : 1, max_length: NAME_MAX, required: action !== 'import', placeholder: action === 'import' ? 'Leave empty to keep the original name' : 'e.g. Raid Night'}],
      };
      const linkInput = {
        type: ComponentType.ActionRow as const,
        components: [{type: ComponentType.TextInput as const, custom_id: 'link', label: 'Spotify, YouTube or SoundCloud playlist link', style: TextInputStyle.Short, min_length: 8, max_length: 400, required: true, placeholder: 'https://open.spotify.com/playlist/...'}],
      };
      await interaction.showModal({
        custom_id: `${PREFIX}:${panelId}:modal:${action}`,
        title,
        components: action === 'import' ? [linkInput, nameInput] : [nameInput],
      });
      return;
    }

    // Actions that queue music post a public reply.
    if (panel.kind === 'detail' && (action === 'play' || action === 'shuffle' || action === 'next')) {
      const playlist = await requirePlaylist(panel.guildId, panel.playlistId);
      await this.play(interaction, playlist.songs.map(song => song.query), {shuffled: action === 'shuffle', next: action === 'next'});
      return;
    }

    let notice = '';
    let nextId = panelId;
    switch (action) {
      case 'open': {
        if (panel.kind === 'list' && panel.shownIds[Number(values[0])]) {
          nextId = this.panels.create({kind: 'detail', guildId: panel.guildId, playlistId: panel.shownIds[Number(values[0])], page: 0, shownSongIds: [], confirmDelete: false});
        }

        break;
      }

      case 'back':
        nextId = this.panels.create({kind: 'list', guildId: panel.guildId, shownIds: []});
        break;
      case 'page':
        if (panel.kind === 'detail') {
          panel.page = Number(argument) || 0;
          panel.confirmDelete = false;
        }

        break;
      case 'pick': {
        // Save panel: add the song to the chosen playlists.
        if (panel.kind === 'save') {
          const results = await Promise.all(values.map(async value => {
            const playlistId = panel.shownIds[Number(value)];
            const playlist = playlistId ? await getPlaylist(panel.guildId, playlistId) : null;
            if (!playlist) {
              return null;
            }

            const {added} = await addSongs(playlist.id, [panel.song], member.id);
            return added ? `**${clean(playlist.name, 40)}**` : null;
          }));
          const names = results.filter(Boolean);
          notice = names.length > 0 ? `➕ Saved **${clean(panel.song.title, 50)}** to ${names.join(', ')}.` : '👍 It was already in those playlists.';
        }

        break;
      }

      case 'remove': {
        if (panel.kind === 'detail') {
          const playlist = await requirePlaylist(panel.guildId, panel.playlistId);
          this.requireEditor(member, playlist);
          const ids = values.map(value => panel.shownSongIds[Number(value)]).filter(Boolean);
          const count = await removeSongs(playlist.id, ids);
          notice = `🗑️ Removed ${plural(count, 'song')}.`;
        }

        break;
      }

      case 'delete': {
        if (panel.kind === 'detail') {
          const playlist = await requirePlaylist(panel.guildId, panel.playlistId);
          this.requireEditor(member, playlist);
          if (!panel.confirmDelete) {
            panel.confirmDelete = true;
            notice = `⚠️ Click **Confirm delete** to delete **${clean(playlist.name)}** and its ${plural(playlist.songs.length, 'song')}. This can't be undone.`;
            break;
          }

          await deletePlaylist(playlist.id);
          notice = `🗑️ Deleted **${clean(playlist.name)}**.`;
          nextId = this.panels.create({kind: 'list', guildId: panel.guildId, shownIds: []});
        }

        break;
      }

      default:
        break;
    }

    await interaction.deferUpdate();
    await interaction.editReply(await this.render(nextId, guild, member, notice));
  }

  public async handleModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
    const guild = interaction.guild!;
    const member = interaction.member as GuildMember;
    const [, panelId, , kind] = interaction.customId.split(':');
    const panel = this.panels.get(panelId);
    if (!panel) {
      await interaction.reply({content: `🚫 ope: ${PANEL_EXPIRED}`, ephemeral: true});
      return;
    }

    const name = interaction.fields.getTextInputValue('name');
    let notice: string;
    let nextId = panelId;
    if (kind === 'import') {
      await interaction.deferReply({ephemeral: true});
      await interaction.editReply('📥 Importing… matching every song on YouTube can take a minute or two for big playlists.');
      const {playlist, note} = await this.importLink(guild.id, member.id, interaction.fields.getTextInputValue('link'), name);
      nextId = this.panels.create({kind: 'detail', guildId: guild.id, playlistId: playlist.id, page: 0, shownSongIds: [], confirmDelete: false});
      await interaction.editReply(await this.render(nextId, guild, member, this.importedMessage(playlist.name, playlist.songs.length, note)));
      return;
    }

    if (kind === 'rename' && panel.kind === 'detail') {
      const playlist = await requirePlaylist(panel.guildId, panel.playlistId);
      this.requireEditor(member, playlist);
      notice = `✏️ Renamed to **${clean(await renamePlaylist(guild.id, playlist.id, name))}**.`;
    } else {
      const songs = kind === 'newqueue' ? this.currentAndQueue(guild.id) : panel.kind === 'save' ? [panel.song] : [];
      const playlist = await createPlaylist(guild.id, name, member.id, songs);
      notice = `🎵 Made **${clean(playlist.name)}**${songs.length > 0 ? ` with ${plural(songs.length, 'song')}` : ''}.`;
      nextId = this.panels.create({kind: 'detail', guildId: guild.id, playlistId: playlist.id, page: 0, shownSongIds: [], confirmDelete: false});
    }

    if (interaction.isFromMessage()) {
      await interaction.deferUpdate();
      await interaction.editReply(await this.render(nextId, guild, member, notice));
    } else {
      await interaction.reply({...await this.render(nextId, guild, member, notice), ephemeral: true});
    }
  }

  // ---------- helpers ----------

  private async importLink(guildId: string, userId: string, link: string, name?: string) {
    return importPlaylist({guildId, userId, link, name, getSongs: async (query, limit) => this.getSongs.getSongs(query, limit, false)});
  }

  private importedMessage(name: string, count: number, note: string) {
    return `📥 Imported **${clean(name)}**: ${plural(count, 'song')}${count >= MAX_IMPORT ? ` (the first ${MAX_IMPORT} max)` : ''}.${note ? ` Note: ${note}.` : ''} Open it to check the matches; anything wrong can be removed.`;
  }

  private requireEditor(member: GuildMember, playlist: {createdBy: string}) {
    if (!canEditPlaylist(member, playlist)) {
      throw new Error('only the person who made this playlist (or a server manager) can change it');
    }
  }

  private current(guildId: string): PlaylistSongInput | null {
    const song = this.playerManager.get(guildId).getCurrent();
    return song ? songFromQueue(song) : null;
  }

  private currentAndQueue(guildId: string): PlaylistSongInput[] {
    const player = this.playerManager.get(guildId);
    const current = player.getCurrent();
    return [...(current ? [current] : []), ...player.getQueue()].map(songFromQueue);
  }

  private async lookup(query: string): Promise<PlaylistSongInput> {
    const [songs] = await this.getSongs.getSongs(query, 1, false);
    const [song] = songs;
    if (!song) {
      throw new Error('no songs found');
    }

    return {
      title: song.title,
      artist: song.artist,
      query: song.source === MediaSource.Youtube ? `https://www.youtube.com/watch?v=${song.url}` : song.url,
      source: MediaSource[song.source],
      length: song.length,
      thumbnail: song.thumbnailUrl,
    };
  }

  private async play(interaction: ChatInputCommandInteraction | MessageComponentInteraction, queries: string[], {shuffled, next}: {shuffled: boolean; next: boolean}) {
    if (!isUserInVoice(interaction.guild!, interaction.user)) {
      throw new Error('gotta be in a voice channel');
    }

    if (queries.length === 0) {
      throw new Error('that playlist is empty');
    }

    await this.addQueryToQueue.addToQueue({
      interaction,
      query: '',
      queries: (shuffled ? shuffle(queries) : queries).slice(0, MAX_PLAY),
      addToFrontOfQueue: next,
      shuffleAdditions: false,
      shouldSplitChapters: false,
      skipCurrentTrack: false,
    });
  }

  private async render(panelId: string, guild: Guild, member: GuildMember, notice = '') {
    const panel = this.panels.get(panelId)!;
    if (panel.kind === 'detail') {
      return this.renderDetail(panelId, panel, guild, member, notice);
    }

    const playlists = await listPlaylists(guild.id);
    await warmNames(guild, playlists.map(playlist => playlist.createdBy));
    const shown = playlists.slice(0, 25);
    panel.shownIds = shown.map(playlist => playlist.id);
    const components: UiRow[] = [];

    if (panel.kind === 'save') {
      const embed = new EmbedBuilder().setColor(COLOR).setTitle('➕ Save to a playlist')
        .setDescription(`**${clean(panel.song.title, 80)}**\n${clean(panel.song.artist, 60)}\n\n${shown.length > 0 ? 'Pick one or more playlists below, or make a new one.' : 'No playlists yet. Make the first one!'}`);
      if (shown.length > 0) {
        components.push(selectRow(select(`${PREFIX}:${panelId}:pick`, 'Save it to…', shown.map((playlist, index) => ({
          label: playlist.name,
          description: `${plural(playlist.songCount, 'song')} · by ${memberName(guild, playlist.createdBy)}`,
          value: String(index),
        })), {multi: true})));
      }

      components.push(buttonRow(button(`${PREFIX}:${panelId}:new`, {label: 'New playlist with this song', emoji: '🎵', style: ButtonStyle.Success})));
      return {content: notice, embeds: [embed], components, allowedMentions: {parse: []}};
    }

    const lines = shown.map((playlist, index) => `**${index + 1}. ${clean(playlist.name, 50)}** · ${plural(playlist.songCount, 'song')} · by <@${playlist.createdBy}>`);
    const embed = new EmbedBuilder().setColor(COLOR).setTitle('🎵 Playlists')
      .setDescription(playlists.length === 0
        ? 'No playlists yet. Make one below, or tap **➕ Save song** on the player while something you like is playing.'
        : `${lines.join('\n')}${playlists.length > 25 ? `\n…and ${playlists.length - 25} more (use \`/playlist show\`)` : ''}`)
      .setFooter({text: 'Anyone can add songs; only the maker or a server manager can remove songs, rename or delete.'});
    if (shown.length > 0) {
      components.push(selectRow(select(`${PREFIX}:${panelId}:open`, 'Open a playlist…', shown.map((playlist, index) => ({
        label: playlist.name,
        description: `${plural(playlist.songCount, 'song')} · by ${memberName(guild, playlist.createdBy)}`,
        value: String(index),
      })))));
    }

    const hasMusic = this.currentAndQueue(guild.id).length > 0;
    components.push(buttonRow(
      button(`${PREFIX}:${panelId}:new`, {label: 'New playlist', emoji: '🎵', style: ButtonStyle.Success}),
      button(`${PREFIX}:${panelId}:newqueue`, {label: 'Save current queue', emoji: '💾', disabled: !hasMusic}),
      button(`${PREFIX}:${panelId}:import`, {label: 'Import a playlist', emoji: '📥'}),
    ));
    return {content: notice, embeds: [embed], components, allowedMentions: {parse: []}};
  }

  private async renderDetail(panelId: string, panel: DetailPanel, guild: Guild, member: GuildMember, notice: string) {
    const playlist = await getPlaylist(panel.guildId, panel.playlistId);
    if (!playlist) {
      return {content: '🤷 That playlist was deleted.', embeds: [], components: [buttonRow(button(`${PREFIX}:${panelId}:back`, {label: 'All playlists', emoji: '↩️'}))]};
    }

    await warmNames(guild, [playlist.createdBy]);
    const pages = Math.max(1, Math.ceil(playlist.songs.length / SONGS_PER_PAGE));
    panel.page = Math.min(Math.max(panel.page, 0), pages - 1);
    const start = panel.page * SONGS_PER_PAGE;
    const pageSongs = playlist.songs.slice(start, start + SONGS_PER_PAGE);
    panel.shownSongIds = pageSongs.map(song => song.id);
    const totalSeconds = playlist.songs.reduce((sum, song) => sum + song.length, 0);
    const editor = canEditPlaylist(member, playlist);

    const embed = new EmbedBuilder().setColor(COLOR).setTitle(`🎵 ${clean(playlist.name, 80)}`)
      .setDescription(playlist.songs.length === 0
        ? 'This playlist is empty. Add songs with `/playlist add` or the **➕ Save song** button on the player.'
        : pageSongs.map((song, index) => {
          const title = /^https?:/.test(song.query) ? `[${clean(song.title, 55)}](${song.query})` : clean(song.title, 55);
          return `\`${start + index + 1}.\` ${title} · ${clean(song.artist, 30)} · ${time(song.length)}`;
        }).join('\n').slice(0, 4096))
      .setFooter({text: `${plural(playlist.songs.length, 'song')} · ${Math.round(totalSeconds / 60)} min · made by ${memberName(guild, playlist.createdBy)} · page ${panel.page + 1}/${pages}`});

    const empty = playlist.songs.length === 0;
    const components: UiRow[] = [
      buttonRow(
        button(`${PREFIX}:${panelId}:play`, {label: 'Play', emoji: '▶️', style: ButtonStyle.Success, disabled: empty}),
        button(`${PREFIX}:${panelId}:shuffle`, {label: 'Shuffle', emoji: '🔀', style: ButtonStyle.Primary, disabled: empty}),
        button(`${PREFIX}:${panelId}:next`, {label: 'Play next', emoji: '⏭️', disabled: empty}),
        button(`${PREFIX}:${panelId}:back`, {label: 'All playlists', emoji: '↩️'}),
      ),
    ];
    if (pages > 1 || editor) {
      components.push(buttonRow(
        button(`${PREFIX}:${panelId}:page:${panel.page - 1}:prev`, {emoji: '◀️', disabled: panel.page === 0}),
        button(`${PREFIX}:${panelId}:page:${panel.page + 1}:next`, {emoji: '▶️', disabled: panel.page >= pages - 1}),
        ...(editor ? [
          button(`${PREFIX}:${panelId}:rename`, {label: 'Rename', emoji: '✏️'}),
          button(`${PREFIX}:${panelId}:delete`, {label: panel.confirmDelete ? 'Confirm delete' : 'Delete', emoji: '🗑️', style: ButtonStyle.Danger}),
        ] : []),
      ));
    }

    if (editor && pageSongs.length > 0) {
      components.push(selectRow(select(`${PREFIX}:${panelId}:remove`, 'Remove songs from this playlist…', pageSongs.map((song, index) => ({
        label: `${start + index + 1}. ${song.title}`,
        description: song.artist || 'unknown artist',
        value: String(index),
      })), {multi: true})));
    }

    return {content: notice, embeds: [embed], components, allowedMentions: {parse: []}};
  }
}
