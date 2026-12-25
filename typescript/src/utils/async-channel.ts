/**
 * An async-iterable channel. Push never blocks: past a finite capacity the new
 * value is dropped, so the receiver sees the oldest. Iterators end once the
 * channel is closed and drained.
 */
export class AsyncChannel<T> implements AsyncIterable<T> {
  private items: T[] = []
  private capacity: number
  private _closed = false
  private draining = false
  private waiters: Array<(result: IteratorResult<T>) => void> = []

  constructor(capacity = Number.POSITIVE_INFINITY) {
    this.capacity = capacity > 0 ? capacity : Number.POSITIVE_INFINITY
  }

  get size(): number {
    return this.items.length
  }

  get closed(): boolean {
    return this._closed
  }

  /** Appends a value. Returns false when it is dropped (full or closed); never blocks. */
  push(item: T): boolean {
    if (this._closed) return false
    if (this.draining) return true // consumed unseen

    const waiter = this.waiters.shift()
    if (waiter) {
      waiter({ value: item, done: false })
      return true
    }

    if (this.items.length >= this.capacity) return false
    this.items.push(item)
    return true
  }

  /** Discards every buffered and later value until close; iterators keep waiting for close. */
  drain(): void {
    this.items.length = 0
    this.draining = true
  }

  /** Ends every iterator once buffered values are read. Idempotent. */
  close(): void {
    if (this._closed) return
    this._closed = true
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined as never, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          const item = this.items.shift() as T
          return Promise.resolve({ value: item, done: false })
        }
        if (this._closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve))
      },
    }
  }
}
