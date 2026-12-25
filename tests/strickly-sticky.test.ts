import {EventEmitter} from 'node:events';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {describe, expect, it, vi} from 'vitest';
import StickyPanels from '../src/services/sticky-panels.js';

const makeWorld = () => {
  const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
  let nextId = 100;
  const messages: string[] = [];
  const deleted: string[] = [];
  const channel = {
    id: 'c1',
    isTextBased: () => true,
    get lastMessageId() { return messages.at(-1); },
    send: vi.fn(async () => { const id = String(nextId++); messages.push(id); return {id}; }),
    messages: {delete: vi.fn(async (id: string) => { deleted.push(id); const i = messages.indexOf(id); if (i >= 0) messages.splice(i, 1); })},
  };
  client.user = {id: 'bot'};
  client.channels = {fetch: async () => channel};
  const chat = (id: string) => { messages.push(id); client.emit('messageCreate', {id, channelId: 'c1', author: {id: 'u1'}, embeds: []}); };
  return {client, channel, messages, deleted, chat};
};

describe('sticky panels', () => {
  it('reposts once after chat goes quiet, deletes the old one, and ignores itself', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'sticky-')), 'sticky.json');
    const w = makeWorld();
    const isPanel = (m: {author: {id: string}; embeds: Array<{title?: string}>}) => m.author.id === 'bot' && m.embeds[0]?.title === 'P';
    const sticky = new StickyPanels(w.client as never, file, () => ({content: 'panel'}), isPanel as never);
    w.messages.push('1');
    await sticky.register('c1', '1');

    w.chat('2'); w.chat('3'); w.chat('4');
    await vi.advanceTimersByTimeAsync(3000);
    expect(w.channel.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(w.deleted).toEqual(['1']));
    expect(w.channel.send).toHaveBeenCalledTimes(1);
    expect(w.messages.at(-1)).toBe('100');

    // its own repost doesn't trigger another one
    w.client.emit('messageCreate', {id: '100', channelId: 'c1', author: {id: 'bot'}, embeds: [{title: 'P'}]});
    await vi.advanceTimersByTimeAsync(20_000);
    expect(w.channel.send).toHaveBeenCalledTimes(1);

    // other channels are ignored
    w.client.emit('messageCreate', {id: '9', channelId: 'other', author: {id: 'u1'}, embeds: []});
    await vi.advanceTimersByTimeAsync(20_000);
    expect(w.channel.send).toHaveBeenCalledTimes(1);

    // survives a restart: a new instance loads the saved panel id
    const w2 = makeWorld();
    w2.messages.push('100', '101');
    const sticky2 = new StickyPanels(w2.client as never, file, () => ({content: 'panel'}), isPanel as never);
    w2.client.emit('ready');
    await vi.waitFor(() => expect(w2.deleted).toEqual(['100']), {timeout: 5000});
    expect(w2.channel.send).toHaveBeenCalledTimes(1);
    expect(sticky2.has('c1')).toBe(true);

    // unregister stops it
    await sticky2.unregister('c1');
    w2.chat('200');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(w2.channel.send).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('does nothing when the panel is already the newest message', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'sticky-')), 'sticky.json');
    const w = makeWorld();
    const sticky = new StickyPanels(w.client as never, file, () => ({content: 'panel'}), (() => false) as never);
    w.messages.push('1');
    await sticky.register('c1', '1');
    w.client.emit('messageCreate', {id: '2', channelId: 'c1', author: {id: 'u1'}, embeds: []}); // e.g. deleted/ephemeral, never landed
    await vi.advanceTimersByTimeAsync(20_000);
    expect(w.channel.send).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('steps aside while the player card is up, comes back after, and refreshes old panels on start', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'sticky-')), 'sticky.json');
    const w = makeWorld();
    let isMusicOn = false;
    const sticky = new StickyPanels(w.client as never, file, () => ({content: 'panel'}), (() => false) as never, () => isMusicOn);
    w.messages.push('1');
    await sticky.register('c1', '1');
    isMusicOn = true;
    w.chat('2'); // The player card
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(w.deleted).toEqual(['1']));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(sticky.has('c1')).toBe(true);
    isMusicOn = false;
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      expect(w.channel.send).toHaveBeenCalledOnce();
    });
    expect(w.messages.at(-1)).toBe('100');
    expect(w.deleted).toEqual(['1']);
    await vi.waitFor(() => expect(readFileSync(file, 'utf8')).toContain('100'));

    const after = makeWorld();
    const edit = vi.fn(async () => undefined);
    Object.assign(after.channel.messages, {edit});
    after.messages.push('100');
    new StickyPanels(after.client as never, file, () => ({content: 'new look'}), (() => false) as never); // eslint-disable-line no-new
    after.client.emit('ready');
    await vi.waitFor(() => expect(edit).toHaveBeenCalledWith('100', {content: 'new look'}));
    vi.useRealTimers();
  });
});
