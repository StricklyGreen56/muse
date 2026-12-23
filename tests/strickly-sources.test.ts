import 'reflect-metadata';
import {Collection} from 'discord.js';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import PlayFile from '../src/commands/play-file.js';
import {isDiscordAttachment, plainAttachmentUrl, signedAttachmentUrl} from '../src/utils/discord-attachments.js';
import {assertPublicUrl} from '../src/utils/public-url.js';
import {commandDefinitions} from '../src/utils/command-definitions.js';

const sign = (url: string, hours: number) => `${url}?ex=${Math.floor((Date.now() / 1000) + (hours * 3600)).toString(16)}&is=1&hm=abc`;
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Discord attachment links', () => {
  it('recognizes only attachments, and strips the expiring signature', () => {
    expect(isDiscordAttachment('https://cdn.discordapp.com/avatars/1/2.png')).toBe(false);
    expect(isDiscordAttachment('https://evil.com/attachments/1/2/a.mp3')).toBe(false);
    expect(plainAttachmentUrl('https://media.discordapp.net/attachments/1/2/a.mp3?ex=1&hm=2')).toBe('https://cdn.discordapp.com/attachments/1/2/a.mp3');
    expect(plainAttachmentUrl('https://files.example/a.mp3?x=1')).toBe('https://files.example/a.mp3?x=1');
  });

  it('reuses a valid signature and asks Discord for a new one once it expires', async () => {
    const plain = 'https://cdn.discordapp.com/attachments/1/2/reuse.mp3';
    const signed = sign(plain, 24);
    await expect(signedAttachmentUrl(signed)).resolves.toBe(signed);
    await expect(signedAttachmentUrl(plain)).resolves.toBe(signed);
    expect(fetchMock).not.toHaveBeenCalled();

    const old = 'https://cdn.discordapp.com/attachments/1/2/old.mp3';
    const fresh = sign(old, 24);
    fetchMock.mockResolvedValue({ok: true, json: async () => ({refreshed_urls: [{original: old, refreshed: fresh}]})});
    await expect(signedAttachmentUrl(sign(old, -1))).resolves.toBe(fresh);
    await expect(signedAttachmentUrl(old)).resolves.toBe(fresh);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({attachment_urls: [old]});
  });

  it('fails clearly when Discord refuses to refresh', async () => {
    fetchMock.mockResolvedValue({ok: false, status: 401});
    await expect(signedAttachmentUrl('https://cdn.discordapp.com/attachments/1/2/refused.mp3')).rejects.toThrow('HTTP 401');
  });
});

describe('private network guard', () => {
  it.each(['http://127.0.0.1:3001/', 'http://192.168.1.1/a.mp3', 'http://100.100.1.1/', 'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'http://2130706433/', 'http://localhost/'])('blocks %s', async url => {
    await expect(assertPublicUrl(new URL(url))).rejects.toThrow('private network');
  });

  it.each(['http://1.1.1.1/a.mp3', 'http://[2606:4700::1111]/a.mp3'])('allows %s', async url => {
    await expect(assertPublicUrl(new URL(url))).resolves.toBeUndefined();
  });
});

describe('/playfile and Play this', () => {
  const setup = () => {
    const addToQueue = vi.fn().mockResolvedValue(undefined);
    return {addToQueue, command: new PlayFile({addToQueue} as never)};
  };

  const message = (content: string, files: Array<{name: string; url: string; contentType: string | null}> = []) => ({
    targetMessage: {content, attachments: new Collection(files.map((file, index) => [String(index), file]))},
  }) as never;

  it('registers a slash command and a message menu entry', () => {
    const [slash, menu] = commandDefinitions([setup().command]).map(definition => definition.toJSON());
    expect(slash).toMatchObject({name: 'playfile'});
    expect(menu).toMatchObject({name: 'Play this', type: 3});
  });

  it('queues every song file on a message and ignores its pictures', async () => {
    const {command, addToQueue} = setup();
    await command.executeMessageMenu(message('https://example.com/ignored', [
      {name: 'a.mp3', url: 'u1', contentType: 'audio/mpeg'},
      {name: 'cover.png', url: 'u2', contentType: 'image/png'},
      {name: 'b.flac', url: 'u3', contentType: null},
    ]));
    expect(addToQueue).toHaveBeenCalledWith(expect.objectContaining({query: 'u1', queries: ['u1', 'u3']}));
  });

  it('plays the link in a message as a query, without trailing punctuation', async () => {
    const {command, addToQueue} = setup();
    await command.executeMessageMenu(message('try this (https://a.bandcamp.com/album/x).'));
    expect(addToQueue.mock.calls[0][0]).toMatchObject({query: 'https://a.bandcamp.com/album/x'});
    expect(addToQueue.mock.calls[0][0]).not.toHaveProperty('queries');
  });

  it('explains when a message has nothing to play', async () => {
    const {command, addToQueue} = setup();
    await expect(command.executeMessageMenu(message('hello'))).rejects.toThrow('no song file or link');
    expect(addToQueue).not.toHaveBeenCalled();
  });
});
