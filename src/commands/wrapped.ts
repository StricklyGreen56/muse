import {ButtonStyle, ChatInputCommandInteraction, EmbedBuilder, escapeMarkdown, Guild, MessageComponentInteraction} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {injectable} from 'inversify';
import Command from './index.js';
import PanelStore, {PANEL_EXPIRED} from '../utils/panel-state.js';
import {truncate} from '../utils/string.js';
import {resolveName} from '../utils/member-names.js';
import {button, buttonRow} from '../utils/ui.js';
import {
  cleanArtist,
  computeWrapped,
  fetchHistoryEntries,
  formatDay,
  formatDuration,
  songLink,
  WrappedData,
  yearOf,
} from '../utils/history.js';

const PREFIX = 'wrap';
const COLORS = [0x1DB954, 0xE0A23A, 0xE05A5A, 0x6C8CFF, 0xB46CFF, 0x2EC4B6, 0xF2668B, 0x1DB954];

interface WrappedPanel {
  guildId: string;
  userId?: string;
  year: number;
  slide: number;
  data?: WrappedData;
}

const plural = (count: number, word: string) => `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;
const clean = (text: string, max = 60) => escapeMarkdown(truncate(text.replace(/[\r\n]/g, ' ').trim() || 'Untitled', max)).replace(/[[\]]/g, '');
const medal = (index: number) => ['🥇', '🥈', '🥉', '4.', '5.'][index] ?? `${index + 1}.`;
const linked = (song: {title: string; source: string; url: string}, max = 50) => {
  const link = songLink(song);
  return link ? `[${clean(song.title, max)}](${link})` : clean(song.title, max);
};

export const buildWrappedSlides = (data: WrappedData, who: string, personal: boolean): EmbedBuilder[] => {
  const {stats, year} = data;
  const slides: EmbedBuilder[] = [];
  const slide = (title: string, description: string) => slides.push(new EmbedBuilder().setTitle(title).setDescription(description.slice(0, 4096)));

  slide(`🎁 ${who} Wrapped ${year}`, [
    personal ? 'Here\'s your year in music on the server.' : 'Here\'s the server\'s year in music.',
    '',
    `🎵 **${plural(stats.plays, 'song')}** played`,
    `⏱️ **${formatDuration(stats.secondsListened)}** of listening`,
    `💿 **${plural(stats.uniqueSongs, 'different song')}**`,
    `🎧 **${plural(stats.sessions, 'session')}**`,
    '',
    'Hit **Next ▶** to see the highlights.',
  ].join('\n'));

  if (data.topSongs.length > 0) {
    slide(personal ? '🏆 Your top songs' : '🏆 Top songs of the year', [
      `**#1: ${linked(data.topSongs[0], 70)}**`,
      `${clean(cleanArtist(data.topSongs[0].artist), 40)} · played **${data.topSongs[0].plays}×**`,
      '',
      ...data.topSongs.slice(1).map((song, index) => `${medal(index + 1)} ${linked(song)} · ${song.plays}×`),
    ].join('\n'));
  }

  if (data.topArtists.length > 0) {
    slide(personal ? '🎤 Your top artists' : '🎤 Top artists', [
      `**#1: ${clean(data.topArtists[0].artist, 60)}** · ${plural(data.topArtists[0].plays, 'play')}`,
      '',
      ...data.topArtists.slice(1).map((artist, index) => `${medal(index + 1)} ${clean(artist.artist, 50)} · ${artist.plays}`),
    ].join('\n'));
  }

  if (!personal && data.topDjs.length > 0) {
    const [top] = data.topDjs;
    slide('🎧 Top DJs', [
      `The aux belonged to <@${top.userId}> this year: **${plural(top.plays, 'song')}** queued, ${Math.round((top.plays / stats.plays) * 100)}% of everything played.`,
      '',
      ...data.topDjs.slice(1).map((dj, index) => `${medal(index + 1)} <@${dj.userId}> · ${plural(dj.plays, 'song')}`),
    ].join('\n'));
  }

  const moments: string[] = [];
  if (data.longestSession && data.longestSession.seconds > 0) {
    const session = data.longestSession;
    moments.push(`🌙 **Longest session:** ${formatDuration(session.seconds)} on ${formatDay(session.startedAt)}, ${plural(session.songs, 'song')} from ${plural(session.people, 'person')}.`);
  }

  if (stats.busiestDay) {
    moments.push(`🔥 **Busiest day:** ${stats.busiestDay.day} with ${plural(stats.busiestDay.plays, 'song')}.`);
  }

  if (data.repeat) {
    moments.push(`🔁 **On repeat:** ${linked(data.repeat.song)} played **${data.repeat.plays}×** on ${data.repeat.day}.`);
  }

  if (moments.length > 0) {
    slide('📅 Big moments', moments.join('\n\n'));
  }

  const skipLines = [`⏭️ **${Math.round((stats.skips / Math.max(1, stats.plays)) * 100)}%** of songs got skipped.`];
  if (data.mostSkipped) {
    skipLines.push(`💀 **Most skipped:** ${linked(data.mostSkipped)}, skipped **${data.mostSkipped.skips}×**.`);
  }

  if (!personal && data.mostSkippedDj) {
    const dj = data.mostSkippedDj;
    skipLines.push(`🙈 **Most skipped DJ:** <@${dj.userId}>: ${Math.round((dj.skipped / dj.plays) * 100)}% of their songs got skipped. Sorry.`);
  }

  slide('⏭️ The skips', skipLines.join('\n\n'));

  if (data.firstSong) {
    slide('🌅 Where it started', `The first song ${personal ? 'you played' : 'played'} in ${year}:\n\n**${linked({title: data.firstSong.title, source: data.firstSong.source, url: data.firstSong.url}, 70)}**\non ${formatDay(data.firstSong.startedAt)}${personal ? '' : `, queued by <@${data.firstSong.requestedBy}>`}.`);
  }

  slide(`🎁 ${who} Wrapped ${year}: the recap`, [
    `🎵 ${plural(stats.plays, 'song')} · ⏱️ ${formatDuration(stats.secondsListened)} · 🎧 ${plural(stats.sessions, 'session')}`,
    '',
    data.topSongs[0] ? `🏆 **Top song:** ${linked(data.topSongs[0])}` : '',
    data.topArtists[0] ? `🎤 **Top artist:** ${clean(data.topArtists[0].artist, 50)}` : '',
    !personal && data.topDjs[0] ? `🎧 **Top DJ:** <@${data.topDjs[0].userId}>` : '',
    data.longestSession ? `🌙 **Longest session:** ${formatDuration(data.longestSession.seconds)}` : '',
    data.mostSkipped ? `💀 **Most skipped:** ${linked(data.mostSkipped)}` : '',
  ].filter(line => line !== '').join('\n'));

  return slides.map((embed, index) => embed.setColor(COLORS[index % COLORS.length]).setFooter({text: `Strickly Music · ${index + 1} of ${slides.length}`}));
};

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('wrapped')
    .setDescription('the year in music: top songs, artists, DJs, longest session and more')
    .addUserOption(option => option.setName('user').setDescription('someone\'s personal Wrapped'))
    .addIntegerOption(option => option.setName('year').setDescription('which year [default: this year]').setMinValue(2020).setMaxValue(2100))
    .addBooleanOption(option => option.setName('public').setDescription('show it to the whole channel instead of just you'));

  public readonly handledComponentPrefix = PREFIX;

  private readonly panels = new PanelStore<WrappedPanel>();

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ephemeral: !(interaction.options.getBoolean('public') ?? false)});
    const id = this.panels.create({
      guildId: interaction.guild!.id,
      userId: interaction.options.getUser('user')?.id,
      year: interaction.options.getInteger('year') ?? yearOf(new Date()),
      slide: 0,
    });
    await interaction.editReply(await this.render(id, interaction.guild!));
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, panelId, action, argument] = interaction.customId.split(':');
    const guild = interaction.guild!;

    if (panelId === 'open') {
      await interaction.deferReply({ephemeral: true});
      const id = this.panels.create({guildId: guild.id, userId: action === 'me' ? interaction.user.id : undefined, year: yearOf(new Date()), slide: 0});
      await interaction.editReply(await this.render(id, guild));
      return;
    }

    const panel = this.panels.get(panelId);
    if (!panel) {
      await interaction.reply({content: `🚫 ope: ${PANEL_EXPIRED}`, ephemeral: true});
      return;
    }

    if (action === 'share') {
      const slides = await this.slides(panel, guild);
      await interaction.reply({content: `📢 <@${interaction.user.id}> shared:`, embeds: [slides[slides.length - 1]], allowedMentions: {parse: []}});
      return;
    }

    if (action === 'mine') {
      // Opens privately, so a shared slideshow isn't replaced for everyone.
      const id = this.panels.create({guildId: guild.id, userId: interaction.user.id, year: panel.year, slide: 0});
      await interaction.deferReply({ephemeral: true});
      await interaction.editReply(await this.render(id, guild));
      return;
    }

    panel.slide = Number(argument) || 0;
    await interaction.deferUpdate();
    await interaction.editReply(await this.render(panelId, guild));
  }

  private async slides(panel: WrappedPanel, guild: Guild) {
    panel.data ??= computeWrapped(await fetchHistoryEntries({guildId: panel.guildId, userId: panel.userId, period: 'all'}), panel.year);
    const who = panel.userId ? `${await resolveName(guild, panel.userId)}'s` : guild.name;
    return panel.data.stats.plays === 0 ? [] : buildWrappedSlides(panel.data, who, Boolean(panel.userId));
  }

  private async render(panelId: string, guild: Guild) {
    const panel = this.panels.get(panelId)!;
    const slides = await this.slides(panel, guild);
    if (slides.length === 0) {
      return {content: `🤷 No listening history for ${panel.year} yet${panel.userId ? ' for that person' : ''}. Play some music first!`, embeds: [], components: []};
    }

    panel.slide = Math.min(Math.max(panel.slide, 0), slides.length - 1);
    const last = panel.slide === slides.length - 1;
    const buttons = [
      button(`${PREFIX}:${panelId}:go:${panel.slide - 1}:prev`, {label: 'Back', emoji: '◀️', disabled: panel.slide === 0}),
      button(`${PREFIX}:${panelId}:go:${last ? 0 : panel.slide + 1}:next`, {label: last ? 'Start over' : 'Next', emoji: last ? '🔁' : '▶️', style: ButtonStyle.Primary}),
      button(`${PREFIX}:${panelId}:share`, {label: 'Share the recap', emoji: '📢', style: ButtonStyle.Success}),
    ];
    if (!panel.userId) {
      buttons.push(button(`${PREFIX}:${panelId}:mine`, {label: 'My Wrapped', emoji: '🙋'}));
    }

    return {content: '', embeds: [slides[panel.slide]], components: [buttonRow(...buttons)], allowedMentions: {parse: []}};
  }
}
