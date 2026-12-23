import {Attachment, ChatInputCommandInteraction, MessageContextMenuCommandInteraction} from 'discord.js';
import {ContextMenuCommandBuilder, SlashCommandBuilder} from '@discordjs/builders';
import {ApplicationCommandType} from 'discord-api-types/v10';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';

const MEDIA_EXTENSION = /\.(mp3|m4a|aac|flac|wav|ogg|oga|opus|wma|aiff?|mp4|m4v|mov|webm|mkv)$/i;

// Discord leaves the type out for some formats, so fall back to the file name.
const isMedia = ({contentType, name}: Attachment) => (contentType
  ? /^(audio|video)\//.test(contentType) || MEDIA_EXTENSION.test(name ?? '')
  : MEDIA_EXTENSION.test(name ?? ''));

/** /playfile, and "Play this" when right-clicking a message that has a song file or link. */
@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('playfile')
    .setDescription('play an audio or video file from your device')
    .addAttachmentOption(option => option
      .setName('file')
      .setDescription('the file to play')
      .setRequired(true))
    .addBooleanOption(option => option
      .setName('immediate')
      .setDescription('add the file to the front of the queue'));

  public readonly messageMenu = new ContextMenuCommandBuilder()
    .setName('Play this')
    .setType(ApplicationCommandType.Message);

  public requiresVC = true;

  constructor(@inject(TYPES.Services.AddQueryToQueue) private readonly addQueryToQueue: AddQueryToQueue) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const file = interaction.options.getAttachment('file', true);
    if (!isMedia(file)) {
      throw new Error('that isn\'t an audio or video file');
    }

    await this.add(interaction, [file.url], interaction.options.getBoolean('immediate') ?? false);
  }

  public async executeMessageMenu(interaction: MessageContextMenuCommandInteraction): Promise<void> {
    const {attachments, content} = interaction.targetMessage;
    const files = [...attachments.values()].filter(isMedia).map(file => file.url);
    const link = /https?:\/\/[^\s<>]+/.exec(content)?.[0].replace(/[).,!?*_|]+$/, '');
    const sources = files.length > 0 ? files : link ? [link] : [];
    if (sources.length === 0) {
      throw new Error('that message has no song file or link in it');
    }

    await this.add(interaction, sources, false);
  }

  private async add(interaction: ChatInputCommandInteraction | MessageContextMenuCommandInteraction, sources: string[], addToFrontOfQueue: boolean) {
    await this.addQueryToQueue.addToQueue({
      interaction,
      query: sources[0],
      // One source goes through as a query, so a link to a playlist adds every song.
      ...(sources.length > 1 ? {queries: sources} : {}),
      addToFrontOfQueue,
      shuffleAdditions: false,
      shouldSplitChapters: false,
      skipCurrentTrack: false,
    });
  }
}
