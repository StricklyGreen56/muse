import {
  ButtonStyle,
  ChatInputCommandInteraction,
  EmbedBuilder,
  escapeMarkdown,
  Guild,
  MessageComponentInteraction,
} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import shuffle from 'array-shuffle';
import Command from './index.js';
import {TYPES} from '../types.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import {isUserInVoice} from '../utils/channels.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import PanelStore, {PANEL_EXPIRED} from '../utils/panel-state.js';
import {truncate} from '../utils/string.js';
import {button, buttonRow, select, selectRow, UiRow} from '../utils/ui.js';
import {memberName, warmNames} from '../utils/member-names.js';
import {
  aggregateSongs,
  computeStats,
  fetchHistoryEntries,
  fetchSessions,
  formatDateTime,
  formatDay,
  formatDuration,
  HistoryPeriod,
  HistorySong,
  HistorySort,
  PERIOD_LABELS,
  SessionSummary,
  songLink,
  songToQuery,
  SORT_LABELS,
} from '../utils/history.js';

const PREFIX = 'hist';
const SONGS_PER_PAGE = 10;
const SESSIONS_PER_PAGE = 10;
const EMBED_COLOR = 0x1DB954;

interface SongsPanel {
  kind: 'songs';
  guildId: string;
  userId?: string;
  search?: string;
  period: HistoryPeriod;
  sort: HistorySort;
  sessionId?: string;
  sessionLabel?: string;
  backTo?: string;
  page: number;
  playNext: boolean;
  shownKeys: string[];
}

interface SessionsPanel {
  kind: 'sessions';
  guildId: string;
  userId?: string;
  page: number;
  shownIds: string[];
  shownLabels: string[];
}

interface StatsPanel {
  kind: 'stats';
  guildId: string;
  userId?: string;
  period: HistoryPeriod;
}

type Panel = SongsPanel | SessionsPanel | StatsPanel;

const PERIOD_CHOICES = Object.entries(PERIOD_LABELS).map(([value, name]) => ({name, value}));
const SORT_CHOICES = (['recent', 'top', 'skipped', 'az'] as HistorySort[]).map(value => ({name: SORT_LABELS[value], value}));

const cleanTitle = (text: string, max = 70) => escapeMarkdown(truncate(text.replace(/[\r\n\t]/g, ' ').trim() || 'Untitled', max)).replace(/[[\]]/g, '');
const unix = (date: Date) => Math.floor(date.getTime() / 1000);
const plural = (count: number, word: string) => `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('history')
    .setDescription('browse everything this server has played and queue it again')
    .addSubcommand(subcommand => subcommand
      .setName('songs')
      .setDescription('browse played songs, then pick any to queue again')
      .addUserOption(option => option.setName('user').setDescription('only songs this person requested'))
      .addStringOption(option => option.setName('search').setDescription('words in the title or artist').setMaxLength(100))
      .addStringOption(option => option.setName('period').setDescription('time range [default: all time]').addChoices(...PERIOD_CHOICES))
      .addStringOption(option => option.setName('sort').setDescription('order [default: recently played]').addChoices(...SORT_CHOICES))
      .addBooleanOption(option => option.setName('public').setDescription('show it to the whole channel instead of just you')))
    .addSubcommand(subcommand => subcommand
      .setName('sessions')
      .setDescription('past listening sessions: open one to see or replay its tracklist')
      .addUserOption(option => option.setName('user').setDescription('only sessions this person requested songs in'))
      .addBooleanOption(option => option.setName('public').setDescription('show it to the whole channel instead of just you')))
    .addSubcommand(subcommand => subcommand
      .setName('stats')
      .setDescription('top songs, artists, listeners and time listened')
      .addUserOption(option => option.setName('user').setDescription('stats for one person'))
      .addStringOption(option => option.setName('period').setDescription('time range [default: all time]').addChoices(...PERIOD_CHOICES))
      .addBooleanOption(option => option.setName('public').setDescription('show it to the whole channel instead of just you')));

  public readonly handledComponentPrefix = PREFIX;

  private readonly panels = new PanelStore<Panel>();

  constructor(@inject(TYPES.Services.AddQueryToQueue) private readonly addQueryToQueue: AddQueryToQueue) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const guildId = interaction.guild!.id;
    const userId = interaction.options.getUser('user')?.id;
    const ephemeral = !(interaction.options.getBoolean('public') ?? false);
    await interaction.deferReply({ephemeral});

    let panelId: string;
    switch (interaction.options.getSubcommand()) {
      case 'sessions':
        panelId = this.panels.create({kind: 'sessions', guildId, userId, page: 0, shownIds: [], shownLabels: []});
        break;
      case 'stats':
        panelId = this.panels.create({kind: 'stats', guildId, userId, period: (interaction.options.getString('period') as HistoryPeriod) ?? 'all'});
        break;
      default:
        panelId = this.panels.create({
          kind: 'songs',
          guildId,
          userId,
          // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
          search: interaction.options.getString('search')?.trim() || undefined,
          period: (interaction.options.getString('period') as HistoryPeriod) ?? 'all',
          sort: (interaction.options.getString('sort') as HistorySort) ?? 'recent',
          page: 0,
          playNext: false,
          shownKeys: [],
        });
    }

    await interaction.editReply(await this.render(panelId, interaction.guild!));
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, panelId, action, argument] = interaction.customId.split(':');

    // History / Stats buttons on the now-playing card: open a private panel for whoever clicked.
    if (panelId === 'open') {
      const guildId = interaction.guild!.id;
      const id = action === 'stats'
        ? this.panels.create({kind: 'stats', guildId, period: 'all'})
        : action === 'sessions'
          ? this.panels.create({kind: 'sessions', guildId, page: 0, shownIds: [], shownLabels: []})
          : this.panels.create({kind: 'songs', guildId, period: 'all', sort: 'recent', page: 0, playNext: false, shownKeys: []});
      await interaction.deferReply({ephemeral: true});
      await interaction.editReply(await this.render(id, interaction.guild!));
      return;
    }

    const panel = this.panels.get(panelId);
    if (!panel) {
      await interaction.reply({content: `🚫 ope: ${PANEL_EXPIRED}`, ephemeral: true});
      return;
    }

    const guild = interaction.guild!;
    const value = interaction.isStringSelectMenu() ? interaction.values : [];

    // Actions that queue music post a public "added to the queue" reply.
    if (panel.kind === 'songs' && (action === 'pick' || action === 'qpage' || action === 'qall' || action === 'qorder')) {
      const songs = await this.loadSongs(panel);
      let picked: HistorySong[];
      if (action === 'pick') {
        const byKey = new Map(songs.map(song => [song.key, song]));
        picked = value.map(index => byKey.get(panel.shownKeys[Number(index)] ?? '')).filter((song): song is HistorySong => Boolean(song));
      } else if (action === 'qpage') {
        const byKey = new Map(songs.map(song => [song.key, song]));
        picked = panel.shownKeys.map(key => byKey.get(key)).filter((song): song is HistorySong => Boolean(song));
      } else {
        const {playlistLimit} = await getGuildSettings(guild.id);
        picked = (action === 'qall' ? shuffle(songs) : songs).slice(0, playlistLimit);
      }

      await this.queueSongs(interaction, picked, panel.playNext);
      return;
    }

    if (panel.kind === 'stats' && action === 'qtop') {
      const songs = aggregateSongs(await fetchHistoryEntries({guildId: panel.guildId, userId: panel.userId, period: panel.period}), 'top');
      await this.queueSongs(interaction, songs.slice(0, 10), false);
      return;
    }

    let nextPanelId = panelId;
    switch (action) {
      case 'page':
        if (panel.kind !== 'stats') {
          panel.page = Number(argument) || 0;
        }

        break;
      case 'sort':
        if (panel.kind === 'songs') {
          panel.sort = value[0] as HistorySort;
          panel.page = 0;
        }

        break;
      case 'period':
        if (panel.kind !== 'sessions') {
          panel.period = value[0] as HistoryPeriod;
          if (panel.kind === 'songs') {
            panel.page = 0;
          }
        }

        break;
      case 'mode':
        if (panel.kind === 'songs') {
          panel.playNext = !panel.playNext;
        }

        break;
      case 'open':
        if (panel.kind === 'sessions') {
          const index = Number(value[0]);
          const sessionId = panel.shownIds[index];
          if (sessionId) {
            nextPanelId = this.panels.create({
              kind: 'songs',
              guildId: panel.guildId,
              period: 'all',
              sort: 'order',
              sessionId,
              sessionLabel: panel.shownLabels[index],
              backTo: panelId,
              page: 0,
              playNext: false,
              shownKeys: [],
            });
          }
        }

        break;
      case 'browse':
        if (panel.kind === 'stats') {
          nextPanelId = this.panels.create({
            kind: 'songs',
            guildId: panel.guildId,
            userId: panel.userId,
            period: panel.period,
            sort: 'top',
            backTo: panelId,
            page: 0,
            playNext: false,
            shownKeys: [],
          });
        }

        break;
      case 'sessions':
        nextPanelId = this.panels.create({kind: 'sessions', guildId: panel.guildId, userId: panel.userId, page: 0, shownIds: [], shownLabels: []});
        break;
      case 'stats':
        nextPanelId = this.panels.create({kind: 'stats', guildId: panel.guildId, userId: panel.userId, period: 'all'});
        break;
      case 'back':
        if (panel.kind === 'songs' && panel.backTo && this.panels.get(panel.backTo)) {
          nextPanelId = panel.backTo;
        }

        break;
      default:
        break;
    }

    await interaction.deferUpdate();
    await interaction.editReply(await this.render(nextPanelId, guild));
  }

  private async queueSongs(interaction: MessageComponentInteraction, songs: HistorySong[], playNext: boolean) {
    if (!isUserInVoice(interaction.guild!, interaction.user)) {
      await interaction.reply({content: '🚫 ope: gotta be in a voice channel', ephemeral: true});
      return;
    }

    if (songs.length === 0) {
      await interaction.reply({content: '🚫 ope: no songs to queue', ephemeral: true});
      return;
    }

    await this.addQueryToQueue.addToQueue({
      interaction,
      query: '',
      queries: songs.map(songToQuery),
      addToFrontOfQueue: playNext,
      shuffleAdditions: false,
      shouldSplitChapters: false,
      skipCurrentTrack: false,
    });
  }

  private async loadSongs(panel: SongsPanel) {
    const entries = await fetchHistoryEntries({
      guildId: panel.guildId,
      userId: panel.userId,
      search: panel.search,
      period: panel.period,
      sessionId: panel.sessionId,
    });
    return aggregateSongs(entries, panel.sort);
  }

  private async render(panelId: string, guild: Guild) {
    const panel = this.panels.get(panelId)!;
    switch (panel.kind) {
      case 'sessions':
        return this.renderSessions(panelId, panel, guild);
      case 'stats':
        return this.renderStats(panelId, panel, guild);
      default:
        return this.renderSongs(panelId, panel, guild);
    }
  }

  private async renderSongs(panelId: string, panel: SongsPanel, guild: Guild) {
    const songs = await this.loadSongs(panel);
    const pages = Math.max(1, Math.ceil(songs.length / SONGS_PER_PAGE));
    panel.page = Math.min(Math.max(panel.page, 0), pages - 1);
    const start = panel.page * SONGS_PER_PAGE;
    const pageSongs = songs.slice(start, start + SONGS_PER_PAGE);
    panel.shownKeys = pageSongs.map(song => song.key);
    await warmNames(guild, [...pageSongs.map(song => song.lastRequestedBy), panel.userId ?? '']);
    const totalPlays = songs.reduce((sum, song) => sum + song.plays, 0);

    const filters = [
      panel.userId ? `requested by ${memberName(guild, panel.userId)}` : '',
      panel.search ? `matching “${truncate(panel.search, 40)}”` : '',
      panel.sessionId ? '' : PERIOD_LABELS[panel.period].toLowerCase(),
    ].filter(Boolean).join(' · ');

    const lines = pageSongs.map((song, index) => {
      const link = songLink(song);
      const title = link ? `[${cleanTitle(song.title)}](${link})` : cleanTitle(song.title);
      const details = [
        song.plays > 1 ? `▶️ ${song.plays}×` : '',
        song.skips > 0 ? `⏭️ ${song.skips}` : '',
        panel.sessionId ? `<t:${unix(song.firstPlayed)}:t>` : `<t:${unix(song.lastPlayed)}:R>`,
        `<@${song.lastRequestedBy}>`,
      ].filter(Boolean).join(' · ');
      return `**${start + index + 1}.** ${title} — ${cleanTitle(song.artist || 'unknown artist', 40)}\n${details}`;
    });

    const embed = new EmbedBuilder()
      .setColor(EMBED_COLOR)
      .setTitle(panel.sessionId ? `🎧 Session · ${panel.sessionLabel ?? ''}`.trim() : `📜 Song history · ${SORT_LABELS[panel.sort]}`)
      .setDescription(songs.length === 0
        ? 'Nothing here yet. Songs show up after they play, or try a different filter.'
        : `${filters ? `*${filters}*\n\n` : ''}${lines.join('\n')}`.slice(0, 4096))
      .setFooter({text: `Page ${panel.page + 1}/${pages} · ${plural(songs.length, 'song')} · ${plural(totalPlays, 'play')} · menu adds to ${panel.playNext ? 'the FRONT of' : 'the end of'} the queue`});

    const components: UiRow[] = [];
    if (pageSongs.length > 0) {
      components.push(selectRow(select(`${PREFIX}:${panelId}:pick`, panel.playNext ? '⏭️ Pick songs to play next' : '➕ Pick songs to add to the queue', pageSongs.map((song, index) => ({
        label: `${start + index + 1}. ${song.title}`,
        description: [song.artist || 'unknown artist', song.plays > 1 ? `${song.plays} plays` : '', `last by ${memberName(guild, song.lastRequestedBy)}`].filter(Boolean).join(' · '),
        value: String(index),
      })), {multi: true})));
    }

    components.push(buttonRow(
      button(`${PREFIX}:${panelId}:page:0:first`, {emoji: '⏮️', disabled: panel.page === 0}),
      button(`${PREFIX}:${panelId}:page:${panel.page - 1}:prev`, {emoji: '◀️', disabled: panel.page === 0}),
      button(`${PREFIX}:${panelId}:page:${panel.page}:refresh`, {label: `${panel.page + 1} / ${pages}`, emoji: '🔄'}),
      button(`${PREFIX}:${panelId}:page:${panel.page + 1}:next`, {emoji: '▶️', disabled: panel.page >= pages - 1}),
      button(`${PREFIX}:${panelId}:page:${pages - 1}:last`, {emoji: '⏭️', disabled: panel.page >= pages - 1}),
    ));

    const actions = [
      button(`${PREFIX}:${panelId}:qpage`, {label: 'Queue this page', emoji: '➕', style: ButtonStyle.Success, disabled: pageSongs.length === 0}),
      panel.sessionId
        ? button(`${PREFIX}:${panelId}:qorder`, {label: 'Replay whole session', emoji: '🔁', style: ButtonStyle.Primary, disabled: songs.length === 0})
        : button(`${PREFIX}:${panelId}:qall`, {label: 'Shuffle-queue all', emoji: '🔀', style: ButtonStyle.Primary, disabled: songs.length === 0}),
      button(`${PREFIX}:${panelId}:mode`, {label: panel.playNext ? 'Mode: play next' : 'Mode: add to end', emoji: panel.playNext ? '⏭️' : '⬇️'}),
    ];
    if (panel.backTo) {
      actions.push(button(`${PREFIX}:${panelId}:back`, {label: 'Back', emoji: '↩️'}));
    } else {
      actions.push(
        button(`${PREFIX}:${panelId}:sessions`, {label: 'Sessions', emoji: '🎧'}),
        button(`${PREFIX}:${panelId}:stats`, {label: 'Stats', emoji: '📊'}),
      );
    }

    components.push(buttonRow(...actions));

    const sorts: HistorySort[] = panel.sessionId ? ['order', 'top', 'az'] : ['recent', 'top', 'skipped', 'az'];
    components.push(selectRow(select(`${PREFIX}:${panelId}:sort`, 'Sort by…', sorts.map(sort => ({
      label: SORT_LABELS[sort],
      value: sort,
      default: sort === panel.sort,
    })))));

    if (!panel.sessionId) {
      components.push(selectRow(select(`${PREFIX}:${panelId}:period`, 'Time range…', (Object.keys(PERIOD_LABELS) as HistoryPeriod[]).map(period => ({
        label: PERIOD_LABELS[period],
        value: period,
        default: period === panel.period,
      })))));
    }

    return {content: '', embeds: [embed], components, allowedMentions: {parse: []}};
  }

  private async renderSessions(panelId: string, panel: SessionsPanel, guild: Guild) {
    const sessions = await fetchSessions(panel.guildId, panel.userId);
    await warmNames(guild, [panel.userId ?? '']);
    const pages = Math.max(1, Math.ceil(sessions.length / SESSIONS_PER_PAGE));
    panel.page = Math.min(Math.max(panel.page, 0), pages - 1);
    const start = panel.page * SESSIONS_PER_PAGE;
    const pageSessions = sessions.slice(start, start + SESSIONS_PER_PAGE);
    panel.shownIds = pageSessions.map(session => session.id);
    panel.shownLabels = pageSessions.map(session => formatDateTime(session.startedAt));

    const length = (session: SessionSummary) => session.endedAt
      ? formatDuration((session.endedAt.getTime() - session.startedAt.getTime()) / 1000)
      : 'live now';

    const lines = pageSessions.map((session, index) => {
      const people = session.requesters.slice(0, 3).map(id => `<@${id}>`).join(' ');
      const more = session.requesters.length > 3 ? ` +${session.requesters.length - 3}` : '';
      const preview = session.firstTitles.map(title => cleanTitle(title, 30)).join(' • ');
      return `**${start + index + 1}.** <t:${unix(session.startedAt)}:f> · ${length(session)} · ${plural(session.songs, 'song')} · ${people}${more}\n${preview}${session.songs > 3 ? ' …' : ''}`;
    });

    const embed = new EmbedBuilder()
      .setColor(EMBED_COLOR)
      .setTitle('🎧 Listening sessions')
      .setDescription(sessions.length === 0
        ? 'No sessions yet. They show up here once music has played.'
        : `${panel.userId ? `*with songs from ${memberName(guild, panel.userId)}*\n\n` : ''}${lines.join('\n')}`.slice(0, 4096))
      .setFooter({text: `Page ${panel.page + 1}/${pages} · ${plural(sessions.length, 'session')} · open one to see its tracklist and replay it`});

    const components: UiRow[] = [];
    if (pageSessions.length > 0) {
      components.push(selectRow(select(`${PREFIX}:${panelId}:open`, '🎧 Open a session…', pageSessions.map((session, index) => ({
        label: `${start + index + 1}. ${formatDateTime(session.startedAt)} · ${plural(session.songs, 'song')}`,
        description: session.firstTitles.join(' • '),
        value: String(index),
      })))));
    }

    components.push(buttonRow(
      button(`${PREFIX}:${panelId}:page:0:first`, {emoji: '⏮️', disabled: panel.page === 0}),
      button(`${PREFIX}:${panelId}:page:${panel.page - 1}:prev`, {emoji: '◀️', disabled: panel.page === 0}),
      button(`${PREFIX}:${panelId}:page:${panel.page}:refresh`, {label: `${panel.page + 1} / ${pages}`, emoji: '🔄'}),
      button(`${PREFIX}:${panelId}:page:${panel.page + 1}:next`, {emoji: '▶️', disabled: panel.page >= pages - 1}),
      button(`${PREFIX}:${panelId}:page:${pages - 1}:last`, {emoji: '⏭️', disabled: panel.page >= pages - 1}),
    ));

    return {content: '', embeds: [embed], components, allowedMentions: {parse: []}};
  }

  private async renderStats(panelId: string, panel: StatsPanel, guild: Guild) {
    const entries = await fetchHistoryEntries({guildId: panel.guildId, userId: panel.userId, period: panel.period});
    const stats = computeStats(entries);
    await warmNames(guild, [panel.userId ?? '']);
    const who = panel.userId ? memberName(guild, panel.userId) : guild.name;

    const embed = new EmbedBuilder()
      .setColor(EMBED_COLOR)
      .setTitle(`📊 ${who} · ${PERIOD_LABELS[panel.period]}`);

    if (stats.plays === 0) {
      embed.setDescription('No listening history in this time range yet.');
    } else {
      const skipRate = Math.round((stats.skips / stats.plays) * 100);
      embed.setDescription([
        `🎵 **${plural(stats.plays, 'play')}** of **${plural(stats.uniqueSongs, 'different song')}**`,
        `⏱️ **${formatDuration(stats.secondsListened)}** listened across **${plural(stats.sessions, 'session')}**`,
        `⏭️ **${skipRate}%** skipped`,
        stats.busiestDay ? `🔥 Busiest day: **${stats.busiestDay.day}** (${plural(stats.busiestDay.plays, 'play')})` : '',
      ].filter(Boolean).join('\n'));

      embed.addFields(
        {
          name: '🏆 Top songs',
          value: stats.topSongs.map((song, index) => {
            const link = songLink(song);
            const title = link ? `[${cleanTitle(song.title, 45)}](${link})` : cleanTitle(song.title, 45);
            return `${index + 1}. ${title} · ${song.plays}×`;
          }).join('\n').slice(0, 1024) || '—',
        },
        {
          name: '🎤 Top artists',
          value: stats.topArtists.map((artist, index) => `${index + 1}. ${cleanTitle(artist.artist, 40)} · ${artist.plays}×`).join('\n').slice(0, 1024) || '—',
          inline: true,
        },
        ...(panel.userId ? [] : [{
          name: '🙋 Top requesters',
          value: stats.topRequesters.map((requester, index) => `${index + 1}. <@${requester.userId}> · ${requester.plays}`).join('\n').slice(0, 1024) || '—',
          inline: true,
        }]),
      );
    }

    embed.setFooter({text: `Stats as of ${formatDay(new Date())}`});

    const components: UiRow[] = [
      selectRow(select(`${PREFIX}:${panelId}:period`, 'Time range…', (Object.keys(PERIOD_LABELS) as HistoryPeriod[]).map(period => ({
        label: PERIOD_LABELS[period],
        value: period,
        default: period === panel.period,
      })))),
      buttonRow(
        button(`${PREFIX}:${panelId}:qtop`, {label: 'Queue top 10', emoji: '🏆', style: ButtonStyle.Success, disabled: stats.plays === 0}),
        button(`${PREFIX}:${panelId}:browse`, {label: 'Browse most played', emoji: '📜', disabled: stats.plays === 0}),
        button(`${PREFIX}:${panelId}:sessions`, {label: 'Sessions', emoji: '🎧'}),
        button(`${PREFIX}:${panelId}:page:0:refresh`, {emoji: '🔄'}),
      ),
    ];

    return {content: '', embeds: [embed], components, allowedMentions: {parse: []}};
  }
}
