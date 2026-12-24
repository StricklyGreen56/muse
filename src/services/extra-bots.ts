import {Client, GatewayIntentBits, PermissionFlagsBits, PermissionsBitField, type VoiceChannel} from 'discord.js';
import type PlayerManager from '../managers/player.js';
import {botUserIds} from '../utils/bot-users.js';

const INVITE_PERMISSIONS = new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak]).bitfield.toString();

export interface ExtraBot {
  number: number;
  client: Client;
  error?: string;
}

/** DISCORD_TOKEN_2, _3 and _4: more bot accounts, one per extra voice channel playing at once. */
export const extraTokens = (env: NodeJS.ProcessEnv = process.env): Array<{number: number; token: string}> => [2, 3, 4]
  .map(number => ({number, token: env[`DISCORD_TOKEN_${number}`]?.trim() ?? ''}))
  .filter(({token}) => token && token !== env.DISCORD_TOKEN?.trim());

export const inviteLink = (client: Client) => client.user
  ? `https://discord.com/oauth2/authorize?client_id=${client.user.id}&scope=bot&permissions=${INVITE_PERMISSIONS}` : null;

export const extraBots: ExtraBot[] = [];

/** Logs the extra bots in. They only join voice: commands, cards and buttons stay with the main bot. */
export const startExtraBots = async (players: Pick<PlayerManager, 'addVoiceAccount'>, tokens = extraTokens()): Promise<void> => {
  await Promise.all(tokens.map(async ({number, token}) => {
    const client = new Client({intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates]});
    const bot: ExtraBot = {number, client};
    extraBots.push(bot);
    client.on('error', error => {
      console.error(`Bot ${number}: ${error.message}`);
    });
    client.once('ready', () => {
      botUserIds.add(client.user!.id);
      console.log(`Bot ${number} is ready as ${client.user!.tag} in ${client.guilds.cache.size} server(s). Invite it with ${inviteLink(client)!}`);
    });
    players.addVoiceAccount({
      group: `bot-${number}`,
      adapterFor: guildId => client.guilds.cache.get(guildId)?.voiceAdapterCreator,
      canJoin(guildId, channelId) {
        const channel = client.isReady() ? client.guilds.cache.get(guildId)?.channels.cache.get(channelId) : undefined;
        return Boolean((channel as VoiceChannel | undefined)?.joinable);
      },
    });

    try {
      await client.login(token);
    } catch (error: unknown) {
      // The main bot keeps working without its helper.
      bot.error = error instanceof Error ? error.message : String(error);
      console.error(`Bot ${number} could not log in, check DISCORD_TOKEN_${number}: ${bot.error}`);
    }
  }));
};
