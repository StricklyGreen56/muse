import {AudioPlayer, AudioResource, createAudioPlayer} from '@discordjs/voice';
import {botUserIds} from '../utils/bot-users.js';
import type {TasteEntry} from '../utils/taste.js';
import {artistKey, songIdentity} from '../utils/song-identity.js';
import {songName} from '../utils/spotify-links.js';
import {truncate} from '../utils/string.js';
import type Player from './player.js';
import {MediaSource, type QueuedSong} from './player-types.js';

export const ANSWER_SECONDS = 20;
export const REVEAL_SECONDS = 7;
export const QUIZ_LENGTHS = [5, 10, 15];
const CLIP_SECONDS = ANSWER_SECONDS + REVEAL_SECONDS + 1;
const CLIPS_AHEAD = 2; // Opening one can take ten seconds, and a round can be over in three
const CHOICES = 4;
const MIN_SONGS = 8;
const POOL_SIZE = 200;
const SPARE_QUESTIONS = 5; // For songs that won't load
const FAN_ROUND_EVERY = 4;
const QUIET_ROUNDS = 3; // Stop when nobody answers this many in a row
const POINTS = [3, 2, 1];

/** Text channels with a quiz on, where the control panel stays out of the way. */
export const quizChannels = new Set<string>();

export interface QuizQuestion {
  kind: 'song' | 'fan';
  song: QueuedSong;
  start: number;
  prompt: string;
  choices: string[];
  answer: number;
  reveal: string;
}

type Loaded = {question: QuizQuestion; clip: AudioResource} | null;

interface Known {
  label: string;
  artist: string;
  song: QueuedSong;
  plays: number;
  fans: Map<string, number>;
}

const shuffled = <T>(items: T[], random: () => number): T[] => items
  .map(item => ({item, order: random()})).sort((a, b) => a.order - b.order).map(({item}) => item);

const labelOf = (song: {title: string; artist: string; url: string}) => {
  const {title, artist} = songName(song);
  return truncate(artist ? `${title} · ${artist}` : title, 80);
};

const knownSongs = (entries: TasteEntry[]): Known[] => {
  const songs = new Map<string, Known>();
  for (const entry of entries) {
    if (!['Youtube', 'SoundCloud', 'Web'].includes(entry.source) || entry.length < 45 || entry.length > 12 * 60) {
      continue;
    }

    const key = songIdentity(entry);
    const known = songs.get(key) ?? {
      label: labelOf(entry), artist: artistKey(entry), plays: 0, fans: new Map<string, number>(),
      song: {
        title: entry.title, artist: entry.artist, url: entry.url, length: entry.length, source: MediaSource[entry.source as keyof typeof MediaSource],
        offset: 0, playlist: null, isLive: false, thumbnailUrl: null, addedInChannelId: '', requestedBy: '',
      },
    };
    known.plays++;
    if (!botUserIds.has(entry.requestedBy)) {
      known.fans.set(entry.requestedBy, (known.fans.get(entry.requestedBy) ?? 0) + 1);
    }

    songs.set(key, known);
  }

  const labels = new Set<string>();
  return [...songs.values()].sort((a, b) => b.plays - a.plays).filter(({label}) => !labels.has(label) && labels.add(label));
};

/** Questions from what this server has played. nameOf gives undefined for people who left. */
export const buildQuestions = (entries: TasteEntry[], rounds: number, nameOf: (userId: string) => string | undefined, random: () => number = Math.random): QuizQuestion[] => {
  const pool = knownSongs(entries).slice(0, POOL_SIZE);
  if (pool.length < MIN_SONGS) {
    throw new Error(`the quiz uses songs you've played here, and needs at least ${MIN_SONGS}. Play some more first`);
  }

  const activity = new Map<string, number>();
  for (const {fans} of pool) {
    for (const [userId, plays] of fans) {
      activity.set(userId, (activity.get(userId) ?? 0) + plays);
    }
  }

  const people = [...activity].sort((a, b) => b[1] - a[1]).flatMap(([userId]) => {
    const name = nameOf(userId);
    return name ? [{userId, name}] : [];
  });
  // Songs played more often come up more often.
  const order = pool.map(known => ({known, order: random() ** (1 / known.plays)})).sort((a, b) => b.order - a.order).map(({known}) => known);
  const start = ({song}: Known) => Math.max(0, Math.floor(Math.min(song.length * (0.25 + (0.3 * random())), song.length - CLIP_SECONDS)));

  const topFan = ({fans}: Known) => {
    const [first, second] = [...fans].sort((a, b) => b[1] - a[1]);
    const person = first && first[1] >= 2 && first[1] > (second?.[1] ?? 0) ? people.find(({userId}) => userId === first[0]) : undefined;
    return person && {...person, plays: first[1]};
  };

  const songQuestion = (known: Known): QuizQuestion => {
    const others = shuffled(pool.filter(other => other !== known), random);
    // One wrong answer by the same artist makes it less of a giveaway.
    const sameArtist = others.find(other => other.artist && other.artist === known.artist);
    const wrong = [...new Set([...(sameArtist ? [sameArtist] : []), ...others])].slice(0, CHOICES - 1);
    const choices = shuffled([known, ...wrong], random);
    return {
      kind: 'song', song: known.song, start: start(known), prompt: 'What song is this?',
      choices: choices.map(({label}) => label), answer: choices.indexOf(known), reveal: known.label,
    };
  };

  const fanQuestion = (known: Known, fan: NonNullable<ReturnType<typeof topFan>>): QuizQuestion => {
    const wrong = shuffled(people.filter(({userId, name}) => userId !== fan.userId && name !== fan.name), random).slice(0, CHOICES - 1);
    const names = shuffled([fan.name, ...new Set(wrong.map(({name}) => name))], random);
    return {
      kind: 'fan', song: known.song, start: start(known), prompt: `Bonus: who plays ${known.label} the most?`,
      choices: names, answer: names.indexOf(fan.name), reveal: `${fan.name}, with ${fan.plays} plays`,
    };
  };

  const questions: QuizQuestion[] = [];
  while (order.length > 0 && questions.length < rounds + SPARE_QUESTIONS) {
    const isFanRound = people.length > 1 && questions.length % FAN_ROUND_EVERY === FAN_ROUND_EVERY - 1;
    const index = isFanRound ? order.findIndex(known => topFan(known)) : -1;
    const [known] = order.splice(Math.max(0, index), 1);
    questions.push(index === -1 ? songQuestion(known) : fanQuestion(known, topFan(known)!));
  }

  return questions;
};

export type QuizPhase = 'loading' | 'asking' | 'reveal' | 'over';

/** One quiz: plays clips in the voice channel and keeps score. The music waits and goes on afterwards. */
export default class QuizGame {
  phase: QuizPhase = 'loading';
  round = 0; // 1 for the first question
  question?: QuizQuestion;
  deadline = 0;
  endReason = '';
  readonly rounds: number;
  readonly answers = new Map<string, number>();
  readonly gained = new Map<string, number>();
  readonly scores = new Map<string, number>();
  readonly played: QuizQuestion[] = [];

  private wake?: () => void;
  private quiet = 0;

  constructor(
    private readonly player: Pick<Player, 'hold' | 'openClip' | 'closeClip'>,
    private readonly questions: QuizQuestion[],
    rounds: number,
    private readonly listeners: () => string[],
    private readonly onChange: () => void,
    private readonly audio: Pick<AudioPlayer, 'play' | 'stop' | 'on'> = createAudioPlayer(),
  ) {
    this.rounds = Math.min(rounds, questions.length);
  }

  get isOver(): boolean {
    return this.phase === 'over';
  }

  /** Best first. */
  get ranking(): Array<{userId: string; points: number}> {
    return [...this.scores].map(([userId, points]) => ({userId, points})).sort((a, b) => b.points - a.points);
  }

  async run(): Promise<void> {
    const {connection, release} = await this.player.hold(() => {
      this.stop('I left the voice channel.');
    });
    connection.subscribe(this.audio as AudioPlayer);
    this.audio.on('error', error => {
      console.warn(`A quiz clip stopped early: ${error.message}`);
    });
    const ahead: Array<Promise<Loaded>> = [];
    const fill = () => {
      while (ahead.length < Math.min(CLIPS_AHEAD, this.rounds - this.round)) {
        ahead.push(this.load());
      }
    };

    try {
      fill();
      while (!this.isOver && this.round < this.rounds) {
        // Rounds have to run one after the other.
        /* eslint-disable no-await-in-loop */
        const loaded = await this.unlessStopped(ahead[0]);
        if (this.isOver) {
          break;
        }

        void ahead.shift();
        if (!loaded) {
          this.stop('The songs wouldn\'t load.');
          break;
        }

        this.round++;
        fill();
        await this.ask(loaded.question, loaded.clip, ahead[0]);
        /* eslint-enable no-await-in-loop */
      }
    } finally {
      this.stop('');
      for (const waiting of ahead) {
        void waiting.then(loaded => {
          if (loaded) {
            this.player.closeClip(loaded.clip);
          }
        });
      }

      await release();
    }
  }

  /** Locks in an answer. The first one counts. */
  answer(userId: string, round: number, choice: number): void {
    if (this.phase !== 'asking' || round !== this.round || !this.question?.choices[choice]) {
      throw new Error('too late, that round is over');
    }

    if (!this.listeners().includes(userId)) {
      throw new Error('join my voice channel to play');
    }

    if (this.answers.has(userId)) {
      throw new Error(`you already picked ${this.question.choices[this.answers.get(userId)!]}`);
    }

    this.answers.set(userId, choice);
    if (this.listeners().every(id => this.answers.has(id))) {
      this.wake?.();
    } else {
      this.onChange();
    }
  }

  stop(reason: string): void {
    if (this.isOver) {
      return;
    }

    this.phase = 'over';
    this.endReason = reason;
    this.wake?.();
    this.onChange();
  }

  /** Opens the next clip that works, so it's ready before the round starts. */
  private async load(): Promise<Loaded> {
    for (let question = this.questions.shift(); question && !this.isOver; question = this.questions.shift()) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return {question, clip: await this.player.openClip(question.song, question.start, CLIP_SECONDS)};
      } catch (error: unknown) {
        console.warn(`Skipping a quiz song that won't load: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    return null;
  }

  private async ask(question: QuizQuestion, clip: AudioResource, next?: Promise<Loaded>): Promise<void> {
    this.question = question;
    this.played.push(question);
    this.answers.clear();
    this.gained.clear();
    this.phase = 'asking';
    this.deadline = Date.now() + (ANSWER_SECONDS * 1000);
    this.audio.play(clip);
    this.onChange();
    try {
      await this.wait(ANSWER_SECONDS);
      if (this.isOver) {
        return;
      }

      this.score(question);
      this.phase = 'reveal';
      this.deadline = Date.now() + (REVEAL_SECONDS * 1000);
      this.onChange();
      await this.wait(REVEAL_SECONDS);
      // The song plays on until the next one is ready.
      await this.unlessStopped(next);
    } finally {
      this.audio.stop(true);
      this.player.closeClip(clip);
    }

    if (this.listeners().length === 0) {
      this.stop('Everyone left.');
    } else if (this.quiet >= QUIET_ROUNDS && this.round < this.rounds) {
      this.stop('Nobody was answering.');
    }
  }

  private score(question: QuizQuestion): void {
    this.quiet = this.answers.size === 0 ? this.quiet + 1 : 0;
    // A Map keeps the order people answered in.
    const right = [...this.answers].filter(([, choice]) => choice === question.answer).map(([userId]) => userId);
    for (const [place, userId] of right.entries()) {
      const points = POINTS[place] ?? 1;
      this.gained.set(userId, points);
      this.scores.set(userId, (this.scores.get(userId) ?? 0) + points);
    }
  }

  /** Waits for something, but not longer than the quiz lasts. */
  private async unlessStopped<T>(work: Promise<T> | undefined): Promise<T | undefined> {
    if (this.isOver || !work) {
      return undefined;
    }

    return new Promise<T | undefined>((resolve, reject) => {
      this.wake = () => {
        resolve(undefined);
      };

      work.then(resolve, reject);
    });
  }

  private async wait(seconds: number): Promise<void> {
    if (this.isOver) {
      return;
    }

    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, seconds * 1000);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.wake = undefined;
  }
}
