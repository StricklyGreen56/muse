import type {Client} from 'discord.js';
import {getYtDlpVersion, updateYtDlp} from '../utils/yt-dlp.js';
import {onProblem, recentProblems} from './problems.js';

const CHECK_MS = 30_000;
const OFFLINE_LIMIT_MS = 10 * 60_000;
const VERSION_CACHE_MS = 60 * 60_000;
const FAILURE_WINDOW_MS = 15 * 60_000;
const FAILURES_BEFORE_UPDATE = 3;
const UPDATE_COOLDOWN_MS = 6 * 60 * 60_000;

/** If Discord stays unreachable, start over: Docker restarts the container and the queue is picked up again. */
export const watchConnection = (client: Pick<Client, 'isReady'>, {exit = (code: number) => process.exit(code), now = Date.now}: {exit?: (code: number) => void; now?: () => number} = {}) => {
  let lastReady = now();
  const timer = setInterval(() => {
    if (client.isReady()) {
      lastReady = now();
    } else if (now() - lastReady > OFFLINE_LIMIT_MS) {
      clearInterval(timer);
      console.error('Discord has been disconnected for 10 minutes, restarting.');
      exit(1);
    }
  }, CHECK_MS);
  timer.unref();
  return timer;
};

let version: {value: string | null; until: number} = {value: null, until: 0};

export const ytDlpVersion = async (): Promise<string | null> => {
  if (version.until < Date.now()) {
    version = {value: await getYtDlpVersion().catch(() => null), until: Date.now() + VERSION_CACHE_MS};
  }

  return version.value;
};

/** YouTube changes break yt-dlp now and then. When several songs fail close together, update it without waiting for a restart. */
export const repairYtDlpOnFailures = ({update = updateYtDlp, now = Date.now}: {update?: typeof updateYtDlp; now?: () => number} = {}) => {
  let lastTry = Number.NEGATIVE_INFINITY;
  onProblem(() => {
    const failures = recentProblems().filter(problem => now() - problem.at.getTime() < FAILURE_WINDOW_MS).length;
    if (failures < FAILURES_BEFORE_UPDATE || now() - lastTry < UPDATE_COOLDOWN_MS) {
      return;
    }

    lastTry = now();
    void update().then(result => {
      version.until = 0;
      console.log(`Several songs failed, so yt-dlp was checked for an update: ${result.error ?? (result.updated ? `updated to ${result.afterVersion ?? 'a new version'}` : 'already current')}`);
    }, (error: unknown) => {
      console.warn(`yt-dlp update failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
};
