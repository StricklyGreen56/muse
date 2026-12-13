import {describe, expect, it, vi} from 'vitest';

vi.mock('../src/inversify.config.js', () => ({default: {}}));
vi.mock('../src/utils/db.js', () => ({prisma: {}}));

const {keepEntryPointCommands} = await import('../src/bot.js');

describe('activity launch command', () => {
  it('keeps the Entry Point command so bulk command updates are accepted', async () => {
    const rest = {get: vi.fn(async () => [
      {id: '1', name: 'play', description: 'x', type: 1, application_id: 'a', version: 'v'},
      {id: '2', name: 'launch', description: '', type: 4, handler: 2, integration_types: [0], contexts: [0, 1, 2], application_id: 'a', version: 'v'},
    ])};
    expect(await keepEntryPointCommands(rest as never, 'a')).toEqual([
      {id: '2', name: 'launch', description: '', type: 4, handler: 2, integration_types: [0], contexts: [0, 1, 2]},
    ]);
    expect(rest.get).toHaveBeenCalledWith('/applications/a/commands');
  });

  it('carries on with none if Discord can\'t be asked', async () => {
    expect(await keepEntryPointCommands({get: async () => { throw new Error('down'); }} as never, 'a')).toEqual([]);
  });
});
