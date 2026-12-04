/** A promise with exposed resolve/reject. */
export class Deferred<T = void> {
  resolve!: (value: T) => void
  reject!: (error: unknown) => void
  readonly promise: Promise<T>

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve
      this.reject = reject
    })
  }
}

/** Countdown latch: done() counts one off, wait() resolves at zero. The count never goes below zero. */
export class Countdown {
  private _count: number
  private deferred = new Deferred<void>()
  private resolved = false

  constructor(count: number) {
    this._count = count > 0 ? count : 0
    if (this._count === 0) {
      this.resolved = true
      this.deferred.resolve()
    }
  }

  get count(): number {
    return this._count
  }

  /** Counts one off. Returns true when this call brought the count to zero. */
  done(): boolean {
    if (this._count === 0) return false
    this._count--
    if (this._count === 0 && !this.resolved) {
      this.resolved = true
      this.deferred.resolve()
      return true
    }
    return false
  }

  wait(): Promise<void> {
    return this.deferred.promise
  }
}
