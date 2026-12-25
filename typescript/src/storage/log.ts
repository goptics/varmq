/**
 * An append-only log read by independent cursors: the storage behind the in-memory FIFO
 * queue and topics.
 *
 * A cursor reads at its own position and only sees items appended after it was created.
 * A bounded log refuses an append once its slowest cursor holds the limit in unread items.
 * A consuming cursor clears each slot as it reads, turning the log into a FIFO queue; it
 * must be the log's only cursor. Consumed leading slots are compacted away, so memory
 * frees as the slowest cursor advances.
 */
export class Log<T> {
  private items: (T | undefined)[] = []
  private base = 0 // absolute offset of items[0]
  private head = 0 // absolute offset of the next append
  private cursors: Cursor<T>[] = []
  private limit: number
  private closed = false

  constructor(limit = 0) {
    this.limit = limit > 0 ? limit : 0
  }

  /** Bounds unread items for the slowest cursor; below 1 means unbounded. */
  setLimit(limit: number): void {
    this.limit = limit > 0 ? limit : 0
  }

  /** Refuses every later append; cursors keep reading what was stored. */
  close(): void {
    this.closed = true
  }

  /**
   * Appends an item and returns how many open cursors will read it. Stores
   * nothing and returns 0 when the log is closed, no cursor is open, or the
   * log is bounded and its slowest cursor already holds the limit (unless
   * `force`: a workflow promotion stores past the limit).
   */
  append(item: T, force = false): number {
    if (this.closed || this.cursors.length === 0) return 0
    if (!force && this.isFull()) return 0

    this.items.push(item)
    this.head++
    // Compaction needs >1024 dropped slots; checking every 1024 appends skips a cursor scan per append.
    if ((this.head & 1023) === 0) this.compact()
    return this.cursors.length
  }

  /** Whether an append would be refused for lack of room. False with no cursors. */
  isFull(): boolean {
    if (this.limit === 0 || this.cursors.length === 0) return false
    return this.head - this.slowestOffset() >= this.limit
  }

  /** A cursor positioned at the head: reads only items appended after this call. */
  newCursor(): Cursor<T> {
    for (const c of this.cursors) {
      if (c.consuming) throw new Error("varmq: a consuming log takes no other cursors")
    }
    const cursor = new Cursor<T>(this, false)
    this.cursors.push(cursor)
    return cursor
  }

  /** The log's only cursor: clears each slot as it reads, making a FIFO queue. */
  newConsumer(): Cursor<T> {
    if (this.cursors.length > 0) throw new Error("varmq: a consuming cursor must be the log's first cursor")
    const cursor = new Cursor<T>(this, true)
    this.cursors.push(cursor)
    return cursor
  }

  get headOffset(): number {
    return this.head
  }

  slotAt(offset: number): T | undefined {
    return this.items[offset - this.base]
  }

  clearSlot(offset: number): void {
    this.items[offset - this.base] = undefined
  }

  detach(cursor: Cursor<T>): void {
    const i = this.cursors.indexOf(cursor)
    if (i >= 0) {
      this.cursors.splice(i, 1)
      this.compact()
    }
  }

  private slowestOffset(): number {
    let slowest = Number.POSITIVE_INFINITY
    for (const c of this.cursors) slowest = Math.min(slowest, c.offset)
    return slowest
  }

  // Amortized O(1): waits until at least 1024 slots and half the array are behind the slowest cursor.
  private compact(): void {
    if (this.cursors.length === 0) {
      // Nobody can read the rest: free it (a Topic keeps no payloads after its last subscriber).
      this.items = []
      this.base = this.head
      return
    }
    const drop = this.slowestOffset() - this.base
    if (drop > 1024 && drop >= this.items.length / 2) {
      this.items.splice(0, drop)
      this.base += drop
    }
  }
}

export class Cursor<T> {
  private log: Log<T>
  private _offset = 0
  private _closed = false
  /** True for a log's consuming cursor: clears each slot it reads. */
  readonly consuming: boolean

  constructor(log: Log<T>, consuming: boolean) {
    this.log = log
    this.consuming = consuming
    this._offset = log.headOffset
  }

  get offset(): number {
    return this._offset
  }

  /** Items this cursor has not read; 0 once closed. */
  get len(): number {
    if (this._closed) return 0
    return Math.max(0, this.log.headOffset - this._offset)
  }

  get closed(): boolean {
    return this._closed
  }

  /** The next unread item, or null when none is waiting. */
  dequeue(): T | null {
    if (this._closed || this._offset >= this.log.headOffset) return null

    const item = this.log.slotAt(this._offset)
    if (this.consuming) this.log.clearSlot(this._offset)
    this._offset++
    return item as T
  }

  /** A copy of the unread items without consuming them. */
  values(): T[] {
    if (this._closed) return []
    const out: T[] = []
    for (let offset = this._offset; offset < this.log.headOffset; offset++) {
      out.push(this.log.slotAt(offset) as T)
    }
    return out
  }

  /**
   * Skips every item not read yet. A consuming cursor clears the slots it skips; a
   * reading cursor jumps to the head, leaving the payloads for the other cursors.
   */
  purge(): void {
    if (this._closed) return
    const end = this.log.headOffset
    if (this.consuming) {
      for (let offset = this._offset; offset < end; offset++) this.log.clearSlot(offset)
    }
    this._offset = end
  }

  /** Detaches the cursor so it no longer holds items. Idempotent. */
  close(): void {
    if (this._closed) return
    this._closed = true
    this.log.detach(this)
  }
}
