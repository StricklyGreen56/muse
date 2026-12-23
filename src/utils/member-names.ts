import {Guild, Routes} from 'discord.js';

const TTL_MS = 10 * 60 * 1000;

interface RawMember {
  nick?: string | null;
  user?: {username?: string; global_name?: string | null};
}

const names = new Map<string, {name: string; at: number}>();
const pending = new Map<string, Promise<string>>();

const key = (guildId: string, userId: string) => `${guildId}:${userId}`;

/** Server nickname, then Discord display name, then username. */
// Blank names should fall through too, so `??` would be wrong here.
// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
export const pickName = (member: RawMember): string | undefined => member.nick?.trim() || member.user?.global_name?.trim() || member.user?.username;

/**
 * What people are called on this server. The bundled discord.js predates
 * Discord display names, so ask Discord's API for the raw member once and cache it.
 */
export const resolveName = async (guild: Guild, userId: string): Promise<string> => {
  const cached = names.get(key(guild.id, userId));
  if (cached && Date.now() - cached.at < TTL_MS) {
    return cached.name;
  }

  const inFlight = pending.get(key(guild.id, userId));
  if (inFlight) {
    return inFlight;
  }

  const lookup = (async () => {
    try {
      const raw = await guild.client.rest.get(Routes.guildMember(guild.id, userId)) as RawMember;
      const name = pickName(raw) ?? cachedName(guild, userId);
      names.set(key(guild.id, userId), {name, at: Date.now()});
      return name;
    } catch {
      // Left the server, or Discord is unavailable: fall back without caching a guess for long.
      const name = cachedName(guild, userId);
      names.set(key(guild.id, userId), {name, at: Date.now() - TTL_MS + 60_000});
      return name;
    } finally {
      pending.delete(key(guild.id, userId));
    }
  })();
  pending.set(key(guild.id, userId), lookup);
  return lookup;
};

/** Looks up several people at once so later synchronous calls to memberName() are right. */
export const warmNames = async (guild: Guild, userIds: Iterable<string>) => {
  await Promise.all([...new Set(userIds)].filter(Boolean).map(async id => resolveName(guild, id)));
};

const cachedName = (guild: Guild, userId: string) => {
  const member = guild.members.cache.get(userId);
  return member?.nickname ?? member?.displayName ?? member?.user?.username ?? 'someone';
};

/** Synchronous name: the resolved one if known, else what discord.js has cached. */
export const memberName = (guild: Guild, userId?: string): string => {
  if (!userId) {
    return 'someone';
  }

  return names.get(key(guild.id, userId))?.name ?? cachedName(guild, userId);
};
