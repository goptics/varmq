import { PauseUnsupportedError } from "./errors.ts"
import type { PauseNotifier, QueuePauser } from "./storage/contract-types.ts"

/**
 * The pause of an in-memory storage: its dequeue hands out nothing while
 * set. Notifies hooks on every change, in order.
 */
export class PauseState implements QueuePauser, PauseNotifier {
  private at = 0 // epoch ms of the pause; 0 while running
  private hooks = new Set<(paused: boolean) => void>()

  /** Idempotent; the first pause time is kept. */
  pause(): void {
    if (this.at !== 0) return
    this.at = Date.now()
    this.notify()
  }

  /** Idempotent. */
  resume(): void {
    if (this.at === 0) return
    this.at = 0
    this.notify()
  }

  paused(): boolean {
    return this.at !== 0
  }

  /** Epoch ms of the pause, 0 while running. */
  pausedAt(): number {
    return this.at
  }

  onPauseChange(fn: (paused: boolean) => void): () => void {
    this.hooks.add(fn)
    return () => {
      this.hooks.delete(fn)
    }
  }

  private notify(): void {
    const paused = this.paused()
    for (const hook of [...this.hooks]) {
      if (!this.hooks.has(hook)) continue // cancelled by an earlier hook
      hook(paused)
    }
  }
}

function pauser(storage: unknown): QueuePauser | null {
  const s = storage as Partial<QueuePauser> | null
  return s && typeof s.pause === "function" && typeof s.resume === "function" && typeof s.paused === "function"
    ? (s as QueuePauser)
    : null
}

/** pause() on a queue handle's storage: PauseUnsupportedError when it cannot pause. */
export async function pauseQueue(storage: unknown): Promise<void> {
  const p = pauser(storage)
  if (!p) throw new PauseUnsupportedError()
  await p.pause()
}

export async function resumeQueue(storage: unknown): Promise<void> {
  const p = pauser(storage)
  if (!p) throw new PauseUnsupportedError()
  await p.resume()
}

/** True when the storage can pause: a batch of its jobs is then held while it is paused. */
export function canPause(storage: unknown): boolean {
  return pauser(storage) !== null
}

/** The queue's pause as this process last saw it; false for storage that cannot pause. */
export function isQueuePaused(storage: unknown): boolean {
  const p = pauser(storage)
  return p !== null && p.paused()
}

/**
 * Calls onResume on every resume of a PauseNotifier storage, from any
 * handle or process. Returns the cancel; a no-op for storage without one.
 */
export function onQueueResume(storage: unknown, onResume: () => void): () => void {
  const n = storage as Partial<PauseNotifier> | null
  if (!n || typeof n.onPauseChange !== "function") return () => {}
  return n.onPauseChange((paused) => {
    if (!paused) onResume()
  })
}
