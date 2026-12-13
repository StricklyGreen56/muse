import {describe, expect, it, vi} from 'vitest';

// A tiny in-memory stand-in for the two Prisma tables playlists use.
const db = vi.hoisted(() => {
  type Song = Record<string, any> & {id: string; playlistId: string; position: number; query: string};
  const playlists: Array<Record<string, any>> = [];
  const songs: Song[] = [];
  const withSongs = (p: Record<string, any>) => ({...p, songs: songs.filter(s => s.playlistId === p.id).sort((a, b) => a.position - b.position)});
  const matches = (p: Record<string, any>, where: Record<string, any>) => (!where.guildId || p.guildId === where.guildId)
    && (!where.OR || where.OR.some((c: Record<string, any>) => Object.entries(c).every(([k, v]) => p[k] === v)))
    && (!where.id || p.id === where.id);
  const prisma = {
    playlist: {
      findMany: async ({where, include}: any) => playlists.filter(p => matches(p, where)).sort((a, b) => b.updatedAt - a.updatedAt)
        .map(p => include?._count ? {...p, _count: {songs: songs.filter(s => s.playlistId === p.id).length}} : p),
      findFirst: async ({where}: any) => {
        const p = playlists.find(item => matches(item, where));
        return p ? withSongs(p) : null;
      },
      findUnique: async ({where}: any) => {
        const p = playlists.find(item => item.id === where.id);
        return p ? withSongs(p) : null;
      },
      count: async ({where}: any) => playlists.filter(p => matches(p, where)).length,
      create: async ({data}: any) => {
        const {songs: nested, ...rest} = data;
        playlists.push({...rest, createdAt: new Date(), updatedAt: Date.now()});
        for (const s of nested?.create ?? []) songs.push({...s, playlistId: rest.id});
      },
      update: async ({where, data}: any) => {
        const p = playlists.find(item => item.id === where.id)!;
        Object.assign(p, data, {updatedAt: Date.now()});
      },
      delete: async ({where}: any) => {
        playlists.splice(playlists.findIndex(p => p.id === where.id), 1);
        for (let i = songs.length - 1; i >= 0; i--) if (songs[i].playlistId === where.id) songs.splice(i, 1);
      },
    },
    playlistSong: {
      findMany: async ({where}: any) => songs.filter(s => s.playlistId === where.playlistId),
      create: async ({data}: any) => {
        songs.push(data);
      },
      deleteMany: async ({where}: any) => {
        const before = songs.length;
        for (let i = songs.length - 1; i >= 0; i--) if (songs[i].playlistId === where.playlistId && where.id.in.includes(songs[i].id)) songs.splice(i, 1);
        return {count: before - songs.length};
      },
    },
    $transaction: async (ops: Array<Promise<unknown>>) => Promise.all(ops),
  };
  return {prisma, playlists, songs};
});

vi.mock('../src/utils/db.js', () => ({prisma: db.prisma}));
vi.mock('../src/inversify.config.js', () => ({default: {}}));

const {default: Playlist} = await import('../src/commands/playlist.js');
const {canEditPlaylist, createPlaylist, addSongs, importPlaylist} = await import('../src/utils/playlists.js');

const song = (url: string, title: string) => ({title, artist: 'Artist', url, offset: 0, length: 200, source: 0, thumbnailUrl: null, requestedBy: 'u1', isLive: false});
const current = song('aaaaaaaaaaa', 'Lust');
const queue = [song('bbbbbbbbbbb', 'Sleepyhead'), song('ccccccccccc', 'Spectrum')];
const player = {getCurrent: () => current, getQueue: () => queue};
const member = (id: string, admin = false) => ({id, permissions: {has: () => admin}});
const guild = {id: 'g1', members: {cache: new Map()}, channels: {cache: new Map()}, client: {}};
const addToQueue = vi.fn(async () => undefined);

type Payload = {content: string; embeds: Array<{data: {title?: string; description?: string}}>; components: Array<{components: Array<{custom_id: string; label?: string; options?: Array<{label: string}>}>}>};

const click = (customId: string, who = member('u1'), values: string[] = []) => {
  let payload: Payload | undefined;
  let modal: any;
  const interaction = {
    guild, member: who, user: {id: who.id}, customId, values,
    isStringSelectMenu: () => values.length > 0,
    deferReply: async () => undefined, deferUpdate: async () => undefined,
    editReply: async (p: Payload) => { payload = p; }, reply: async (p: Payload) => { payload = p; },
    showModal: async (m: unknown) => { modal = m; },
  };
  return {interaction, get: () => payload!, modal: () => modal};
};

const submitModal = async (command: any, customId: string, name: string, who = member('u1')) => {
  let payload: Payload | undefined;
  await command.handleModalSubmit({
    guild, member: who, customId, fields: {getTextInputValue: () => name},
    isFromMessage: () => true, deferUpdate: async () => undefined, editReply: async (p: Payload) => { payload = p; },
  });
  return payload!;
};

const ids = (p: Payload) => {
  const all = p.components.flatMap(r => r.components.map(c => c.custom_id));
  expect(new Set(all).size).toBe(all.length);
  expect(p.components.length).toBeLessThanOrEqual(5);
  return all;
};

describe('playlists', () => {
  const command = new Playlist({addToQueue} as never, {get: () => player} as never, {} as never);

  it('makes a playlist from the save-song button, saves into it, and skips duplicates', async () => {
    const save = click('pl:save:current');
    await command.handleComponentInteraction(save.interaction as never);
    let p = save.get();
    expect(p.embeds[0].data.description).toContain('Lust');
    const newId = ids(p).find(id => id.endsWith(':new'))!;
    const opened = click(newId);
    await command.handleComponentInteraction(opened.interaction as never);
    expect(opened.modal().custom_id).toMatch(/^pl:\w+:modal:new$/);
    p = await submitModal(command, opened.modal().custom_id, '  Raid   Night ');
    expect(p.content).toContain('Made **Raid Night** with 1 song');
    expect(db.songs.map(s => s.query)).toEqual(['https://www.youtube.com/watch?v=aaaaaaaaaaa']);

    // the save panel again: pick Raid Night -> already there
    const again = click('pl:save:current');
    await command.handleComponentInteraction(again.interaction as never);
    const pick = ids(again.get()).find(id => id.endsWith(':pick'))!;
    const picked = click(pick, member('u2'), ['0']);
    await command.handleComponentInteraction(picked.interaction as never);
    expect(picked.get().content).toContain('already');
  });

  it('saves the whole queue as a new playlist, rejects duplicate names', async () => {
    const list = click('pl:open:list');
    await command.handleComponentInteraction(list.interaction as never);
    const newQueue = ids(list.get()).find(id => id.endsWith(':newqueue'))!;
    const opened = click(newQueue);
    await command.handleComponentInteraction(opened.interaction as never);
    const p = await submitModal(command, opened.modal().custom_id, 'Whole Night');
    expect(p.content).toContain('3 songs');
    await expect(createPlaylist('g1', 'raid night', 'u3')).rejects.toThrow('already exists');
  });

  it('opens, plays, shuffles and plays next', async () => {
    const list = click('pl:open:list');
    await command.handleComponentInteraction(list.interaction as never);
    const openId = ids(list.get()).find(id => id.endsWith(':open'))!;
    const index = list.get().components[0].components[0].options!.findIndex(o => o.label === 'Whole Night');
    const detail = click(openId, member('u1'), [String(index)]);
    await command.handleComponentInteraction(detail.interaction as never);
    const d = detail.get();
    expect(d.embeds[0].data.title).toBe('🎵 Whole Night');
    const detailIds = ids(d);
    const {Collection, ChannelType} = await import('discord.js');
    guild.channels.cache = new Collection([['vc', {type: ChannelType.GuildVoice, members: new Collection([['u1', {id: 'u1', user: {bot: false}}]])}]]) as never;
    for (const action of ['play', 'shuffle', 'next']) {
      const c = click(detailIds.find(id => id.endsWith(`:${action}`) && !id.includes(':page:'))!);
      // eslint-disable-next-line no-await-in-loop
      await command.handleComponentInteraction(c.interaction as never);
    }

    expect(addToQueue).toHaveBeenCalledTimes(3);
    const calls = addToQueue.mock.calls.map(([args]) => args as {queries: string[]; addToFrontOfQueue: boolean});
    expect(calls[0].queries).toEqual(['https://www.youtube.com/watch?v=aaaaaaaaaaa', 'https://www.youtube.com/watch?v=bbbbbbbbbbb', 'https://www.youtube.com/watch?v=ccccccccccc']);
    expect([...calls[1].queries].sort()).toEqual([...calls[0].queries].sort());
    expect(calls.map(c => c.addToFrontOfQueue)).toEqual([false, false, true]);

    // someone not in voice is told so, nothing is queued
    await expect(command.handleComponentInteraction(click(detailIds.find(id => id.endsWith(':play'))!, member('u9')).interaction as never)).rejects.toThrow('voice channel');
    expect(addToQueue).toHaveBeenCalledTimes(3);
  });

  it('lets anyone add but only the maker or a manager remove, rename or delete', async () => {
    const raid = db.playlists.find(p => p.name === 'Raid Night')!;
    expect(canEditPlaylist(member('u1') as never, raid as never)).toBe(true);
    expect(canEditPlaylist(member('u2') as never, raid as never)).toBe(false);
    expect(canEditPlaylist(member('u2', true) as never, raid as never)).toBe(true);
    expect((await addSongs(raid.id, [{title: 'New', artist: 'A', query: 'q-new', source: 'Youtube', length: 1}], 'u2')).added).toBe(1);

    const detailId = (command as any).panels.create({kind: 'detail', guildId: 'g1', playlistId: raid.id, page: 0, shownSongIds: [], confirmDelete: false});
    // friend (not maker) sees no remove/rename/delete controls
    const asFriend = await (command as any).render(detailId, guild, member('u2'));
    expect(ids(asFriend).some((id: string) => id.endsWith(':remove') || id.endsWith(':delete'))).toBe(false);
    const asMaker = await (command as any).render(detailId, guild, member('u1'));
    const makerIds = ids(asMaker);

    // remove one song
    const remove = click(makerIds.find((id: string) => id.endsWith(':remove'))!, member('u1'), ['1']);
    await command.handleComponentInteraction(remove.interaction as never);
    expect(remove.get().content).toContain('Removed 1 song');
    expect(db.songs.filter(s => s.playlistId === raid.id).map(s => s.title)).toEqual(['Lust']);

    // a friend forging the delete button is refused
    await expect(command.handleComponentInteraction(click(makerIds.find((id: string) => id.endsWith(':delete'))!, member('u2')).interaction as never)).rejects.toThrow('only the person');

    // delete needs two clicks
    const del1 = click(makerIds.find((id: string) => id.endsWith(':delete'))!);
    await command.handleComponentInteraction(del1.interaction as never);
    expect(del1.get().content).toContain('Confirm delete');
    expect(db.playlists.some(p => p.id === raid.id)).toBe(true);
    const del2 = click(ids(del1.get()).find((id: string) => id.endsWith(':delete'))!);
    await command.handleComponentInteraction(del2.interaction as never);
    expect(del2.get().content).toContain('Deleted **Raid Night**');
    expect(db.playlists.some(p => p.id === raid.id)).toBe(false);
    expect(db.songs.some(s => s.playlistId === raid.id)).toBe(false);
  });
});

describe('importing', () => {
  const meta = (url: string, title: string) => ({title, artist: 'A', url, offset: 0, length: 100, source: 0, thumbnailUrl: null, isLive: false, playlist: {title: 'Chill Sundays', source: 'x'}});

  it('saves a linked playlist under its own name, numbering clashes', async () => {
    const getSongs = vi.fn(async () => [[meta('ddddddddddd', 'One'), meta('eeeeeeeeeee', 'Two')], '1 song couldn\'t be found'] as [any[], string]);
    const first = await importPlaylist({guildId: 'g1', userId: 'u5', link: 'https://open.spotify.com/playlist/abc', getSongs});
    expect(first.playlist.name).toBe('Chill Sundays');
    expect(first.playlist.songs.map(s => s.query)).toEqual(['https://www.youtube.com/watch?v=ddddddddddd', 'https://www.youtube.com/watch?v=eeeeeeeeeee']);
    expect(first.note).toContain("couldn't be found");
    const second = await importPlaylist({guildId: 'g1', userId: 'u5', link: 'https://open.spotify.com/playlist/abc', getSongs});
    expect(second.playlist.name).toBe('Chill Sundays (2)');
    const named = await importPlaylist({guildId: 'g1', userId: 'u5', link: 'https://youtube.com/playlist?list=x', name: 'Gym', getSongs});
    expect(named.playlist.name).toBe('Gym');
  });

  it('rejects things that aren\'t links and empty playlists', async () => {
    await expect(importPlaylist({guildId: 'g1', userId: 'u5', link: 'my playlist', getSongs: async () => [[], '']})).rejects.toThrow('paste a Spotify');
    await expect(importPlaylist({guildId: 'g1', userId: 'u5', link: 'https://open.spotify.com/playlist/private', getSongs: async () => [[], '']})).rejects.toThrow('public');
  });
});
