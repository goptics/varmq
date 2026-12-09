import { Heap } from "../utils/heap.ts"
import { PauseState } from "../queue-pause.ts"
import type { PauseNotifier, QueuePauser } from "./contract-types.ts"
import type { CapacitySetter, IPriorityQueue } from "./interfaces.ts"

interface Entry<J> {
  value: J
  priority: number
  seq: number
  /** The dedup id the entry was enqueued under; empty when it has none. */
  id: string
}

/**
 * Built-in priority in-memory storage: a binary min-heap ordered by priority, then
 * insertion order. enqueueOnce deduplicates by id while the item waits.
 */
export class MemoryPriorityQueue<J> implements IPriorityQueue<J>, CapacitySetter, QueuePauser, PauseNotifier {
  private _pause = new PauseState()

  private heap = new Heap<Entry<J>>((a, b) => a.priority - b.priority || a.seq - b.seq)
  private seq = 0
  private capacity = 0
  private ids: Set<string> | null = null
  private closed = false

  setCapacity(capacity: number): void {
    this.capacity = Math.max(0, capacity)
  }

  len(): number {
    return this.heap.size
  }

  enqueue(item: J, priority: number): boolean {
    return this._enqueue(item, priority, "")
  }

  enqueueOnce(item: J, priority: number, id: string): boolean {
    return this._enqueue(item, priority, id)
  }

  /** enqueueOnce past the capacity: workflow promotion ignores it. */
  enqueueOnceForce(item: J, priority: number, id: string): boolean {
    return this._enqueue(item, priority, id, true)
  }

  private _enqueue(item: J, priority: number, id: string, force = false): boolean {
    if (this.closed) return false
    if (!force && this.capacity > 0 && this.heap.size >= this.capacity) return false

    if (id !== "") {
      if (this.ids?.has(id)) return false
      ;(this.ids ??= new Set()).add(id)
    }

    this.heap.push({ value: item, priority, seq: this.seq++, id })
    return true
  }

  /** Stops dequeue handing out items until resume; adds still land. */
  pause(): void {
    this._pause.pause()
  }

  resume(): void {
    this._pause.resume()
  }

  paused(): boolean {
    return this._pause.paused()
  }

  /** Epoch ms of the pause, 0 while running (QueueStats.pausedAt). */
  pausedAt(): number {
    return this._pause.pausedAt()
  }

  onPauseChange(fn: (paused: boolean) => void): () => void {
    return this._pause.onPauseChange(fn)
  }

  dequeue(): J | null {
    if (this._pause.paused()) return null
    const entry = this.heap.pop()
    if (!entry) return null

    if (entry.id) this.ids?.delete(entry.id)
    return entry.value
  }

  /** The waiting items in hand-out order (priority, then insertion), without consuming them. */
  values(): J[] {
    return [...this.heap.raw]
      .sort((a, b) => a.priority - b.priority || a.seq - b.seq)
      .map((entry) => entry.value)
  }

  purge(): void {
    this.heap.clear()
    this.ids = null
  }

  close(): void {
    this.closed = true
  }
}
