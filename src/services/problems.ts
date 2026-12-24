export interface Problem {
  guildId: string;
  title: string;
  reason: string;
  at: Date;
}

const recent: Problem[] = [];
const listeners: Array<() => void> = [];

/** Remembers songs that couldn't play, for the dashboard's Status page and self-repair. */
export const noteProblem = (guildId: string, title: string, reason: string) => {
  recent.unshift({guildId, title, reason, at: new Date()});
  recent.length = Math.min(recent.length, 200);
  for (const listener of listeners) {
    listener();
  }
};

export const recentProblems = (guildId?: string) => recent.filter(problem => !guildId || problem.guildId === guildId);

export const onProblem = (listener: () => void) => {
  listeners.push(listener);
};
