import {ButtonStyle, ChatInputCommandInteraction, EmbedBuilder, escapeMarkdown, type Guild, type GuildMember, type GuildTextBasedChannel, type Message, MessageComponentInteraction, type VoiceChannel} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';
import {inject, injectable} from 'inversify';
import Command from './index.js';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import {MediaSource} from '../services/player-types.js';
import QuizGame, {buildQuestions, QUIZ_LENGTHS, quizChannels, type QuizPhase} from '../services/quiz.js';
import {getMemberVoiceChannel} from '../utils/channels.js';
import {fetchHistoryEntries, songToQuery} from '../utils/history.js';
import {memberName, resolveName, warmNames} from '../utils/member-names.js';
import {button, buttonRow} from '../utils/ui.js';

const PREFIX = 'quiz';
const DEFAULT_ROUNDS = 10;

/** What someone may see of a quiz: the answer only once the round is over. */
export interface QuizView {
  id: number;
  phase: QuizPhase;
  round: number;
  rounds: number;
  prompt: string;
  choices: string[];
  answer: number | null;
  reveal: string | null;
  mine: number | null;
  answered: string[];
  deadline: number;
  secondsLeft: number;
  scores: Array<{name: string; points: number; gained: number}>;
  endReason: string;
}

interface Running {
  id: number;
  guild: Guild;
  game: QuizGame;
}

const viewOf = ({id, guild, game}: Running, userId?: string): QuizView => {
  const isRevealed = game.phase === 'reveal';
  return {
    id,
    phase: game.phase,
    round: game.round,
    rounds: game.rounds,
    prompt: game.question?.prompt ?? '',
    choices: game.question?.choices ?? [],
    answer: isRevealed ? game.question!.answer : null,
    reveal: isRevealed ? game.question!.reveal : null,
    mine: (userId ? game.answers.get(userId) : undefined) ?? null,
    answered: [...game.answers.keys()].map(id => memberName(guild, id)),
    deadline: game.deadline,
    secondsLeft: Math.max(0, Math.ceil((game.deadline - Date.now()) / 1000)),
    scores: game.ranking.map(({userId, points}) => ({name: memberName(guild, userId), points, gained: game.gained.get(userId) ?? 0})),
    endReason: game.endReason,
  };
};

const points = (count: number) => `${count} point${count === 1 ? '' : 's'}`;

export const buildQuizMessage = (view: QuizView) => {
  const embed = new EmbedBuilder().setColor(view.phase === 'reveal' ? 0x1DB954 : 0x5865F2);
  const board = view.scores.slice(0, 10).map(({name, points: total}, index) => `${index + 1}. ${escapeMarkdown(name)} · ${points(total)}`);
  if (view.phase === 'over') {
    const [first] = view.scores;
    const tied = view.scores.filter(({points: total}) => total === first?.points);
    embed.setAuthor({name: 'Music quiz'}).setDescription([
      first ? `### 🏆 ${tied.map(({name}) => escapeMarkdown(name)).join(' and ')} ${tied.length > 1 ? 'tied' : 'won'} with ${points(first.points)}` : '### Quiz over, nobody scored',
      ...(view.endReason ? [escapeMarkdown(view.endReason)] : []),
      ...(board.length > 1 ? ['', ...board] : []),
    ].join('\n'));
    return {
      embeds: [embed],
      components: [buttonRow(
        button(`${PREFIX}:start:${view.rounds}`, {label: 'Play again', style: ButtonStyle.Success}),
        ...(view.round > 0 ? [button(`${PREFIX}:songs:${view.id}`, {label: 'Add these songs to the queue'})] : []),
      )],
    };
  }

  const stop = buttonRow(button(`${PREFIX}:stop:${view.id}`, {label: 'Stop quiz'}));
  if (view.phase === 'loading') {
    embed.setAuthor({name: 'Music quiz'}).setDescription(`### Get ready\n${view.rounds} songs you've played here. The first right answer gets 3 points, the second 2, everyone else 1.\n\nThe first song is loading.`);
    return {embeds: [embed], components: [stop]};
  }

  const right = view.scores.filter(({gained}) => gained > 0).sort((a, b) => b.gained - a.gained);
  embed.setAuthor({name: `Music quiz · song ${view.round} of ${view.rounds}`}).setDescription((view.phase === 'asking' ? [
    `### ${escapeMarkdown(view.prompt)}`,
    `Time's up <t:${Math.ceil(view.deadline / 1000)}:R>`,
    ...(view.answered.length > 0 ? [`Locked in: ${view.answered.map(name => escapeMarkdown(name)).join(', ')}`] : []),
  ] : [
    `### ${escapeMarkdown(view.reveal!)}`,
    right.length > 0 ? right.map(({name, gained}) => `${escapeMarkdown(name)} +${gained}`).join(', ') : 'Nobody got it.',
    ...(board.length > 0 ? ['', ...board] : []),
  ]).join('\n'));
  return {
    embeds: [embed],
    components: [
      // One per row, so long titles read like a list.
      ...view.choices.map((label, index) => buttonRow(button(`${PREFIX}:a:${view.id}:${view.round}:${index}`, {
        label, disabled: view.phase === 'reveal', style: index === view.answer ? ButtonStyle.Success : ButtonStyle.Secondary,
      }))),
      stop,
    ],
  };
};

/** Keeps one message up to date, and brings it back to the bottom for a new round if people have been chatting. */
class QuizMessage {
  private message?: Message;
  private shown = '';
  private work: Promise<void> = Promise.resolve();

  constructor(private readonly channel: GuildTextBasedChannel) {}

  async show(view: QuizView): Promise<void> {
    const payload = {...buildQuizMessage(view), allowedMentions: {parse: []}};
    const isNewRound = `${view.phase}:${view.round}` !== this.shown && view.phase !== 'reveal';
    this.shown = `${view.phase}:${view.round}`;
    this.work = this.work.catch(() => undefined).then(async () => {
      if (this.message && !(isNewRound && this.channel.lastMessageId !== this.message.id)) {
        await this.message.edit(payload);
        return;
      }

      const old = this.message;
      this.message = await this.channel.send(payload);
      await old?.delete().catch(() => undefined);
    });
    return this.work;
  }
}

/** /quiz and the Quiz button: clips from the server's own history, played in the voice channel. */
@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('quiz')
    .setDescription('music quiz: hear a clip of something you\'ve played here and race to name it')
    .addIntegerOption(option => option
      .setName('songs')
      .setDescription(`how many songs [default: ${DEFAULT_ROUNDS}]`)
      .addChoices(...QUIZ_LENGTHS.map(value => ({name: `${value} songs`, value}))));

  public readonly handledComponentPrefix = PREFIX;

  private readonly quizzes = new Map<string, Running>(); // By server; stays after it ends, for the results
  private readonly starting = new Set<string>();
  private nextId = 1;

  constructor(
    @inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager,
    @inject(TYPES.Services.AddQueryToQueue) private readonly addQueryToQueue: AddQueryToQueue,
  ) {}

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.startFrom(interaction, interaction.options.getInteger('songs') ?? DEFAULT_ROUNDS);
  }

  public async handleComponentInteraction(interaction: MessageComponentInteraction): Promise<void> {
    const [, action, id, round, choice] = interaction.customId.split(':');
    const guild = interaction.guild!;
    if (action === 'open') {
      await interaction.reply({
        content: 'I play clips of songs you\'ve added here, and everyone in the voice channel races to name them. Your queue waits and goes on afterwards.',
        components: [buttonRow(...QUIZ_LENGTHS.map(length => button(`${PREFIX}:start:${length}`, {label: `${length} songs`, style: length === DEFAULT_ROUNDS ? ButtonStyle.Success : ButtonStyle.Secondary})))],
        ephemeral: true,
      });
      return;
    }

    if (action === 'start') {
      await this.startFrom(interaction, Number(id));
      return;
    }

    const quiz = this.quizzes.get(guild.id);
    if (quiz?.id !== Number(id)) {
      throw new Error('that quiz is over');
    }

    if (action === 'a') {
      await resolveName(guild, interaction.user.id);
      quiz.game.answer(interaction.user.id, Number(round), Number(choice));
      await interaction.deferUpdate();
    } else if (action === 'stop') {
      this.stop(guild, interaction.user.id);
      await interaction.deferUpdate();
    } else if (action === 'songs') {
      await this.addQueryToQueue.addToQueue({
        interaction, query: '', queries: quiz.game.played.map(({song}) => songToQuery({source: MediaSource[song.source], url: song.url})),
        addToFrontOfQueue: false, shuffleAdditions: false, shouldSplitChapters: false, skipCurrentTrack: false,
      });
    }
  }

  /** The current or last quiz, as one person may see it (for the dashboard). */
  public view(guild: Guild, userId: string): QuizView | null {
    const quiz = this.quizzes.get(guild.id);
    return quiz ? viewOf(quiz, userId) : null;
  }

  public async answer(guild: Guild, userId: string, {id, round, choice}: {id: number; round: number; choice: number}): Promise<void> {
    const quiz = this.quizzes.get(guild.id);
    if (quiz?.id !== id) {
      throw new Error('that quiz is over');
    }

    await resolveName(guild, userId);
    quiz.game.answer(userId, round, choice);
  }

  public stop(guild: Guild, userId: string): void {
    const quiz = this.quizzes.get(guild.id);
    if (!quiz || quiz.game.isOver) {
      throw new Error('no quiz is on');
    }

    if (guild.members.cache.get(userId)?.voice?.channelId !== this.playerManager.get(guild.id).channelId) {
      throw new Error('join my voice channel to stop the quiz');
    }

    quiz.game.stop(`${memberName(guild, userId)} stopped it.`);
  }

  /** Starts a quiz in the person's voice channel, with its buttons in the given text channel. */
  public async start(guild: Guild, member: GuildMember, wanted: number, channel?: GuildTextBasedChannel): Promise<void> {
    const rounds = QUIZ_LENGTHS.includes(wanted) ? wanted : DEFAULT_ROUNDS;
    const voice = getMemberVoiceChannel(member)?.[0];
    if (!voice) {
      throw new Error('gotta be in a voice channel');
    }

    const player = this.playerManager.get(guild.id, voice.id);
    if (player.channelId && player.channelId !== voice.id) {
      throw new Error('I\'m busy in another voice channel');
    }

    if (this.starting.has(guild.id) || this.quizzes.get(guild.id)?.game.isOver === false) {
      throw new Error('a music quiz is already on');
    }

    this.starting.add(guild.id);
    try {
      const entries = await fetchHistoryEntries({guildId: guild.id, period: 'all'});
      await warmNames(guild, [...entries.map(entry => entry.requestedBy), ...voice.members.keys()]);
      const nameOf = (userId: string) => (guild.members.cache.has(userId) || memberName(guild, userId) !== 'someone' ? memberName(guild, userId) : undefined);
      const questions = buildQuestions(entries, rounds, nameOf);
      const post = channel ?? await this.addQueryToQueue.musicChannel(guild, player);
      if (!player.voiceConnection) {
        await player.waitIn(voice);
      }

      const listeners = () => {
        const room = player.channelId ? guild.channels.cache.get(player.channelId) as VoiceChannel | undefined : undefined;
        return room ? [...room.members.values()].filter(person => !person.user.bot).map(person => person.id) : [];
      };

      const message = new QuizMessage(post);
      const running: Running = {id: this.nextId++, guild, game: new QuizGame(player, questions, rounds, listeners, () => {
        void message.show(viewOf(running)).catch((error: unknown) => {
          console.warn(`Could not update the quiz message in guild ${guild.id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      })};
      // If the channel can't be posted in, say so now instead of playing clips nobody can answer.
      await message.show(viewOf(running));
      this.quizzes.set(guild.id, running);
      quizChannels.add(post.id);
      void running.game.run().catch((error: unknown) => {
        console.error(`The music quiz failed in guild ${guild.id}: ${error instanceof Error ? error.message : String(error)}`);
        running.game.stop('Something went wrong.');
      }).finally(() => {
        quizChannels.delete(post.id);
      });
    } catch (error: unknown) {
      player.leaveIfIdle();
      throw error;
    } finally {
      this.starting.delete(guild.id);
    }
  }

  private async startFrom(interaction: ChatInputCommandInteraction | MessageComponentInteraction, rounds: number): Promise<void> {
    const {channel} = interaction;
    if (!channel || !('send' in channel) || !('guild' in channel)) {
      throw new Error('start the quiz in a text channel');
    }

    await interaction.deferReply({ephemeral: true});
    const guild = interaction.guild!;
    await this.start(guild, await guild.members.fetch(interaction.user.id), rounds, channel as GuildTextBasedChannel);
    await interaction.deleteReply();
  }
}
