import {describe, expect, it, vi} from 'vitest';

const now = Date.now();
const entries = Array.from({length: 35}, (_, i) => ({
  title: `Song ${i}`, artist: 'Artist', url: `vid${String(i).padStart(8, '0')}`, source: 'Youtube', length: 180,
  requestedBy: 'u1', startedAt: new Date(now - i * 60_000), endedAt: new Date(now - i * 60_000 + 100_000),
  status: i % 5 === 0 ? 'skipped' : 'completed', sessionId: `s${i % 3}`,
}));
const sessions = Array.from({length: 23}, (_, i) => ({
  id: `s${i}`, startedAt: new Date(now - i * 3_600_000), endedAt: new Date(now - i * 3_600_000 + 1_800_000),
  entries: entries.slice(0, 4).map(e => ({title: e.title, url: e.url, source: e.source, requestedBy: e.requestedBy})),
}));

vi.mock('../src/utils/db.js', () => ({prisma: {
  listeningSessionEntry: {findMany: async () => entries},
  listeningSession: {findMany: async () => sessions},
}}));
vi.mock('../src/utils/get-guild-settings.js', () => ({getGuildSettings: async () => ({playlistLimit: 50})}));
vi.mock('../src/inversify.config.js', () => ({default: {}}));

const {default: History} = await import('../src/commands/history.js');
const {default: Remove} = await import('../src/commands/remove.js');

type Payload = {components: Array<{components: Array<{custom_id: string; type: number; options?: unknown[]}>}>};

const checkPayload = (payload: Payload) => {
  const ids = payload.components.flatMap(row => row.components.map(c => c.custom_id));
  expect(new Set(ids).size, `duplicate ids: ${ids.join(', ')}`).toBe(ids.length);
  expect(payload.components.length).toBeLessThanOrEqual(5);
  for (const row of payload.components) {
    expect(row.components.length).toBeLessThanOrEqual(5);
    for (const c of row.components) {
      expect(c.custom_id.length).toBeLessThanOrEqual(100);
      if (c.options) {
        expect(c.options.length).toBeGreaterThan(0);
        expect(c.options.length).toBeLessThanOrEqual(25);
      }
    }
  }

  return ids;
};

const guild = {id: 'g1', name: 'Guild', members: {cache: new Map()}};

const slash = (subcommand: string) => {
  let payload: Payload | undefined;
  const interaction = {
    guild,
    options: {getUser: () => null, getBoolean: () => null, getString: () => null, getSubcommand: () => subcommand},
    deferReply: async () => undefined,
    editReply: async (p: Payload) => { payload = p; },
  };
  return {interaction, get: () => payload!};
};

const click = (customId: string, values: string[] = []) => {
  let payload: Payload | undefined;
  const interaction = {
    guild, customId, user: {id: 'u1'},
    isStringSelectMenu: () => values.length > 0, values,
    deferUpdate: async () => undefined, deferReply: async () => undefined,
    editReply: async (p: Payload) => { payload = p; }, reply: async (p: Payload) => { payload = p; }, update: async (p: Payload) => { payload = p; },
  };
  return {interaction, get: () => payload!};
};

describe('history panels', () => {
  it('never repeats component ids on any page or view', async () => {
    const history = new History({} as never);
    for (const sub of ['songs', 'sessions', 'stats']) {
      const s = slash(sub);
      await history.execute(s.interaction as never);
      let ids = checkPayload(s.get());
      // walk: next, last, prev, first
      for (const suffix of [':next', ':last', ':prev', ':first']) {
        const id = ids.find(i => i.endsWith(suffix));
        if (!id) continue;
        const c = click(id);
        await history.handleComponentInteraction(c.interaction as never);
        ids = checkPayload(c.get());
      }
    }

    // card buttons, session view, stats -> browse
    for (const id of ['hist:open:songs', 'hist:open:stats']) {
      const c = click(id);
      await history.handleComponentInteraction(c.interaction as never);
      const ids = checkPayload(c.get());
      const more = ids.find(i => i.endsWith(':sessions'));
      const c2 = click(more!);
      await history.handleComponentInteraction(c2.interaction as never);
      const sessionIds = checkPayload(c2.get());
      const open = sessionIds.find(i => i.endsWith(':open'))!;
      const c3 = click(open, ['0']);
      await history.handleComponentInteraction(c3.interaction as never);
      const sessionView = checkPayload(c3.get());
      expect(sessionView.some(i => i.endsWith(':back'))).toBe(true);
      expect(sessionView.some(i => i.endsWith(':qorder'))).toBe(true);
    }
  });
});

describe('remove panel', () => {
  it('never repeats component ids', async () => {
    const queue = Array.from({length: 60}, (_, i) => ({title: `Q${i}`, artist: 'A', url: `q${i}`, offset: 0, requestedBy: 'u1'}));
    const player = {getQueue: () => queue, isQueueEmpty: () => false, removeFromQueue: () => undefined};
    const remove = new Remove({get: () => player} as never);
    const c = click('rm:open:panel');
    await remove.handleComponentInteraction(c.interaction as never);
    let ids = checkPayload(c.get());
    for (const suffix of [':next', ':next', ':prev']) {
      const c2 = click(ids.find(i => i.endsWith(suffix))!);
      await remove.handleComponentInteraction(c2.interaction as never);
      ids = checkPayload(c2.get());
    }
  });
});

describe('control panel', () => {
  it('has unique stateless buttons that route to real handlers', async () => {
    const {buildControlPanel} = await import('../src/commands/panel.js');
    const ids = checkPayload(buildControlPanel() as never);
    expect(ids).toEqual(['pnl:play', 'pl:open:list', 'radio:open', 'hist:open:songs', 'pnl:more']);
    const {default: Panel} = await import('../src/commands/panel.js');
    const more = click('pnl:more');
    await new Panel({} as never, {} as never).handleComponentInteraction(more.interaction as never);
    expect(more.get()).toMatchObject({ephemeral: true});
    expect(checkPayload(more.get())).toEqual(['pl:open:list', 'radio:open', 'fx:open', 'blend:open', 'quiz:open', 'hist:open:songs', 'hist:open:sessions', 'hist:open:stats', 'wrap:open:server']);
    const history = new History({} as never);
    const c = click('hist:open:sessions');
    await history.handleComponentInteraction(c.interaction as never);
    expect(checkPayload(c.get()).some(id => id.endsWith(':open'))).toBe(true);
  });

  it('opens a modal and queues what was typed', async () => {
    const {default: Panel} = await import('../src/commands/panel.js');
    const addToQueue = vi.fn(async () => undefined);
    const panel = new Panel({addToQueue} as never, {get: () => ({getCurrent: () => null})} as never);
    const showModal = vi.fn(async () => undefined);
    await panel.handleComponentInteraction({customId: 'pnl:play', showModal, guild} as never);
    expect(showModal).toHaveBeenCalledWith(expect.objectContaining({custom_id: 'pnl:playmodal'}));

    const reply = vi.fn(async () => undefined);
    const {Collection} = await import('discord.js');
    const voiceChannel = {type: 2, members: new Collection([['u1', {id: 'u1'}]])};
    const voiceGuild = {...guild, channels: {cache: new Collection([['vc', voiceChannel]])}};
    await panel.handleModalSubmit({
      customId: 'pnl:playmodal', fields: {getTextInputValue: () => '  lust lil skies '},
      member: {}, user: {id: 'u1'}, guild: voiceGuild, reply,
    } as never);
    expect(addToQueue).toHaveBeenCalledWith(expect.objectContaining({query: 'lust lil skies', addToFrontOfQueue: false}));

    const notInVoice = {...guild, channels: {cache: new Collection()}};
    await panel.handleModalSubmit({
      customId: 'pnl:playmodal', fields: {getTextInputValue: () => 'x'},
      member: {}, user: {id: 'u2'}, guild: notInVoice, reply,
    } as never);
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({content: '🚫 ope: gotta be in a voice channel'}));
  });
});

describe('wrapped panel', () => {
  it('opens from the panel button and steps through every slide', async () => {
    const {default: Wrapped} = await import('../src/commands/wrapped.js');
    const wrapped = new Wrapped();
    const c = click('wrap:open:server');
    await wrapped.handleComponentInteraction(c.interaction as never);
    let payload = c.get() as Payload & {embeds: unknown[]};
    let ids = checkPayload(payload);
    expect(payload.embeds.length).toBe(1);
    const seen = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const next = ids.find(id => id.endsWith(':next'))!;
      const c2 = click(next);
      await wrapped.handleComponentInteraction(c2.interaction as never);
      payload = c2.get() as Payload & {embeds: Array<{toJSON?: () => {title: string}; data?: {title: string}}>};
      ids = checkPayload(payload);
      const embed = payload.embeds[0] as {data: {title: string; description: string}};
      expect(embed.data.description.length).toBeLessThanOrEqual(4096);
      seen.add(embed.data.title);
    }

    expect(seen.size).toBeGreaterThanOrEqual(6);
  });
});
