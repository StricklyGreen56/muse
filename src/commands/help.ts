import {ChatInputCommandInteraction, EmbedBuilder} from 'discord.js';
import {injectable} from 'inversify';
import Command from './index.js';
import {SlashCommandBuilder} from '@discordjs/builders';

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName('help')
    .setDescription('shows all available commands');

  private commands: Command[] = [];

  public setCommands(commands: Command[]) {
    this.commands = commands;
  }

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const commandList = this.commands
      .map(c => `**/${c.slashCommand.name ?? ''}** — ${c.slashCommand.description ?? ''}`)
      .join('\n');

    const usage = [
      '**No commands needed**',
      'A server manager can post `/panel` once: it has buttons for playing, the queue, history, Wrapped and more, and it stays at the bottom of the channel.',
      '',
      '**Sound, radio and modes**',
      '`/effects` has bass boost, nightcore, slowed, 8D, speed, EQ, autoplay and 24/7. `/radio` plays live stations.',
      '',
      '**Likes, blends and the quiz**',
      'Press 👍 or 👎 on the card: autoplay learns what the people in the call enjoy. `/blend` mixes your taste with friends, `/quiz` plays clips to guess. Both are under **More** too.',
      '',
      '**Playing a file**',
      'Right-click (or hold) a message with a song file or link, then **Apps** → **Play this**. `/playfile` uploads one from your device.',
      '',
      '**Listening sessions**',
      'Add music with `/play`. Your confirmation is private; the shared card shows playback and controls.',
      'When the queue ends, the card keeps the songs that played. Use **View full history** for the complete list.',
      '',
      '**Favorites**',
      'A favorite saves a named search or track/playlist URL for this server, not audio or a copy of the queue.',
      'Create one with `/favorites create name:lofi query:lofi hip hop`, then play it with `/favorites use name:lofi`.',
      'Use `/favorites list` to see this server\'s favorites.',
      '',
      '**Leaving after the queue ends**',
      '`/config set-wait-after-queue-empties delay:60` waits 60 seconds before leaving voice.',
      'Set `delay:0` to never leave because the queue is empty. `/config set-leave-if-no-listeners` is a separate setting.',
    ].join('\n');

    // The list outgrew a message (2000 chars), so both parts are embeds (4096 each, 6000 together).
    await interaction.reply({
      embeds: [
        new EmbedBuilder().setColor(0x1DB954).setTitle('Commands').setDescription(commandList.slice(0, 4096)),
        new EmbedBuilder().setColor(0x1DB954).setTitle('How it works').setDescription(usage),
      ],
      ephemeral: true,
    });
  }
}
