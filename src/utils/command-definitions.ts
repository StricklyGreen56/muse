import type Command from '../commands/index.js';

/** Everything to register with Discord: each slash command, plus its right-click entry if it has one. */
export const commandDefinitions = (commands: Command[]): Array<Pick<Command['slashCommand'], 'toJSON'>> => [
  ...commands.map(command => command.slashCommand),
  ...commands.flatMap(command => (command.messageMenu ? [command.messageMenu as unknown as Pick<Command['slashCommand'], 'toJSON'>] : [])),
];
