import {ButtonStyle, EmbedBuilder, escapeMarkdown} from 'discord.js';
import type Player from '../services/player.js';
import {MediaSource, STATUS} from '../services/player-types.js';
import type {ListeningSessionEntry, ListeningSessionRecord} from '../services/listening-session.js';
import {buildNowPlayingEmbed, buildQueueEmbed} from './build-embed.js';
import {truncate} from './string.js';
import {isDiscordAttachment} from './discord-attachments.js';
import {likeCount, rateButtonId} from './ratings.js';
import {moreRows} from './more-menu.js';
import {buttonIcon, songIcon} from './song-icons.js';
import {songName, spotifyMatch} from './spotify-links.js';

export const SESSION_BUTTON_PREFIX = 'muse-session:';
const MAX_DESCRIPTION_LENGTH = 4096;
const MAX_MESSAGE_EMBED_TEXT = 6000;
const MAX_MESSAGE_EMBEDS = 10;
const CONTINUED_HISTORY_TITLE = 'Session history (continued)';

export const sessionButtonId = (sessionId: string, action: string, page = 0): string => `${SESSION_BUTTON_PREFIX}${sessionId}:${action}:${page}`;

type SessionButton = {type: 2; custom_id: string; label?: string; emoji?: {id?: string; name: string}; style: 1 | 2 | 3 | 4; disabled: boolean};
type SessionRow = {type: 1; components: SessionButton[]};

const button = (session: ListeningSessionRecord, action: string, label: string, options: {page?: number; disabled?: boolean; style?: 1 | 2 | 3 | 4} = {}): SessionButton => ({
  type: 2,
  custom_id: sessionButtonId(session.id, action, options.page),
  label,
  style: options.style ?? ButtonStyle.Secondary,
  disabled: options.disabled ?? false,
});

const row = (...buttons: SessionButton[]): SessionRow => ({type: 1, components: buttons});

const panelButton = (customId: string, label: string, disabled = false): SessionButton => ({
  type: 2,
  custom_id: customId,
  label,
  style: ButtonStyle.Secondary,
  disabled,
});

type Track = {title: string; url: string; source: string | MediaSource; offset: number};

/** Display URLs are bounded independently of the original playback source. */
const trackLink = (track: Track, titleLimit = 120): string => {
  const title = escapeMarkdown(truncate(track.title.replace(/[\r\n\t]/g, ' ').trim() || 'Untitled track', titleLimit));
  let url = spotifyMatch(track)?.url ?? track.url;
  if (track.source === 'Youtube' || track.source === MediaSource.Youtube) {
    if (/^[\w-]{11}$/.test(url)) {
      url = `https://www.youtube.com/watch?v=${url}${track.offset > 0 ? `&t=${Math.floor(track.offset)}` : ''}`;
    }
  }

  if (url.length > 300 || isDiscordAttachment(url)) {
    return title;
  }

  try {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      return title;
    }

    const displayUrl = parsed.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
    return displayUrl.length <= 300 ? `[${title}](${displayUrl})` : title;
  } catch {
    return title;
  }
};

/** "Song by Artist", linked. YouTube titles that already read "Artist - Song" stay as they are. */
const songAndArtist = (track: Track & {artist: string}): string => {
  const {title, artist} = songName(track);
  // The link belongs to the original title, so work it out from that.
  const url = /\]\((.+)\)$/.exec(trackLink(track))?.[1];
  const name = escapeMarkdown(truncate(`${truncate(title, 120)}${artist ? ` by ${truncate(artist, 60)}` : ''}`, 190));
  return url ? `[${name}](${url})` : name;
};

const startedLine = (entry: ListeningSessionEntry): string => `${songIcon(entry)} Started playing **${songAndArtist(entry)}**`;

const lineEmbed = (description: string) => new EmbedBuilder().setColor(0x2b2d31).setDescription(truncate(description, MAX_DESCRIPTION_LENGTH));

/** What a song's card shrinks to once the next song has its own. */
export const buildStartedLines = (entries: ListeningSessionEntry[]) => message(lineEmbed(entries.slice(-10).map(startedLine).join('\n')), []);

/** "Added to the queue" replies, once the card has moved off them. */
export const buildReceiptLine = (content: string) => message(lineEmbed(content), []);

const entryLine = (entry: ListeningSessionEntry, index: number): string => {
  const labels: Record<ListeningSessionEntry['status'], string> = {
    playing: 'Playing', completed: 'Played', skipped: 'Skipped', stopped: 'Stopped',
    disconnected: 'Disconnected', interrupted: 'Interrupted',
  };
  return `${index + 1}. ${trackLink(entry)} — ${labels[entry.status]}`;
};

export type SessionMessagePayload = {
  content: string;
  embeds: EmbedBuilder[];
  components: SessionRow[];
  allowedMentions: {parse: never[]};
};

const message = (embed: EmbedBuilder, components: SessionRow[]): SessionMessagePayload => ({
  content: '', embeds: [embed], components, allowedMentions: {parse: []},
});

const embedTextLength = (embed: EmbedBuilder): number => {
  const {title = '', description = '', footer, author, fields = []} = embed.data;
  return title.length + description.length + (footer?.text.length ?? 0) + (author?.name.length ?? 0)
    + fields.reduce((total, field) => total + field.name.length + field.value.length, 0);
};

const historyEmbed = (title: string) => new EmbedBuilder().setColor(0x365c65).setTitle(title);

/** Fill the current message before adding another, keeping each entry intact. */
const appendHistory = (messages: SessionMessagePayload[], session: ListeningSessionRecord): SessionMessagePayload[] => {
  const lines = session.entries.length > 0 ? session.entries.map(entryLine) : ['No tracks played.'];
  for (const line of lines) {
    let current = messages[messages.length - 1];
    let embed = current.embeds[current.embeds.length - 1];
    const description = embed.data.description ?? '';
    const addition = description ? `\n${line}` : line;
    const messageLength = current.embeds.reduce((length, item) => length + embedTextLength(item), 0);
    if (description.length + addition.length <= MAX_DESCRIPTION_LENGTH && messageLength + addition.length <= MAX_MESSAGE_EMBED_TEXT) {
      embed.setDescription(description + addition);
      continue;
    }

    embed = historyEmbed(CONTINUED_HISTORY_TITLE);
    if (current.embeds.length >= MAX_MESSAGE_EMBEDS || messageLength + embedTextLength(embed) + line.length > MAX_MESSAGE_EMBED_TEXT) {
      current = message(embed, []);
      messages.push(current);
    } else {
      current.embeds.push(embed);
    }

    embed.setDescription(line);
  }

  return messages;
};

/** The last song plus one small line. The full list is a button away, only for whoever asks. */
const buildRecap = (session: ListeningSessionRecord): SessionMessagePayload => {
  const count = session.entries.length;
  const last = session.entries[count - 1];
  const state = session.endedAt ? 'Session over' : 'Queue finished';
  return message(
    lineEmbed(last ? startedLine(last) : 'No songs played.').setFooter({text: `${state} · ${count} song${count === 1 ? '' : 's'}`}),
    count > 0 ? [row(button(session, 'history', 'Songs played'))] : [],
  );
};

const iconButton = (session: ListeningSessionRecord, action: 'previous' | 'pause' | 'play' | 'next', options: {disabled?: boolean; style?: 1 | 2} = {}): SessionButton => {
  const {label, ...rest} = button(session, action === 'play' ? 'resume' : action, '', options);
  return {...rest, emoji: buttonIcon(action)};
};

/** 👍 and 👎 for the song on the card. The number says how many people like it. */
const rateButton = (player: Player, value: 'up' | 'down'): SessionButton => {
  const song = player.getCurrent()!;
  const count = value === 'up' ? likeCount(player.guildId, song) : 0;
  return {
    type: 2, custom_id: rateButtonId(value, song), ...(count > 0 ? {label: String(count)} : {}),
    emoji: buttonIcon(value === 'up' ? 'like' : 'dislike'), style: ButtonStyle.Secondary, disabled: song.isLive,
  };
};

/** One small card with the few controls everyone needs; the rest is under More. */
export const buildSessionMessages = (session: ListeningSessionRecord, player?: Player): SessionMessagePayload[] => {
  if (session.endedAt || !player?.getCurrent()) {
    return [buildRecap(session)];
  }

  return [message(buildNowPlayingEmbed(player), [
    row(
      iconButton(session, 'previous', {disabled: !player.canGoBack()}),
      iconButton(session, player.status === STATUS.PAUSED ? 'play' : 'pause', {style: ButtonStyle.Primary}),
      iconButton(session, 'next', {disabled: !player.canGoForward(1)}),
      rateButton(player, 'up'),
      rateButton(player, 'down'),
    ),
    row(panelButton('pnl:play', 'Add song'), button(session, 'more', 'More')),
  ])];
};

export const buildSessionMessage = (session: ListeningSessionRecord, player?: Player): SessionMessagePayload => buildSessionMessages(session, player)[0];

const pagination = (session: ListeningSessionRecord, action: string, page: number, pages: number) => row(
  button(session, action, 'Previous page', {page: page - 1, disabled: page === 0}),
  button(session, action, 'Next page', {page: page + 1, disabled: page + 1 >= pages}),
);

export const buildHistoryMessages = (session: ListeningSessionRecord): SessionMessagePayload[] => appendHistory([
  message(historyEmbed('Session history'), []),
], session);

export const buildQueueMessage = (session: ListeningSessionRecord, player: Player, requestedPage = 0, pageSize = 10) => {
  const pages = Math.max(1, Math.ceil(player.queueSize() / pageSize));
  const page = Math.max(0, Math.min(requestedPage, pages - 1));
  const embed = buildQueueEmbed(player, page + 1, pageSize);
  return message(embed, pages > 1 ? [pagination(session, 'queue', page, pages)] : []);
};

/** Everything that isn't on the card, only for whoever pressed More. */
export const buildMoreMessage = (session: ListeningSessionRecord, player: Player) => {
  const isLive = player.getCurrent()?.isLive ?? true;
  return message(lineEmbed('Only you can see this.'), [
    row(
      panelButton('lyr:open', 'Lyrics', isLive),
      panelButton('vote:skip', 'Vote skip'),
      panelButton('swap:open', 'Wrong version?', isLive),
      panelButton('pl:save:current', 'Save song'),
    ),
    row(
      button(session, 'queue', 'Queue'),
      button(session, 'shuffle', 'Shuffle', {disabled: player.isQueueEmpty()}),
      panelButton('rm:open:panel', 'Remove songs', player.isQueueEmpty()),
      button(session, 'backward', '−10s', {disabled: isLive}),
      button(session, 'forward', '+10s', {disabled: isLive}),
    ),
    ...moreRows() as SessionRow[],
  ]);
};
