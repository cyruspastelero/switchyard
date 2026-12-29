// Debounced "view changed" notifier: recomputes the view and calls listeners only on change.

import { eventBus } from '../services/event-bus.ts';
import type { ContextsView } from './types.ts';

const TICK_MS = 15_000;
const DEBOUNCE_MS = 250;

export class ViewNotifier {
  private listeners: readonly ((view: ContextsView) => void)[] = [];
  private lastJson = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private expiry: ReturnType<typeof setTimeout> | null = null;
  private readonly onBus = (): void => this.schedule();

  private readonly compute: () => Promise<ContextsView>;

  constructor(compute: () => Promise<ContextsView>) {
    this.compute = compute;
  }

  /** Listen to agent activity and a periodic tick (status decays from working to idle with time). */
  start(): void {
    eventBus.on('agent:update', this.onBus);
    eventBus.on('event:new', this.onBus);
    this.tick = setInterval(() => this.schedule(), TICK_MS);
    this.tick.unref?.();
  }

  stop(): void {
    eventBus.off('agent:update', this.onBus);
    eventBus.off('event:new', this.onBus);
    if (this.tick) clearInterval(this.tick);
    if (this.timer) clearTimeout(this.timer);
    if (this.expiry) clearTimeout(this.expiry);
    this.timer = null;
    this.tick = null;
    this.expiry = null;
  }

  subscribe(fn: (view: ContextsView) => void): () => void {
    this.listeners = [...this.listeners, fn];
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  /** A newly connected dashboard can see an offline view before the next broadcast. */
  snapshotReceived(freshMs: number, reconnected: boolean): void {
    if (reconnected) this.lastJson = '';
    if (this.expiry) clearTimeout(this.expiry);
    this.expiry = setTimeout(() => {
      this.expiry = null;
      this.schedule();
    }, freshMs);
    this.expiry.unref?.();
    this.schedule();
  }

  /** One recompute for a burst of calls: a call while one is already waiting joins it. */
  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.compute().then(
        (view) => this.emitIfChanged(view),
        (err) => console.error('[contexts] view refresh failed:', err),
      );
    }, DEBOUNCE_MS);
    this.timer.unref?.();
  }

  private emitIfChanged(view: ContextsView): void {
    const json = JSON.stringify(view);
    if (json === this.lastJson) return;
    this.lastJson = json;
    this.listeners.forEach((fn) => fn(view));
  }
}
