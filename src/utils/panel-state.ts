import {randomBytes} from 'node:crypto';

const PANEL_TTL_MS = 60 * 60 * 1000;

/**
 * Discord custom IDs are capped at 100 characters, so interactive panels keep
 * their filters here and put only a short key in each button/menu ID.
 */
export default class PanelStore<T> {
  private readonly panels = new Map<string, {state: T; expiresAt: number}>();

  create(state: T): string {
    this.sweep();
    const id = randomBytes(5).toString('hex');
    this.panels.set(id, {state, expiresAt: Date.now() + PANEL_TTL_MS});
    return id;
  }

  get(id: string): T | undefined {
    const panel = this.panels.get(id);
    if (!panel || panel.expiresAt < Date.now()) {
      this.panels.delete(id);
      return undefined;
    }

    panel.expiresAt = Date.now() + PANEL_TTL_MS;
    return panel.state;
  }

  private sweep() {
    const now = Date.now();
    for (const [id, panel] of this.panels) {
      if (panel.expiresAt < now) {
        this.panels.delete(id);
      }
    }
  }
}

export const PANEL_EXPIRED = 'this panel expired (the bot restarted or it sat unused for an hour). Run the command again.';
