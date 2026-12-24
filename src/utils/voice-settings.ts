import {ChannelType, type Client, type VoiceChannel} from 'discord.js';
import type PlayerManager from '../managers/player.js';
import type Player from '../services/player.js';
import {prisma} from './db.js';
import {getGuildSettings} from './get-guild-settings.js';

/** Saves autoplay or 24/7 for a server. */
export const updateVoiceSettings = async (guildId: string, data: {autoplay?: boolean; stayInVoice?: boolean; stayChannelId?: string | null}) => {
  await getGuildSettings(guildId); // Creates the row for a new server
  await prisma.setting.update({where: {guildId}, data});
};

/** After /stop or /disconnect, 24/7 mode shouldn't bring the bot back at the next restart. */
export const forgetStayChannel = async (guildId: string) => {
  try {
    if ((await getGuildSettings(guildId)).stayChannelId) {
      await updateVoiceSettings(guildId, {stayChannelId: null});
    }
  } catch (error: unknown) {
    console.warn(`Could not clear the 24/7 channel for guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

export const setAutoplay = async (player: Player, on: boolean): Promise<string> => {
  await updateVoiceSettings(player.guildId, {autoplay: on});
  if (on) {
    void player.startAutoplay().catch(() => undefined);
  }

  return on ? 'Autoplay is on: similar songs keep playing when the queue ends' : 'Autoplay is off';
};

/** 24/7 mode: the bot stays in the voice channel, even when nothing is playing or everyone has left. */
export const setStayInVoice = async (player: Player, on: boolean, channel?: VoiceChannel | null): Promise<string> => {
  if (!on) {
    await updateVoiceSettings(player.guildId, {stayInVoice: false, stayChannelId: null});
    player.leaveIfIdle();
    return '24/7 mode is off: I\'ll leave when the music ends';
  }

  if (!player.canStay) {
    throw new Error('24/7 only works with the main bot, and it\'s busy in another voice channel');
  }

  const channelId = player.voiceConnection?.joinConfig.channelId ?? channel?.id;
  if (!channelId) {
    throw new Error('join a voice channel first, so I know where to stay');
  }

  await updateVoiceSettings(player.guildId, {stayInVoice: true, stayChannelId: channelId});
  player.cancelIdleDisconnect();
  if (!player.voiceConnection && channel) {
    await player.waitIn(channel);
  }

  return '24/7 mode is on: I\'ll stay in the voice channel, and pause when nobody is here';
};

/** After a restart, goes back to the channels where 24/7 mode is on. */
export const rejoinStayChannels = async (client: Client, players: Pick<PlayerManager, 'get'>) => {
  const settings = await prisma.setting.findMany({where: {stayInVoice: true, stayChannelId: {not: null}}});
  for (const {guildId, stayChannelId} of settings) {
    const channel = client.guilds.cache.get(guildId)?.channels.cache.get(stayChannelId!);
    const player = players.get(guildId);
    if (channel?.type !== ChannelType.GuildVoice || player.voiceConnection) {
      continue;
    }

    try {
      // One server at a time, so a restart doesn't join them all at once.
      // eslint-disable-next-line no-await-in-loop
      await player.waitIn(channel);
    } catch (error: unknown) {
      console.warn(`Could not go back to the 24/7 channel in guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
};
