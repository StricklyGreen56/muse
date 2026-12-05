import {ButtonStyle, ComponentType} from 'discord.js';
import {truncate} from './string.js';

// Plain Discord API component objects (the same approach as the session card),
// which sidesteps type mismatches between bundled discord-api-types versions.
export type UiButton = {
  type: ComponentType.Button;
  custom_id: string;
  label?: string;
  emoji?: {name: string};
  style: ButtonStyle.Primary | ButtonStyle.Secondary | ButtonStyle.Success | ButtonStyle.Danger;
  disabled: boolean;
};

export type UiSelectOption = {label: string; value: string; description?: string; emoji?: {name: string}; default?: boolean};

export type UiSelect = {
  type: ComponentType.StringSelect;
  custom_id: string;
  placeholder: string;
  min_values: number;
  max_values: number;
  options: UiSelectOption[];
};

export type UiRow = {type: ComponentType.ActionRow; components: UiButton[] | [UiSelect]};

export const button = (customId: string, {label, emoji, style = ButtonStyle.Secondary, disabled = false}: {
  label?: string;
  emoji?: string;
  style?: UiButton['style'];
  disabled?: boolean;
}): UiButton => ({
  type: ComponentType.Button,
  custom_id: customId,
  ...(label ? {label: truncate(label, 80)} : {}),
  ...(emoji ? {emoji: {name: emoji}} : {}),
  style,
  disabled,
});

export const select = (customId: string, placeholder: string, options: UiSelectOption[], {multi = false} = {}): UiSelect => {
  const trimmed = options.slice(0, 25).map(option => ({
    ...option,
    label: truncate(option.label || '(untitled)', 100),
    value: option.value.slice(0, 100),
    ...(option.description ? {description: truncate(option.description, 100)} : {}),
  }));
  return {
    type: ComponentType.StringSelect,
    custom_id: customId,
    placeholder: truncate(placeholder, 150),
    min_values: 1,
    max_values: multi ? Math.max(1, trimmed.length) : 1,
    options: trimmed,
  };
};

export const buttonRow = (...buttons: UiButton[]): UiRow => ({type: ComponentType.ActionRow, components: buttons.slice(0, 5)});
export const selectRow = (menu: UiSelect): UiRow => ({type: ComponentType.ActionRow, components: [menu]});
