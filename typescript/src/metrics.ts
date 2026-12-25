/** Job outcome counters for a worker: completed, successful and failed. */
export class Metrics {
  private _completed = 0
  private _successful = 0
  private _failed = 0

  /** Jobs that finished processing, successful and failed alike. */
  get completed(): number {
    return this._completed
  }

  /** Jobs whose handler returned without an error. */
  get successful(): number {
    return this._successful
  }

  /** Jobs whose handler threw, rejected, or returned an error. */
  get failed(): number {
    return this._failed
  }

  /** Resets every counter to zero. */
  reset(): void {
    this._completed = 0
    this._successful = 0
    this._failed = 0
  }

  /** @internal */
  incCompleted(): void {
    this._completed++
  }

  /** @internal */
  incSuccessful(): void {
    this._successful++
  }

  /** @internal */
  incFailed(): void {
    this._failed++
  }
}
