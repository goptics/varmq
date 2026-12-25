import { AsyncChannel } from "./utils/async-channel.ts"
import { asError } from "./utils/error.ts"
import { workerStateError, WorkerStateError, WorkflowNotFoundError } from "./errors.ts"
import { noStoreDue, unregisterPoker, type QueuePoker } from "./workflow/registry.ts"
import type { WorkflowStore } from "./workflow/store.ts"
import { RunRegistry } from "./job/cancel.ts"
import { safeConcurrency, safeRetention, defaults, type WorkerOptions } from "./config.ts"
import { SourceManager, TopicSource, type AckSource, type Source } from "./source.ts"
import { Metrics } from "./metrics.ts"
import {
  ParkedStore,
  batchBudget,
  batchSize,
  closePurged,
  isHeld,
  isStale,
  maxBatch,
  maxCredit,
  type ParkHook,
  type PurgeState,
  type Stamp,
} from "./dispatch-batch.ts"
import { instanceChanged } from "./inspection/instance.ts"
import { isQueueInspector, queueRegistry, registerQueue, workerRegistry } from "./inspection/registry.ts"
import type { MemQueueInspector } from "./inspection/memory.ts"
import type { WorkerSourceInfo } from "./inspection/registry.ts"
import { QueuedJob, type Job } from "./job/handles.ts"
import type { JobCell } from "./job/job.ts"
import { waitForCondition, type WaitOptions } from "./wait.ts"
import type { Strategy, WorkerStatus } from "./types.ts"

const lowestPriority = Number.MAX_SAFE_INTEGER

// credit passes in a row that may start nothing before the source goes dry; bounds one wake on poison payloads
const maxBarrenPasses = 64

/** The lifecycle and info surface of a worker. */
export interface AnyWorker {
  readonly name: string
  readonly status: WorkerStatus
  readonly isRunning: boolean
  readonly isIdle: boolean
  readonly isActive: boolean
  readonly isPaused: boolean
  readonly isStopped: boolean
  readonly numProcessing: number
  /** A synchronous hint that may lag remote or shared sources; see numPendingExact. */
  readonly numPending: number
  readonly numConcurrency: number
  /** Free concurrency slots. */
  readonly numIdleWorkers: number
  readonly metrics: Metrics
  readonly signal: AbortSignal
  errs(): AsyncIterable<Error>
  start(): void
  stop(): void
  pause(): void
  resume(): void
  restart(): Promise<void>
  tunePool(concurrency: number): void
  numPendingExact(): Promise<number>
  pauseAndWait(options?: WaitOptions): Promise<void>
  waitAndPause(options?: WaitOptions): Promise<void>
  stopAndWait(options?: WaitOptions): Promise<void>
  waitAndStop(options?: WaitOptions): Promise<void>
  wait(options?: WaitOptions): Promise<void>
  waitUntilIdle(options?: WaitOptions): Promise<void>
  waitUntilPaused(options?: WaitOptions): Promise<void>
  waitUntilStopped(options?: WaitOptions): Promise<void>
}

/**
 * The shared base of Worker, ErrWorker and ResultWorker: state machine,
 * dispatcher, waits and error reporting. Concurrency bounds in-flight handlers.
 */
export abstract class WorkerCore implements AnyWorker {
  readonly name: string

  private concurrency: number
  private strategy: Strategy
  private _jobIdGenerator: () => string
  private errorHandler: ((worker: WorkerCore, error: Error) => void) | null
  private userSignal: AbortSignal | null
  private invoke: (job: JobCell<any, any>, view: Job<any>) => Promise<void> | void

  private _status: WorkerStatus = "Initiated"
  private busy = 0 // slots in use: in-flight asynchronous pops plus running batches
  // jobs slots took into batches and have not reached: pending, but neither stored nor parked
  private buffered = 0
  private parked = new ParkedStore()
  private dispatched = 0
  private jobNanos = 0
  private parkHook: ParkHook = { drop: (state) => this.dropParked(state) }
  private sources: SourceManager
  private _metrics = new Metrics()
  private errors = new AsyncChannel<Error>(1) // a full buffer drops the new error
  private controller = new AbortController()
  private waiters = new Set<() => void>()
  private pulling = false
  private repull = false // a notify() arrived while a pull was in flight: run one more pass
  private abortListener: (() => void) | null = null
  private runs = new RunRegistry((error) => this.reportError(error))
  // the registry holds pokers weakly; this set keeps them alive
  private pokers = new Set<QueuePoker>()
  private queueIds = new Set<string>()
  private memQueues = new Map<string, MemQueueInspector>()
  private stoppedRetentionMs: number
  private retentionTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    invoke: (job: JobCell<any, any>, view: Job<any>) => Promise<void> | void,
    handler: WorkerOptions | number | undefined,
  ) {
    const options: WorkerOptions = typeof handler === "number" ? { concurrency: handler } : (handler ?? {})
    this.invoke = invoke
    this.name = options.name ?? ""
    this.concurrency =
      options.concurrency !== undefined ? safeConcurrency(options.concurrency) : defaults.concurrency
    this.strategy = options.strategy ?? defaults.strategy
    this._jobIdGenerator = options.jobIdGenerator ?? defaults.jobIdGenerator
    this.errorHandler = options.errorHandler ?? defaults.errorHandler
    this.userSignal = options.signal ?? defaults.signal
    this.stoppedRetentionMs =
      options.stoppedRetentionMs !== undefined ? safeRetention(options.stoppedRetentionMs) : defaults.stoppedRetentionMs
    this.sources = new SourceManager(this.strategy)

    if (options.autoRun !== false) this.start()
  }

  get status(): WorkerStatus {
    return this._status
  }

  get isRunning(): boolean {
    return this._status === "Running"
  }

  get isIdle(): boolean {
    return this._status === "Idle"
  }

  /** Idle or Running: started and not paused or stopping. */
  get isActive(): boolean {
    return this._status === "Running" || this._status === "Idle"
  }

  get isPaused(): boolean {
    return this._status === "Paused"
  }

  get isStopped(): boolean {
    return this._status === "Stopped"
  }

  /** Slots in use; a slot running a batch counts once. Never above numConcurrency. */
  get numProcessing(): number {
    return this.busy
  }

  /**
   * Jobs not yet started: waiting in sources, held in a running slot's batch,
   * or parked by a stop or pause. For acknowledgeable sources the source part
   * is a cached hint; use numPendingExact() when the count must be right.
   */
  get numPending(): number {
    return this.sources.len + this.parked.unheld() + this.buffered
  }

  /** Exact waiting count: reads remote storages instead of trusting the hint. */
  async numPendingExact(): Promise<number> {
    let stored: number
    try {
      stored = await this.sources.exactLen()
    } catch (error) {
      this.reportError(asError(error))
      stored = this.sources.len
    }
    return stored + this.parked.unheld() + this.buffered
  }

  /** @internal Seeds the measured per-job cost so tests can make batching deterministic. */
  seedJobNanos(ns: number): void {
    this.jobNanos = ns
  }

  /** Upper bound on jobs processed at once. */
  get numConcurrency(): number {
    return this.concurrency
  }

  /** Free concurrency slots. 0 before the first start and once stopped. Inspection only. */
  get numIdleWorkers(): number {
    const s = this._status
    if (s === "Initiated" || s === "Stopped") return 0
    return Math.max(0, this.concurrency - this.busy)
  }

  get metrics(): Metrics {
    return this._metrics
  }

  /** Aborted when the worker stops or restarts. Pass it to fetches and timers so they cancel with the worker. */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /**
   * Iterates handler failures and internal errors. The buffer holds one
   * error and drops new ones when full; use errorHandler to see every error.
   */
  errs(): AsyncIterable<Error> {
    return this.errors
  }

  /** Starts an Initiated or Stopped worker. Throws from any other state. */
  start(): void {
    const s = this._status
    if (s === "Idle" || s === "Running") throw workerStateError(s)
    if (s !== "Initiated" && s !== "Stopped") throw workerStateError(s)

    // fresh signal per start
    this.controller = new AbortController()
    if (this.userSignal) {
      if (this.userSignal.aborted) {
        // user signal already aborted: Stopped at once, still listed
        this._status = "Stopped"
        this.controller.abort()
        this.register()
        this.scheduleRetention()
        this.broadcast()
        this.lifecycleChanged()
        return
      }
      // stop() ignores Stopped and Stopping, so an abort from any status is safe
      this.abortListener = () => this.stop()
      this.userSignal.addEventListener("abort", this.abortListener, { once: true })
    }

    this._status = "Idle"
    this.register()
    this.broadcast()
    this.notify()
    this.lifecycleChanged()
  }

  /**
   * Graceful stop: running jobs finish, queued jobs stay for a restart.
   * Idempotent. Reaches Stopped once the last running job finishes.
   */
  stop(): void {
    const s = this._status
    if (s === "Stopped" || s === "Stopping") return
    if (s !== "Running" && s !== "Idle" && s !== "Pausing" && s !== "Paused") throw workerStateError(s)

    this._status = "Stopping"
    this.controller.abort()
    this.detachAbortListener()
    if (this.busy === 0) {
      this._status = "Stopped"
      this.scheduleRetention()
      this.broadcast()
    }
    this.lifecycleChanged()
  }

  private detachAbortListener(): void {
    if (this.abortListener) {
      this.userSignal?.removeEventListener("abort", this.abortListener)
      this.abortListener = null
    }
  }

  /** Graceful pause: running jobs finish, queued jobs stay. Idempotent while Paused or Pausing. */
  pause(): void {
    const s = this._status
    if (s === "Paused" || s === "Pausing") return

    if (s === "Idle") {
      this._status = "Paused"
      this.broadcast()
      this.lifecycleChanged()
      return
    }

    if (s === "Running") {
      this._status = "Pausing"
      if (this.busy === 0) {
        this._status = "Paused"
        this.broadcast()
      }
      this.lifecycleChanged()
      return
    }

    throw workerStateError(s)
  }

  /** Resumes a paused worker. No-op while already active. */
  resume(): void {
    if (this._status === "Paused") {
      this._status = "Idle"
      this.broadcast()
      this.notify()
      this.lifecycleChanged()
      return
    }
    if (this.isActive) return
    throw workerStateError(this._status)
  }

  /** Stops, waits for the stop to finish, and starts again; queued jobs are kept. */
  async restart(): Promise<void> {
    this.stop()
    await this.waitUntilStopped()
    this.start()
  }

  /** Changes concurrency on the fly. Throws while not active. */
  tunePool(concurrency: number): void {
    if (!this.isActive) throw workerStateError(this._status)

    const next = safeConcurrency(concurrency)
    if (next === this.concurrency) {
      throw new WorkerStateError("same-concurrency", "worker already has the same concurrency")
    }

    const grew = next > this.concurrency
    this.concurrency = next
    if (grew) this.notify()
    this.lifecycleChanged()
  }

  pauseAndWait(options?: WaitOptions): Promise<void> {
    this.pause()
    return this.waitUntilPaused(options)
  }

  waitAndPause(options?: WaitOptions): Promise<void> {
    return this.wait(options).then(() => this.pause())
  }

  stopAndWait(options?: WaitOptions): Promise<void> {
    this.stop()
    return this.waitUntilStopped(options)
  }

  waitAndStop(options?: WaitOptions): Promise<void> {
    return this.wait(options).then(() => this.stop())
  }

  /**
   * Resolves when no job is running or pending. While Paused, Pausing,
   * Stopping or Stopped it waits only for running jobs.
   */
  wait(options?: WaitOptions): Promise<void> {
    return this.waitFor(() => this.drained(), options)
  }

  /** Resolves once the worker is Idle with nothing pending or processing. */
  waitUntilIdle(options?: WaitOptions): Promise<void> {
    return this.waitFor(() => this.idle(), options)
  }

  /** Resolves once the worker reaches Paused. Hangs if a stop comes instead. */
  waitUntilPaused(options?: WaitOptions): Promise<void> {
    return this.waitFor(() => this._status === "Paused", options)
  }

  /** Resolves once the worker reaches Stopped. */
  waitUntilStopped(options?: WaitOptions): Promise<void> {
    return this.waitFor(() => this._status === "Stopped", options)
  }

  private async drained(): Promise<boolean> {
    const s = this._status
    if (s !== "Running" && s !== "Idle") return this.busy === 0
    if (this.busy !== 0) return false
    if ((await this.numPendingExact()) !== 0) return false
    // a dispatch may have reserved during the async read
    return this.busy === 0
  }

  private async idle(): Promise<boolean> {
    if (this._status !== "Idle" || this.busy !== 0) return false
    if ((await this.numPendingExact()) !== 0) return false
    return this._status === "Idle" && this.busy === 0
  }

  notify(): void {
    if (!this.isActive) return
    if (!this.sources.isSync) {
      void this.pullAsync()
      return
    }

    // parked jobs count as work even with empty sources
    while (this.isActive && this.busy < this.concurrency && this.sources.len + this.parked.unheld() > 0) {
      if (!this.processNext()) break
    }
  }

  // hands the next batch to a free slot; reserved before the pop so waits and pause never see a gap
  private processNext(): boolean {
    const k = this.planBatch()
    if (!this.reserve()) return false

    // parked jobs were taken before anything in the sources
    const parked = this.parked.unpark(k)
    if (parked) {
      this.startSlot(parked.jobs, parked.stamp)
      return true
    }

    const jobs: JobCell[] = []
    try {
      while (jobs.length < k) {
        const job = this.sources.next()
        if (job === null) break
        if (job.isClosed) continue // closed while it waited: nothing to run or count
        job.counter?.taken(1)
        jobs.push(job)
      }
    } catch (error) {
      // a throwing source must not strand the reservation; jobs already taken still run
      this.reportError(asError(error))
    }
    if (jobs.length === 0) {
      this.release()
      return false
    }

    // stamp after the fill so a job added after a purge is not taken for a purged one
    const state = this.sources.purgeState
    let stamp: Stamp | null = null
    if (state !== null) {
      stamp = { state, epoch: state.gen, seq: this.dispatched, hold: this.sources.hold }
      this.dispatched += jobs.length
    }
    this.startSlot(jobs, stamp)
    return true
  }

  // backlog split over slots, capped by the hand-off budget (skipped at concurrency 1) and the source's maxBatch
  private planBatch(): number {
    const pending = this.sources.len + this.parked.unheld()
    const shares = Math.min(this.concurrency, pending)
    const budget = this.concurrency > 1 ? batchBudget(this.jobNanos, this.concurrency) : maxBatch
    return Math.min(batchSize(pending, shares), budget, this.sources.maxBatch)
  }

  private startSlot(jobs: JobCell[], stamp: Stamp | null): void {
    this.buffered += jobs.length - 1
    void this.runSlot(jobs, stamp)
  }

  // counted before the pop so waits and pause never see a gap; a pause or stop mid-pop does not drop the job
  private reserve(): boolean {
    if (this._status !== "Running" && this._status !== "Idle") return false
    this.busy++
    if (this._status === "Idle") this._status = "Running"
    return true
  }

  private release(): void {
    this.busy--
    this.settle()
  }

  // The first job always runs (the slot counted it). Before each later job a
  // purged job is closed, and a halting worker or paused queue parks the rest
  // before the slot frees, so Paused/Stopped are reached with the tail accounted for.
  // The first handler starts on a microtask so add() returns before handler code runs.
  // The per-job body stays inline: a nested async method adds a promise per job.
  private async runSlot(jobs: JobCell[], stamp: Stamp | null): Promise<void> {
    const start = performance.now()
    let ran = 0
    try {
      for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i]!
        if (stamp !== null && isStale(stamp)) {
          // purged after it was taken
          if (i > 0) this.buffered--
          closePurged(job)
          continue
        }
        if (i > 0) {
          if (stamp !== null && (!this.isActive || isHeld(stamp))) {
            const rest = jobs.slice(i)
            this.buffered -= rest.length
            this.parked.park(rest, { ...stamp, seq: stamp.seq + i })
            break
          }
          this.buffered--
        }

        // track before the hand-off tick so a cancel between pop and start still reaches the job
        const untrack = this.runs.track(job)
        const counter = job.counter
        const untrackMem = counter ? counter.track(job) : null
        if (i === 0) await Promise.resolve()

        let started = false
        try {
          // a workflow task its workflow no longer wants ends cancelled without running
          const skipped = !job.isClosed && job.taskTag() !== undefined && !(await this.runnable(job))
          if (skipped) {
            if (!job.taskMissingStore) job.skipTask("workflow cancelled")
          } else if (job.startProcessing()) {
            started = true
            try {
              const ran = this.invoke(job, new QueuedJob(job))
              if (ran != null && typeof (ran as PromiseLike<void>).then === "function") await ran // sync handlers skip a microtask
              job.succeed()
              this._metrics.incSuccessful()
            } catch (error) {
              const err = job.sendError(asError(error))
              this.reportError(err)
              this._metrics.incFailed()
            }
            job.finish()
          }
        } finally {
          try {
            const closed = job.closeInternal()
            if (closed instanceof Promise) await closed
          } catch (error) {
            // storage refused the ack: report it; the job stays open
            this.reportError(asError(error))
          }
          if (started) {
            this._metrics.incCompleted()
            ran++
          }

          untrack()
          untrackMem?.()
          counter?.taken(-1)
        }
      }
    } finally {
      // average over jobs that ran so a mostly parked batch does not look cheap
      if (ran > 0) this.jobNanos = Math.max(1, Math.round(((performance.now() - start) * 1e6) / ran))
      this.busy--
      this.afterProcessing()
    }
  }

  private dropParked(state: PurgeState): void {
    if (this.parked.dropState(state) > 0) this.broadcast() // fewer pending: a wait may be done
  }

  // Pre-run check: false when the workflow cancelled, ended or lost the task, or a durable
  // task has no registered store (held, never acked). Other store errors run the task:
  // delivery is at-least-once and a store that cannot answer could not finish it anyway.
  private async runnable(job: JobCell<any, any>): Promise<boolean> {
    const tag = job.taskTag()!
    if (job.taskMissingStore) {
      if (noStoreDue(tag.scope!)) {
        this.reportError(
          new Error(
            `varmq: no workflow store for scope ${tag.scope}: create the storage's workflow store (register its WorkflowStore with registerWorkflowStore)`,
          ),
        )
      }
      return false
    }
    const store = tag.store as WorkflowStore | undefined
    if (!store) return true
    try {
      return await store.runnable(tag.wf, tag.task, tag.undo === true)
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) return false
      this.reportError(
        new Error(`varmq: workflow ${tag.wf} task ${tag.task}: pre-run check: ${asError(error).message}`, { cause: error }),
      )
      return true
    }
  }

  private settle(): void {
    if (this.busy !== 0) return
    const was = this._status
    if (was === "Running") this._status = "Idle"
    else if (was === "Pausing") this._status = "Paused"
    else if (was === "Stopping") {
      this._status = "Stopped"
      this.scheduleRetention()
    }
    this.broadcast()
    // Idle/Running flips are not lifecycle changes
    if (was === "Pausing" || was === "Stopping") this.lifecycleChanged()
  }

  private afterProcessing(): void {
    this.settle()
    this.notify()
  }

  // Serialized pull loop for async sources: parked jobs first, then credit dispatch
  // for a lone batch source, else one pop per slot.
  private async pullAsync(): Promise<void> {
    if (this.pulling) {
      // rerun once more so a notify between the last empty pop and loop exit is not lost
      this.repull = true
      return
    }
    this.pulling = true
    try {
      let barren = 0 // consecutive credit passes that started no job
      do {
        this.repull = false
        while (this.isActive && this.busy < this.concurrency) {
          const credit = this.parked.unheld() === 0 ? this.sources.creditSource : null
          if (credit !== null) {
            const took = await this.creditPass(credit)
            if (took === null) break
            // a pop of only unrunnable items leaves more behind: pass again, up to a cap
            barren = took ? 0 : barren + 1
            if (barren >= maxBarrenPasses) {
              credit.markDry() // the resync retries
              break
            }
            continue
          }

          if (!this.reserve()) break
          const parked = this.parked.unheld() > 0 ? this.parked.unpark(this.sources.maxBatch) : null
          if (parked) {
            this.startSlot(parked.jobs, parked.stamp)
            continue
          }

          let job: JobCell | null
          try {
            job = await this.sources.nextAsync()
          } catch (error) {
            // a throwing source must not strand the reservation or reject unhandled
            this.reportError(asError(error))
            this.release()
            break
          }
          if (job === null) {
            // no notify here or an empty source would spin; a real notify during the await set repull
            this.release()
            break
          }
          job.counter?.taken(1)
          void this.runSlot([job], null)
        }
      } while (this.repull && this.isActive)
    } finally {
      this.pulling = false
    }
  }

  // Credit dispatch: one storage call pops as many jobs as there are free slots
  // (up to maxCredit), one slot each. Nothing is buffered or parked: popped jobs are
  // unacked, so every one must start even if tunePool, pause or stop lands mid-pop,
  // or its visibility timeout hands it to another consumer. Slots are reserved before
  // the pop. Returns null to stop (dry or no slot), else whether a job started.
  private async creditPass(source: AckSource): Promise<boolean | null> {
    if (source.len === 0) return null // dry: the resync or a poke wakes us
    const credit = Math.min(this.concurrency - this.busy, maxCredit)
    let reserved = 0
    while (reserved < credit && this.reserve()) reserved++
    if (reserved === 0) return null

    let jobs: JobCell[]
    try {
      jobs = await source.nextBatchAsync(reserved)
    } catch (error) {
      this.reportError(asError(error))
      jobs = []
    }
    for (const job of jobs) void this.runSlot([job], null)
    for (let i = jobs.length; i < reserved; i++) this.release()
    return source.len > 0 ? jobs.length > 0 : null
  }

  broadcast(): void {
    for (const waiter of [...this.waiters]) waiter()
  }

  waitFor(condition: () => boolean | Promise<boolean>, options?: WaitOptions): Promise<void> {
    return waitForCondition(
      condition,
      (check) => {
        this.waiters.add(check)
        return () => {
          this.waiters.delete(check)
        }
      },
      options,
    )
  }

  reportError(error: Error): void {
    this.errors.push(error)
    try {
      this.errorHandler?.(this, error)
    } catch {
      // a throwing error handler must not break the worker
    }
  }

  bindSource(source: Source, priority: number): void {
    source.purgeState?.register(this.parkHook)
    this.sources.add(source, priority)
    this.notify()
  }

  unbindSource(source: Source): void {
    this.sources.remove(source)
  }

  holdPoker(poker: QueuePoker): () => void {
    this.pokers.add(poker)
    return () => {
      this.pokers.delete(poker)
      unregisterPoker(poker)
    }
  }

  watchCancels(storage: object): () => void {
    return this.runs.watch(storage)
  }

  boundQueueIds(): string[] {
    return [...this.queueIds].sort()
  }

  listedQueueIds(): string[] {
    return [...this.queueIds, ...this.memQueues.keys()].sort()
  }

  /** Bound sources in pick order, for GET /workers/{name}. The default priority is omitted (JSON cannot hold it). */
  boundSources(): WorkerSourceInfo[] {
    const out: WorkerSourceInfo[] = []
    this.sources.each((source, priority) => {
      const s: WorkerSourceInfo = { queueId: "", kind: "topic" }
      if (priority !== lowestPriority) s.priority = priority
      const storage = source instanceof TopicSource ? undefined : (source as { storage?: object }).storage
      if (storage !== undefined) {
        s.kind = "queue"
        s.queueId = this.queueIdOf(storage)
      }
      out.push(s)
    })
    return out
  }

  private queueIdOf(storage: object): string {
    if (isQueueInspector(storage)) return storage.queueId()
    let id = ""
    for (const [k, m] of this.memQueues) if (m.storage === storage && (id === "" || k < id)) id = k
    return id
  }

  strategyName(): string {
    return this.strategy.replace("-", "_")
  }

  /** @internal Called by facades for each bound storage. */
  bindInspected(storage: unknown): void {
    registerQueue(storage)
    if (!isQueueInspector(storage)) return
    const id = storage.queueId()
    if (id !== "") this.queueIds.add(id)
  }

  /** @internal Records an in-memory queue inspector; listed under /queues once the worker is registered. */
  addMemQueue(m: MemQueueInspector): void {
    this.memQueues.set(m.id, m)
    if (this.isRegistered()) this.list(m)
  }

  private list(m: MemQueueInspector): void {
    queueRegistry.set(m.id, m)
    m.markListed()
  }

  /** @internal Unlists the worker's in-memory queues unless a newer worker took its name. */
  dropMemQueues(): void {
    if (this.isRegistered()) return
    for (const [id, m] of this.memQueues) if (queueRegistry.get(id) === m) queueRegistry.delete(id)
  }

  private isRegistered(): boolean {
    return this.name !== "" && workerRegistry.get(this.name) === this
  }

  private register(): void {
    if (this.retentionTimer !== null) {
      clearTimeout(this.retentionTimer)
      this.retentionTimer = null
    }
    if (this.name === "") return
    const old = workerRegistry.get(this.name)
    workerRegistry.set(this.name, this)
    if (old && old !== this) old.dropMemQueues?.()
    for (const m of this.memQueues.values()) this.list(m)
  }

  private scheduleRetention(): void {
    if (this.stoppedRetentionMs <= 0 || this.name === "") return
    if (this.retentionTimer !== null) clearTimeout(this.retentionTimer)
    const timer = setTimeout(() => {
      this.retentionTimer = null
      // a newer worker may have taken the name
      if (this._status === "Stopped" && workerRegistry.get(this.name) === this) {
        workerRegistry.delete(this.name)
        this.dropMemQueues()
        this.lifecycleChanged()
      }
    }, this.stoppedRetentionMs)
    ;(timer as { unref?: () => void }).unref?.()
    this.retentionTimer = timer
  }

  private lifecycleChanged(): void {
    if (this.name !== "") instanceChanged()
  }

  /** @internal The worker's job id generator, for facades that create jobs. */
  get jobIdGenerator(): () => string {
    return this._jobIdGenerator
  }
}
