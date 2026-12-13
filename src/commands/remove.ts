import {
  AutocompleteInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  EmbedBuilder,
  escapeMarkdown,
  Guild,
  MessageComponentInteraction,
} from 'discord.js';
import {button, buttonRow, select, selectRow, UiRow} from '../utils/ui.js';
import {inject, injectable} from 'inversify';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import Command from './index.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import type {QueuedSong} from '../services/player-types.js';
import Player from '../services/player.js';
import PanelStore, {PANEL_EXPIRED} from '../utils/panel-state.js';
import {truncate} from '../utils/string.js';
import {memberName, warmNames} from '../utils/member-names.js';

const PREFIX = 'rm';
const PAGE_SIZE = 25;

interface QueueRef {
  position: number; // 1-based, as shown in /queue
  url: string;
  offset: number;
  title: string;
}

interface RemovePanel {
  guildId: string;
  page: number;
  shown: QueueRef[];
}

const refOf = (song: QueuedSong, position: number): QueueRef => ({position, url: song.url, offset: song.offset, title: song.title});
const sameSong = (song: QueuedSong | undefined, ref: QueueRef) => Boolean(song) && song!.url === ref.url && song!.offset === ref.offset;

/** Queue positions shift as people add/remove songs, so re-find each song before removing it. */
export const resolvePositions = (queue: QueuedSong[], refs: QueueRef[]): number[] => {
  const taken = new Set<number>();
  for (const ref of refs) {
    if (sameSong(queue[ref.position - 1], ref) && !taken.has(ref.position)) {
      taken.add(ref.position);
      continue;
    }

    const index = queue.findIndex((song, i) => !taken.has(i + 1) && sameSong(song, ref));
    if (index !== -1) {
      taken.add(index + 1);
    }
  }

  return [...taken].sort((a, b) => b - a);
};

export const duplicatePositions = (queue: QueuedSong[]): number[] => {
  const seen = new Set<string>();
  const duplicates: number[] = [];
  queue.forEach((song, index) => {
    const key = `${song.url}|${song.offset}`;
    if (seen.has(key)) {
      duplicates.push(index + 1);
    } else {
      seen.add(key);
    }
  });
  return duplicates.reverse();
};

const removePositions = (player: Player, positions: number[]) => {
  // Highest first, so earlier positions stay valid.
  for (const position of [...positions].sort((a, b) => b - a)) {
    player.removeFromQueue(position, 1);
  }
};

const displayName = (guild: Guild, userId: string) => memberName(guild, userId);

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('remove')
    .setDescription('remove songs from the queue (run with no options for a pick-and-remove menu)')
    .addStringOption(option => option
      .setName('song')
      .setDescription('start typing a song in the queue')
      .setAutocomplete(true)
      .setRequired(false))
    .addUserOption(option => option
      .setName('user')
      .setDescription('remove every queued song this person added')
      .setRequired(false))
    .addBooleanOption(option => option
      .setName('duplicates')
      .setDescription('remove repeated songs, keeping the first of each')
      .setRequired(false))
    .addIntegerOption(option => option
      .setName('position')
      .setDescription('position of the song to remove (as shown in /queue)')
      .setMinValue(1)
      .setRequired(false))
    .addIntegerOption(option => option
      .setName('range')
      .setDescription('with position: number of songs to remove [default: 1]')
      .setMinValue(1)
      .setRequired(false));

  public readonly handledComponentPrefix = PREFIX;

  private readonly panels = new PanelStore<RemovePanel>();

  constructor(@inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const guild = interaction.guild!;
    const player = this.playerManager.get(guild.id);

    const position = interaction.options.getInteger('position');
    if (position !== null) {
      const range = interaction.options.getInteger('range') ?? 1;
      if (position < 1) {
        throw new Error('position must be at least 1');
      }

      if (range < 1) {
        throw new Error('range must be at least 1');
      }

      if (position > player.queueSize()) {
        throw new Error('position is outside the range of the queue');
      }

      player.removeFromQueue(position, range);
      await interaction.reply(':wastebasket: removed');
      return;
    }

    const song = interaction.options.getString('song');
    const user = interaction.options.getUser('user');
    const duplicates = interaction.options.getBoolean('duplicates') ?? false;

    if (!song && !user && !duplicates) {
      if (player.isQueueEmpty()) {
        throw new Error('the queue is empty');
      }

      const id = this.panels.create({guildId: guild.id, page: 0, shown: []});
      await warmNames(guild, player.getQueue().map(song => song.requestedBy));
      await interaction.reply({...this.renderPanel(id, guild), ephemeral: true});
      return;
    }

    const queue = player.getQueue();
    const removed: string[] = [];

    if (song) {
      const [positionText, ...urlParts] = song.split('|');
      const ref = {position: Number(positionText), url: urlParts.join('|'), offset: Number.NaN, title: ''};
      let position = -1;
      if (Number.isInteger(ref.position) && queue[ref.position - 1]?.url.startsWith(ref.url)) {
        position = ref.position;
      } else {
        position = queue.findIndex(item => item.url.startsWith(ref.url) && ref.url !== '') + 1;
      }

      if (position < 1) {
        throw new Error('that song isn\'t in the queue anymore. Pick one from the list as you type');
      }

      removed.push(queue[position - 1].title);
      removePositions(player, [position]);
    }

    if (user) {
      const current = player.getQueue();
      const positions = current.flatMap((item, index) => item.requestedBy === user.id ? [index + 1] : []);
      positions.forEach(position => removed.push(current[position - 1].title));
      removePositions(player, positions);
    }

    if (duplicates) {
      const current = player.getQueue();
      const positions = duplicatePositions(current);
      positions.forEach(position => removed.push(current[position - 1].title));
      removePositions(player, positions);
    }

    await interaction.reply({content: this.removedMessage(removed), allowedMentions: {parse: []}});
  }

  public async handleAutocompleteInteraction(interaction: AutocompleteInteraction): Promise<void> {
    const player = this.playerManager.get(interaction.guild!.id);
    await warmNames(interaction.guild!, player.getQueue().slice(0, 50).map(song => song.requestedBy));
    const typed = interaction.options.getFocused().toLowerCase().trim();
    const words = typed.split(/\s+/).filter(Boolean);

    const choices = player.getQueue()
      .map((song, index) => ({song, position: index + 1}))
      .filter(({song, position}) => {
        const haystack = `${position} ${song.title} ${song.artist}`.toLowerCase();
        return words.every(word => haystack.includes(word));
      })
      .slice(0, 25)
      .map(({song, position}) => ({
        name: truncate(`#${position} ${song.title} — ${song.artist} (${displayName(interaction.guild!, song.requestedBy)})`, 100),
        value: truncate(`${position}|${song.url}`, 100).replace(/\.\.\.$/, ''),
      }));

    await interaction.respond(choices);
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, panelId, action, argument] = interaction.customId.split(':');
    const guild = interaction.guild!;
    const player = this.playerManager.get(guild.id);

    // "Remove songs" button on the now-playing card: open a private panel for whoever clicked.
    if (panelId === 'open') {
      if (player.isQueueEmpty()) {
        await interaction.reply({content: '🤷 nothing is queued after the current song', ephemeral: true});
        return;
      }

      const id = this.panels.create({guildId: guild.id, page: 0, shown: []});
      await warmNames(guild, player.getQueue().map(song => song.requestedBy));
      await interaction.reply({...this.renderPanel(id, guild), ephemeral: true});
      return;
    }

    const panel = this.panels.get(panelId);
    if (!panel) {
      await interaction.reply({content: `🚫 ${PANEL_EXPIRED}`, ephemeral: true});
      return;
    }

    let notice = '';

    switch (action) {
      case 'page':
        panel.page = Number(argument) || 0;
        break;
      case 'pick': {
        if (!interaction.isStringSelectMenu()) {
          return;
        }

        const refs = interaction.values.map(value => panel.shown[Number(value)]).filter(Boolean);
        const positions = resolvePositions(player.getQueue(), refs);
        const titles = positions.map(position => player.getQueue()[position - 1].title);
        removePositions(player, positions);
        notice = this.removedMessage(titles);
        break;
      }

      case 'mine': {
        const queue = player.getQueue();
        const positions = queue.flatMap((song, index) => song.requestedBy === interaction.user.id ? [index + 1] : []);
        removePositions(player, positions);
        notice = this.removedMessage(positions.map(position => queue[position - 1].title));
        break;
      }

      case 'dupes': {
        const queue = player.getQueue();
        const positions = duplicatePositions(queue);
        removePositions(player, positions);
        notice = this.removedMessage(positions.map(position => queue[position - 1].title));
        break;
      }

      default:
        break;
    }

    await warmNames(guild, player.getQueue().map(song => song.requestedBy));
    await interaction.update(this.renderPanel(panelId, guild, notice));
  }

  private removedMessage(titles: string[]) {
    if (titles.length === 0) {
      return '🤷 nothing matched, so nothing was removed';
    }

    if (titles.length === 1) {
      return `:wastebasket: removed **${escapeMarkdown(truncate(titles[0], 150))}**`;
    }

    return `:wastebasket: removed ${titles.length} songs`;
  }

  private renderPanel(panelId: string, guild: Guild, notice = '') {
    const panel = this.panels.get(panelId)!;
    const player = this.playerManager.get(guild.id);
    const queue = player.getQueue();
    const pages = Math.max(1, Math.ceil(queue.length / PAGE_SIZE));
    panel.page = Math.min(Math.max(panel.page, 0), pages - 1);
    const start = panel.page * PAGE_SIZE;
    const pageSongs = queue.slice(start, start + PAGE_SIZE);
    panel.shown = pageSongs.map((song, index) => refOf(song, start + index + 1));

    const lines = pageSongs.map((song, index) => `\`${start + index + 1}.\` ${escapeMarkdown(truncate(song.title, 60))} — <@${song.requestedBy}>`);
    const embed = new EmbedBuilder()
      .setTitle('🗑️ Remove songs from the queue')
      .setDescription(queue.length === 0 ? 'The queue is empty.' : lines.join('\n').slice(0, 4000))
      .setFooter({text: `${queue.length} song${queue.length === 1 ? '' : 's'} queued · page ${panel.page + 1}/${pages} · pick songs in the menu to remove them`});

    const components: UiRow[] = [];
    if (pageSongs.length > 0) {
      components.push(selectRow(select(`${PREFIX}:${panelId}:pick`, 'Pick songs to remove (you can choose several)', pageSongs.map((song, index) => ({
        label: `${start + index + 1}. ${song.title}`,
        description: `${song.artist || 'unknown artist'} · added by ${displayName(guild, song.requestedBy)}`,
        value: String(index),
      })), {multi: true})));
    }

    components.push(buttonRow(
      button(`${PREFIX}:${panelId}:page:${panel.page - 1}:prev`, {emoji: '◀️', disabled: panel.page === 0}),
      button(`${PREFIX}:${panelId}:page:${panel.page + 1}:next`, {emoji: '▶️', disabled: panel.page >= pages - 1}),
      button(`${PREFIX}:${panelId}:mine`, {label: 'Remove my songs', emoji: '🙋', style: ButtonStyle.Danger, disabled: queue.length === 0}),
      button(`${PREFIX}:${panelId}:dupes`, {label: 'Remove duplicates', emoji: '♻️', style: ButtonStyle.Danger, disabled: queue.length === 0}),
      button(`${PREFIX}:${panelId}:page:${panel.page}:refresh`, {emoji: '🔄'}),
    ));

    return {content: notice, embeds: [embed], components, allowedMentions: {parse: []}};
  }
}
