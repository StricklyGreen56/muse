import {Client, Message, TextBasedChannel} from 'discord.js';
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';

type PanelPayload = Parameters<Extract<TextBasedChannel, {send: unknown}>['send']>[0];

const QUIET_MS = 4000;
const MIN_GAP_MS = 10_000;
const HIDDEN_CHECK_MS = 10_000;

/**
 * Keeps a control panel as the newest message in its channel: when other
 * messages push it up, the old panel is deleted and a fresh one is posted
 * once the channel goes quiet for a few seconds. While it's hidden (something
 * else in the channel has the controls) it is removed, and it comes back after.
 */
export default class StickyPanels {
  private readonly panels = new Map<string, string>(); // Panel message ID by channel ID, empty while hidden
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly lastRepost = new Map<string, number>();
  private readonly busy = new Set<string>();
  private loaded: Promise<void> | undefined;

  constructor(
    private readonly client: Client,
    private readonly file: string,
    private readonly buildPanel: () => PanelPayload,
    private readonly isPanel: (message: Message) => boolean,
    private readonly isHidden: (channelId: string) => boolean = () => false,
  ) {
    client.on('messageCreate', message => {
      void this.onMessage(message);
    });
    client.once('ready', () => {
      void this.load().then(() => {
        for (const [channelId, messageId] of this.panels) {
          void this.refresh(channelId, messageId);
          this.schedule(channelId, 1000);
        }
      });
    });
  }

  async register(channelId: string, messageId: string) {
    await this.load();
    const old = this.panels.get(channelId);
    this.panels.set(channelId, messageId);
    await this.save();
    if (old && old !== messageId) {
      await this.deleteMessage(channelId, old);
    }

    if (this.isHidden(channelId)) {
      this.schedule(channelId, QUIET_MS);
    }
  }

  async unregister(channelId: string) {
    await this.load();
    this.panels.delete(channelId);
    clearTimeout(this.timers.get(channelId));
    await this.save();
  }

  has(channelId: string) {
    return this.panels.has(channelId);
  }

  private async onMessage(message: Message) {
    await this.load();
    const panelId = this.panels.get(message.channelId);
    if (panelId === undefined || message.id === panelId || this.isPanel(message)) {
      return;
    }

    this.schedule(message.channelId, QUIET_MS);
  }

  private schedule(channelId: string, delay: number) {
    clearTimeout(this.timers.get(channelId));
    const sinceLast = Date.now() - (this.lastRepost.get(channelId) ?? 0);
    const wait = Math.max(delay, MIN_GAP_MS - sinceLast);
    this.timers.set(channelId, setTimeout(() => {
      void this.repost(channelId);
    }, wait));
  }

  private async repost(channelId: string) {
    if (this.busy.has(channelId)) {
      this.schedule(channelId, QUIET_MS);
      return;
    }

    const oldId = this.panels.get(channelId);
    if (oldId === undefined) {
      return;
    }

    if (this.isHidden(channelId)) {
      if (oldId) {
        this.panels.set(channelId, '');
        await this.save();
        await this.deleteMessage(channelId, oldId);
      }

      this.schedule(channelId, HIDDEN_CHECK_MS);
      return;
    }

    this.busy.add(channelId);
    try {
      const channel = await this.client.channels.fetch(channelId).catch(() => null);
      if (!channel?.isTextBased() || !('send' in channel)) {
        await this.unregister(channelId);
        return;
      }

      if (oldId && channel.lastMessageId === oldId) {
        return; // Already at the bottom
      }

      const fresh = await channel.send(this.buildPanel());
      this.lastRepost.set(channelId, Date.now());
      this.panels.set(channelId, fresh.id);
      await this.save();
      if (oldId) {
        await this.deleteMessage(channelId, oldId);
      }
    } catch (error: unknown) {
      console.error(`Sticky panel repost failed in channel ${channelId}:`, error);
    } finally {
      this.busy.delete(channelId);
    }
  }

  /** Panels posted before an update get the current look. */
  private async refresh(channelId: string, messageId: string) {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (messageId && channel?.isTextBased()) {
        await channel.messages.edit(messageId, this.buildPanel() as Parameters<typeof channel.messages.edit>[1]);
      }
    } catch {
      // Gone; the next repost replaces it.
    }
  }

  private async deleteMessage(channelId: string, messageId: string) {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (channel?.isTextBased()) {
        await channel.messages.delete(messageId);
      }
    } catch {
      // Already deleted or no access; nothing to do.
    }
  }

  private async load() {
    this.loaded ??= (async () => {
      try {
        const data = JSON.parse(await readFile(this.file, 'utf8')) as Record<string, string>;
        for (const [channelId, messageId] of Object.entries(data)) {
          this.panels.set(channelId, messageId);
        }
      } catch {
        // No saved panels yet.
      }
    })();
    return this.loaded;
  }

  private async save() {
    await mkdir(path.dirname(this.file), {recursive: true});
    const temporary = `${this.file}.tmp`;
    await writeFile(temporary, JSON.stringify(Object.fromEntries(this.panels), null, 2));
    await rename(temporary, this.file);
  }
}
