import {ContextMenuCommandBuilder, SlashCommandBuilder, SlashCommandSubcommandsOnlyBuilder} from '@discordjs/builders';
import {AutocompleteInteraction, ButtonInteraction, ChatInputCommandInteraction, MessageComponentInteraction, MessageContextMenuCommandInteraction, ModalSubmitInteraction} from 'discord.js';

export default interface Command {
  readonly slashCommand: Partial<SlashCommandBuilder | SlashCommandSubcommandsOnlyBuilder> & Pick<SlashCommandBuilder, 'toJSON'>;
  readonly handledButtonIds?: readonly string[];
  readonly requiresVC?: boolean | ((interaction: ChatInputCommandInteraction) => boolean);
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
  handleButtonInteraction?: (interaction: ButtonInteraction) => Promise<void>;
  handleAutocompleteInteraction?: (interaction: AutocompleteInteraction) => Promise<void>;
  // An entry under "Apps" when someone right-clicks a message.
  readonly messageMenu?: ContextMenuCommandBuilder;
  executeMessageMenu?: (interaction: MessageContextMenuCommandInteraction) => Promise<void>;
  // Buttons and select menus whose custom ID starts with `${prefix}:`.
  readonly handledComponentPrefix?: string;
  handleComponentInteraction?: (interaction: MessageComponentInteraction) => Promise<void>;
  // Modals whose custom ID starts with `${handledComponentPrefix}:`.
  handleModalSubmit?: (interaction: ModalSubmitInteraction) => Promise<void>;
  setCommands?: (commands: Command[]) => void;
}
