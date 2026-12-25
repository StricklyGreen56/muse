import {aiMixReady} from '../services/ai-mix-ready.js';
import {button, buttonRow, type UiRow} from './ui.js';

/** The buttons behind More that work whether or not something is playing. */
export const moreRows = (): UiRow[] => [
  buttonRow(
    button('pl:open:list', {label: 'Playlists'}),
    button('radio:open', {label: 'Radio'}),
    button('fx:open', {label: 'Sound'}),
    button('blend:open', {label: 'Blend'}),
    button('quiz:open', {label: 'Quiz'}),
  ),
  buttonRow(
    button('hist:open:songs', {label: 'History'}),
    button('hist:open:sessions', {label: 'Sessions'}),
    button('hist:open:stats', {label: 'Stats'}),
    button('wrap:open:server', {label: 'Wrapped'}),
    ...(aiMixReady() ? [button('mix:open', {label: 'AI Mix'})] : []),
  ),
];
