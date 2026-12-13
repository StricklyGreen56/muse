import {describe, expect, it, vi} from 'vitest';
import {memberName, pickName, resolveName, warmNames} from '../src/utils/member-names.js';

describe('member names', () => {
  it('prefers server nickname, then display name, then username', () => {
    expect(pickName({nick: 'Big Green', user: {username: 'strickly', global_name: 'Green'}})).toBe('Big Green');
    expect(pickName({nick: null, user: {username: 'senorpops', global_name: 'Pops'}})).toBe('Pops');
    expect(pickName({nick: '  ', user: {username: 'senorpops', global_name: null}})).toBe('senorpops');
  });

  it('looks people up once, caches them, and falls back when Discord fails', async () => {
    const get = vi.fn(async (route: string) => {
      if (route.endsWith('/u2')) throw new Error('Unknown Member');
      return {nick: null, user: {username: 'senorpops', global_name: 'Pops'}};
    });
    const guild = {id: 'g9', client: {rest: {get}}, members: {cache: new Map([['u2', {nickname: null, displayName: 'oldname', user: {username: 'oldname'}}]])}};
    expect(memberName(guild as never, 'u1')).toBe('someone');
    await warmNames(guild as never, ['u1', 'u1', 'u2']);
    expect(get).toHaveBeenCalledTimes(2);
    expect(memberName(guild as never, 'u1')).toBe('Pops');
    expect(memberName(guild as never, 'u2')).toBe('oldname');
    expect(await resolveName(guild as never, 'u1')).toBe('Pops');
    expect(get).toHaveBeenCalledTimes(2);
  });
});
