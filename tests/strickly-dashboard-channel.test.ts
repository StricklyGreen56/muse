import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {describe, expect, it, vi} from 'vitest';

vi.mock('../src/utils/db.js', () => ({prisma: {listeningSession: {findFirst: async () => ({channelId: 'last-session'})}}}));
vi.mock('../src/inversify.config.js', () => ({default: {}}));

const {default: AddQueryToQueue} = await import('../src/services/add-query-to-queue.js');

const textChannel = (id: string, canPost = true) => ({id, isTextBased: () => true, permissionsFor: () => ({has: () => canPost})});

describe('where dashboard adds are announced', () => {
  it('prefers the playing song, then the sticky panel, then the last session, and never general first', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'chan-'));
    writeFileSync(path.join(dataDir, 'sticky-panels.json'), JSON.stringify({'bot-commands': 'm1', 'other-server-channel': 'm2'}));
    const channels = new Map([
      ['general', textChannel('general')],
      ['bot-commands', textChannel('bot-commands')],
      ['last-session', textChannel('last-session')],
      ['no-perms', textChannel('no-perms', false)],
    ]);
    const guild = {id: 'g', members: {me: {}}, systemChannel: channels.get('general'), channels: {cache: Object.assign(channels, {find: (fn: (c: unknown) => boolean) => [...channels.values()].find(fn)})}};
    const service = Object.create(AddQueryToQueue.prototype) as Record<string, any>;
    service.config = {DATA_DIR: dataDir};

    const pick = async (playing?: string) => service.dashboardChannel(guild, [playing, undefined, ...await service.panelChannelIds(guild), await service.lastSessionChannelId(guild)]).id;
    expect(await pick('last-session')).toBe('last-session');
    expect(await pick()).toBe('bot-commands');
    expect(await pick('no-perms')).toBe('bot-commands');

    writeFileSync(path.join(dataDir, 'sticky-panels.json'), '{}');
    expect(await pick()).toBe('last-session');
  });
});
