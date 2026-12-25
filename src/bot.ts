import {loadSongIcons} from './utils/song-icons.js';
import {Client, Collection, Interaction, MessageContextMenuCommandInteraction, ModalSubmitInteraction, StringSelectMenuInteraction, User} from 'discord.js';
import {inject, injectable} from 'inversify';
import ora from 'ora';
import {TYPES} from './types.js';
import container from './inversify.config.js';
import Command from './commands/index.js';
import debug from './utils/debug.js';
import handleGuildCreate from './events/guild-create.js';
import handleVoiceStateUpdate from './events/voice-state-update.js';
import errorMsg from './utils/error-msg.js';
import {botUserIds} from './utils/bot-users.js';
import {rejoinStayChannels} from './utils/voice-settings.js';
import {isUserInVoice} from './utils/channels.js';
import Config from './services/config.js';
import {generateDependencyReport} from '@discordjs/voice';
import {REST} from '@discordjs/rest';
import {Routes} from 'discord-api-types/v10';
import registerCommandsOnGuild from './utils/register-commands-on-guild.js';
import {commandDefinitions} from './utils/command-definitions.js';
import {BOT_INVITE_PERMISSIONS} from './utils/constants.js';
import PlayerManager, {asListener} from './managers/player.js';
import QueueStore from './services/queue-store.js';
import {repairYtDlpOnFailures, watchConnection} from './services/health.js';
import {extraTokens, startExtraBots} from './services/extra-bots.js';
import type SessionPlayer from './services/session-player.js';
import {SESSION_BUTTON_PREFIX} from './utils/build-session-message.js';

const sanitizeErrorDetail = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/(["']?\b(?:api[-_]?key|key|token|authorization|cookie)["']?\s*[:=]\s*)(?:["'][^"']*["']|Bearer\s+[^,;\s]+|[^,;\s}\]]+)/gi, '$1[redacted]')
    .replace(/\b(authorization|cookie)\s*[:=]\s*[^\r\n]*/gi, '$1: [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
};

const sanitizeErrorForLog = (error: unknown) => {
  const name = error instanceof Error ? error.name : 'Error';
  const detail = sanitizeErrorDetail(error);

  return `${name}: ${detail || 'unknown error'}`;
};

// Test doubles and older interaction types may not implement every type guard.
const isSelectMenu = (interaction: Interaction): interaction is StringSelectMenuInteraction => (
  typeof (interaction as {isStringSelectMenu?: unknown}).isStringSelectMenu === 'function' && interaction.isStringSelectMenu()
);

const isModal = (interaction: Interaction): interaction is ModalSubmitInteraction => (
  typeof (interaction as {isModalSubmit?: unknown}).isModalSubmit === 'function' && interaction.isModalSubmit()
);

const isMessageMenu = (interaction: Interaction): interaction is MessageContextMenuCommandInteraction => (
  typeof (interaction as {isMessageContextMenuCommand?: unknown}).isMessageContextMenuCommand === 'function' && interaction.isMessageContextMenuCommand()
);

const ENTRY_POINT_COMMAND_TYPE = 4;

/** The app's global Entry Point (Activity Launch) commands, in a form a bulk update accepts. */
export const keepEntryPointCommands = async (rest: Pick<REST, 'get'>, applicationId: string): Promise<Array<Record<string, unknown>>> => {
  try {
    const commands = await rest.get(Routes.applicationCommands(applicationId)) as Array<Record<string, unknown>>;
    return commands
      .filter(command => command.type === ENTRY_POINT_COMMAND_TYPE)
      .map(({id, name, description, type, handler, integration_types, contexts}) => ({id, name, description, type, handler, integration_types, contexts}));
  } catch {
    return [];
  }
};

@injectable()
export default class {
  private readonly client: Client;
  private readonly config: Config;
  private readonly shouldRegisterCommandsOnBot: boolean;
  private readonly commandsByName!: Collection<string, Command>;
  private readonly commandsByMessageMenu: Collection<string, Command> = new Collection();
  private readonly commandsByButtonId!: Collection<string, Command>;
  private readonly commandsByComponentPrefix: Collection<string, Command> = new Collection();

  constructor(@inject(TYPES.Client) client: Client, @inject(TYPES.Config) config: Config) {
    this.client = client;
    this.config = config;
    this.shouldRegisterCommandsOnBot = config.REGISTER_COMMANDS_ON_BOT;
    this.commandsByName = new Collection();
    this.commandsByButtonId = new Collection();
  }

  public async register(): Promise<void> {
    // Close persisted sessions before login, before Discord can deliver /play.
    await container.get<SessionPlayer>(TYPES.Services.SessionPlayer).prepareRecovery();
    // Load in commands
    for (const command of container.getAll<Command>(TYPES.Command)) {
      // Make sure we can serialize to JSON without errors
      try {
        command.slashCommand.toJSON();
      } catch (error) {
        console.error(error);
        throw new Error(`Could not serialize /${command.slashCommand.name ?? ''} to JSON`);
      }

      if (command.slashCommand.name) {
        this.commandsByName.set(command.slashCommand.name, command);
      }

      if (command.messageMenu) {
        this.commandsByMessageMenu.set(command.messageMenu.name, command);
      }

      if (command.handledComponentPrefix) {
        this.commandsByComponentPrefix.set(command.handledComponentPrefix, command);
      }

      if (command.handledButtonIds) {
        for (const buttonId of command.handledButtonIds) {
          this.commandsByButtonId.set(buttonId, command);
        }
      }
    }

    this.commandsByName.get('help')?.setCommands?.([...this.commandsByName.values()]);

    // Register event handlers
    // With more than one bot, the player depends on who is asking and from where.
    this.client.on('interactionCreate', async interaction => asListener({
      guildId: interaction.guildId ?? '',
      channelId: interaction.guild?.voiceStates?.cache.get(interaction.user?.id)?.channelId,
      messageId: 'message' in interaction ? interaction.message?.id : undefined,
      // eslint-disable-next-line complexity
    }, async () => {
      try {
        if (interaction.isCommand()) {
          const messageMenu = isMessageMenu(interaction);
          const command = (messageMenu ? this.commandsByMessageMenu : this.commandsByName).get(interaction.commandName);

          if (!command || !(messageMenu || interaction.isChatInputCommand())) {
            return;
          }

          if (!interaction.guild) {
            await interaction.reply(errorMsg('you can\'t use this bot in a DM'));
            return;
          }

          const requiresVC = command.requiresVC instanceof Function ? !messageMenu && command.requiresVC(interaction) : command.requiresVC;
          if (requiresVC && interaction.member && !isUserInVoice(interaction.guild, interaction.member.user as User)) {
            await interaction.reply({content: errorMsg('gotta be in a voice channel'), ephemeral: true});
            return;
          }

          if (messageMenu) {
            await command.executeMessageMenu?.(interaction);
          } else if (command.execute) {
            await command.execute(interaction);
          }
        } else if ((interaction.isButton() || isSelectMenu(interaction)) && this.commandsByComponentPrefix.has(interaction.customId.split(':')[0])) {
          if (!interaction.guild) {
            return;
          }

          await this.commandsByComponentPrefix.get(interaction.customId.split(':')[0])!.handleComponentInteraction?.(interaction);
        } else if (isModal(interaction) && this.commandsByComponentPrefix.has(interaction.customId.split(':')[0])) {
          if (!interaction.guild) {
            return;
          }

          await this.commandsByComponentPrefix.get(interaction.customId.split(':')[0])!.handleModalSubmit?.(interaction);
        } else if (interaction.isButton()) {
          if (interaction.customId.startsWith(SESSION_BUTTON_PREFIX)) {
            await container.get<SessionPlayer>(TYPES.Services.SessionPlayer).handleButton(interaction);
            return;
          }

          const command = this.commandsByButtonId.get(interaction.customId);

          if (!command) {
            return;
          }

          if (command.handleButtonInteraction) {
            await command.handleButtonInteraction(interaction);
          }
        } else if (interaction.isAutocomplete()) {
          const command = this.commandsByName.get(interaction.commandName);

          if (!command) {
            return;
          }

          if (command.handleAutocompleteInteraction) {
            await command.handleAutocompleteInteraction(interaction);
          }
        }
      } catch (error: unknown) {
        const sanitizedError = sanitizeErrorForLog(error);
        debug(sanitizedError);
        const interactionName = interaction.isAutocomplete()
          ? `autocomplete:/${interaction.commandName}`
          : interaction.isCommand()
            ? `/${interaction.commandName}`
            : interaction.isButton()
              ? `button:${interaction.customId}`
              : isSelectMenu(interaction)
                ? `select:${interaction.customId}`
                : isModal(interaction)
                  ? `modal:${interaction.customId}`
                  : interaction.type.toString();
        console.error(`Discord interaction failed (${interactionName}, guild=${interaction.guildId ?? 'dm'}, channel=${interaction.channelId ?? 'unknown'}, user=${interaction.user.id}): ${sanitizedError}`);
        const userSafeError = new Error(sanitizeErrorDetail(error));

        // This can fail if the message was deleted, and we don't want to crash the whole bot
        try {
          if ((interaction.isCommand() || interaction.isButton() || isSelectMenu(interaction) || isModal(interaction)) && (interaction.replied || interaction.deferred)) {
            await interaction.editReply(errorMsg(userSafeError));
          } else if (interaction.isCommand() || interaction.isButton() || isSelectMenu(interaction) || isModal(interaction)) {
            await interaction.reply({content: errorMsg(userSafeError), ephemeral: true});
          } else if (interaction.isAutocomplete() && !interaction.responded) {
            await interaction.respond([]);
          }
        } catch {}
      }
    }));

    const spinner = ora('📡 connecting to Discord...').start();

    const presence = {
      activities: [{
        name: this.config.BOT_ACTIVITY,
        type: this.config.BOT_ACTIVITY_TYPE,
        url: this.config.BOT_ACTIVITY_URL === '' ? undefined : this.config.BOT_ACTIVITY_URL,
      }],
      status: this.config.BOT_STATUS,
    };

    this.client.once('ready', async () => {
      debug(generateDependencyReport());
      botUserIds.add(this.client.user!.id);

      try {
        await container.get<SessionPlayer>(TYPES.Services.SessionPlayer).recover(this.client);
      } catch (error: unknown) {
        console.error(`Listening-session recovery failed: ${sanitizeErrorForLog(error)}`);
        this.client.destroy();
        return;
      }

      // Update commands
      const rest = new REST({version: '10'}).setToken(this.config.DISCORD_TOKEN);
      const applicationId = this.client.user!.id;
      void loadSongIcons(rest, applicationId).catch((error: unknown) => {
        console.warn(`Song icons are unavailable: ${sanitizeErrorForLog(error)}`);
      });
      // Discord adds an Entry Point (Launch) command when Activities are on, and
      // refuses any bulk update that would drop it, so always send it back.
      const entryPoints = await keepEntryPointCommands(rest, applicationId);
      try {
        if (this.shouldRegisterCommandsOnBot) {
          spinner.text = '📡 updating commands on bot...';
          await rest.put(
            Routes.applicationCommands(applicationId),
            {body: [...commandDefinitions([...this.commandsByName.values()]).map(definition => definition.toJSON()), ...entryPoints]},
          );
        } else {
          spinner.text = '📡 updating commands in all guilds...';

          await Promise.all([
            ...this.client.guilds.cache.map(async guild => {
              await registerCommandsOnGuild({
                rest,
                guildId: guild.id,
                applicationId,
                commands: commandDefinitions([...this.commandsByName.values()]),
              });
            }),
            // Remove commands registered on bot (if they exist), keeping the Activity's Launch command
            rest.put(Routes.applicationCommands(applicationId), {body: entryPoints}),
          ],
          );
        }
      } catch (error: unknown) {
        // A rejected command update must not keep the bot from finishing startup.
        console.error(`Updating slash commands failed: ${sanitizeErrorForLog(error)}`);
      }

      this.client.user!.setPresence(presence);

      spinner.succeed(`Ready! Invite the bot with https://discordapp.com/oauth2/authorize?client_id=${this.client.user?.id ?? ''}&scope=bot%20applications.commands&permissions=${BOT_INVITE_PERMISSIONS}`);

      try {
        await this.resumeMusic();
      } catch (error: unknown) {
        console.warn(`Resuming the music failed: ${sanitizeErrorForLog(error)}`);
      }
    });

    this.client.on('error', console.error);
    this.client.on('debug', debug);

    this.client.on('guildCreate', handleGuildCreate);
    this.client.on('voiceStateUpdate', handleVoiceStateUpdate);
    // Discord reuses login presence when a reconnect requires a new Identify.
    this.client.options.presence = presence;
    await this.client.login();
    watchConnection(this.client);
    if (this.config.YT_DLP_AUTO_UPDATE) {
      repairYtDlpOnFailures();
    }

    if (extraTokens().length > 0) {
      await startExtraBots(container.get<PlayerManager>(TYPES.Managers.Player));
    }
  }

  /** Continues what was playing before the restart, then goes back to 24/7 channels. */
  private async resumeMusic(): Promise<void> {
    const players = container.get<PlayerManager>(TYPES.Managers.Player);
    const queues = new QueueStore(this.config.DATA_DIR, players);
    const resumed = await queues.restore(this.client, container.get<SessionPlayer>(TYPES.Services.SessionPlayer));
    if (resumed > 0) {
      console.log(`Resumed the music in ${resumed} voice channel(s).`);
    }

    queues.start();
    await rejoinStayChannels(this.client, players);
  }
}
