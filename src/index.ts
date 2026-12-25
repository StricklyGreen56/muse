import makeDir from 'make-dir';
import path from 'path';
import container from './inversify.config.js';
import {TYPES} from './types.js';
import Bot from './bot.js';
import Config from './services/config.js';
import FileCacheProvider from './services/file-cache.js';
import prepareYtDlp from './utils/prepare-yt-dlp.js';
import {Client} from 'discord.js';
import Dashboard from './web/dashboard.js';
import PlayerManager from './managers/player.js';
import AddQueryToQueue from './services/add-query-to-queue.js';
import Command from './commands/index.js';
import type QuizCommand from './commands/quiz.js';
import GetSongs from './services/get-songs.js';
import SpotifyCatalog from './services/spotify-catalog.js';
import ThirdParty from './services/third-party.js';

const bot = container.get<Bot>(TYPES.Bot);

const startBot = async () => {
  // Create data directories if necessary
  const config = container.get<Config>(TYPES.Config);

  await makeDir(config.DATA_DIR);
  await makeDir(config.CACHE_DIR);
  await makeDir(path.join(config.CACHE_DIR, 'tmp'));

  await container.get<FileCacheProvider>(TYPES.FileCache).cleanup();
  await prepareYtDlp(config);

  await bot.register();
  await startDashboard(config);
};

/** The web dashboard / Discord Activity runs only when its client secret is configured. */
const startDashboard = async (config: Config) => {
  const clientSecret = process.env.DISCORD_CLIENT_SECRET?.trim();
  if (!clientSecret) {
    return;
  }

  const commands = container.getAll<Command>(TYPES.Command);
  const voteSkip = commands.find(command => command.slashCommand.name === 'voteskip');
  const dashboard = new Dashboard(
    container.get<Client>(TYPES.Client),
    container.get<PlayerManager>(TYPES.Managers.Player),
    container.get<AddQueryToQueue>(TYPES.Services.AddQueryToQueue),
    voteSkip as unknown as ConstructorParameters<typeof Dashboard>[3],
    {
      clientSecret,
      // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
      publicUrl: process.env.DASHBOARD_URL?.trim().replace(/\/+$/, '') || undefined,
      dataDir: config.DATA_DIR,
      getSongs: async (query, limit) => container.get<GetSongs>(TYPES.Services.GetSongs).getSongs(query, limit, false),
      quiz: commands.find(command => command.slashCommand.name === 'quiz') as unknown as QuizCommand,
      spotify: container.isBound(TYPES.ThirdParty) ? new SpotifyCatalog(container.get<ThirdParty>(TYPES.ThirdParty).spotify) : undefined,
    },
  );
  try {
    await dashboard.start(Number(process.env.DASHBOARD_PORT ?? 3001));
  } catch (error: unknown) {
    console.error('Dashboard failed to start (the bot keeps running):', error);
  }
};

export {startBot};
