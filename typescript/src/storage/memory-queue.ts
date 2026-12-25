import { Log } from "./log.ts"
import { PauseState } from "../queue-pause.ts"
import type { PauseNotifier, QueuePauser } from "./contract-types.ts"
import type { CapacitySetter, IQueue } from "./interfaces.ts"

// A stored item with its dedup id. Plain enqueues store the item bare; only an id, or a
// null/undefined item (dequeue's empty marker), gets an Entry.
class Entry<J> {
  constructor(
    readonly value: J,
    readonly id: string,
  ) {}
}

type Slot<J> = J | Entry<J>
const unwrap = <J>(slot: Slot<J>): J => (slot instanceof Entry ? slot.value : slot)

/**
 * Built-in FIFO in-memory storage: an append-only log read by one consuming cursor.
 * enqueueOnce deduplicates by id while the item waits; the id frees up when dequeued or purged.
 */
export class MemoryQueue<J> implements IQueue<J>, CapacitySetter, QueuePauser, PauseNotifier {
  private _pause = new PauseState()

  private log = new Log<Slot<J>>()
  private consumer: ReturnType<Log<Slot<J>>["newConsumer"]>
  private ids: Set<string> | null = null

  constructor() {
    this.consumer = this.log.newConsumer()
  }

  setCapacity(capacity: number): void {
    this.log.setLimit(capacity)
  }

  len(): number {
    return this.consumer.len
  }

  enqueue(item: J): boolean {
    return this.log.append(item == null ? new Entry(item, "") : item) > 0
  }

  enqueueOnce(item: J, id: string): boolean {
    return this._enqueueOnce(item, id, false)
  }

  /** enqueueOnce past the capacity: workflow promotion ignores it. */
  enqueueOnceForce(item: J, id: string): boolean {
    return this._enqueueOnce(item, id, true)
  }

  private _enqueueOnce(item: J, id: string, force: boolean): boolean {
    if (this.ids?.has(id)) return false
    // The id travels with the entry: releasing must not depend on the item's shape.
    if (this.log.append(new Entry(item, id), force) === 0) return false
    ;(this.ids ??= new Set()).add(id)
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
    const slot = this.consumer.dequeue()
    if (slot === null) return null
    if (!(slot instanceof Entry)) return slot
    if (slot.id) this.ids?.delete(slot.id)
    return slot.value
  }

  values(): J[] {
    return this.consumer.values().map(unwrap)
  }

  purge(): void {
    this.consumer.purge()
    this.ids = null
  }

  close(): void {
    this.log.close()
  }
}
