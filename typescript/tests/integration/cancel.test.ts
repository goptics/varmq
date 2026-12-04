import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import { ProducerErrQueue, ProducerQueue } from "../../src/producer.ts"
import { RemoteJob, openErrJob, openJob } from "../../src/job/remote.ts"
import { JobCell } from "../../src/job/job.ts"
import {
  ErrGroupJob,
  GroupJob,
  GroupMembership,
  QueuedErrJob,
  QueuedResultJob,
  ResultGroupJob,
} from "../../src/job/handles.ts"
import {
  CancelUnsupportedError,
  DetachedError,
  JobAlreadyClosedError,
  JobCancelledError,
  RemoteError,
} from "../../src/errors.ts"
import { CancelStore, Deferred, SharedStore, eventually, sleep } from "../helpers.ts"

/** Resolves once the signal aborts. */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener("abort", () => resolve(), { once: true })
  })
}

describe("cancelling an in-memory job", () => {
  test("a waiting job never runs and reports JobCancelledError; a second cancel is already-closed", async () => {
    const ran: number[] = []
    const worker = new ErrWorker<number>((job) => {
      ran.push(job.data)
      return null
    }, { autoRun: false })
    const queue = worker.bindQueue()

    const first = queue.add(1)
    assert.ok(first)
    await first.cancel()
    assert.ok((await first.err()) instanceof JobCancelledError)
    assert.strictEqual(first.status, "Closed")
    await assert.rejects(first.cancel(), JobAlreadyClosedError)

    worker.start()
    const second = queue.add(2)
    assert.ok(second)
    assert.strictEqual(await second.err(), null)
    assert.deepStrictEqual(ran, [2], "the cancelled job never ran")
    worker.stop()
  })

  test("stop() aborts worker.signal but not the running job's signal (Go: job context is not derived from the worker's)", async () => {
    const release = new Deferred<void>()
    const started = new Deferred<AbortSignal>()
    const worker = new Worker<number>(async (job) => {
      started.resolve(job.signal)
      await release.promise
    })
    worker.bindQueue().add(1)
    const jobSignal = await started.promise
    worker.stop()
    assert.strictEqual(worker.signal.aborted, true)
    assert.strictEqual(jobSignal.aborted, false, "stop() does not cancel the job")
    release.resolve()
    await worker.waitUntilStopped()
  })

  test("a running job gets its signal aborted with JobCancelledError and ends cancelled when it fails", async () => {
    const started = new Deferred<AbortSignal>()
    const errors: Error[] = []
    const worker = new ResultWorker<number, number>(
      async (job) => {
        started.resolve(job.signal)
        await aborted(job.signal)
        throw job.signal.reason
      },
      { errorHandler: (_worker, error) => void errors.push(error) },
    )
    const job = worker.bindQueue().add(1)
    assert.ok(job)
    const signal = await started.promise
    assert.strictEqual(signal.aborted, false, "not aborted before the cancel")

    await job.cancel()
    assert.ok(signal.reason instanceof JobCancelledError)
    await assert.rejects(job.result(), JobCancelledError)
    assert.ok(errors[0] instanceof JobCancelledError, "the worker reports the cancelled end")
    assert.strictEqual(worker.metrics.failed, 1)
    worker.stop()
  })

  test("a handler that fails for another reason after a cancel still ends cancelled", async () => {
    const started = new Deferred<void>()
    const worker = new ErrWorker<number>(async (job) => {
      started.resolve()
      await aborted(job.signal)
      return new Error("cleanup failed")
    })
    const job = worker.bindQueue().add(1)
    assert.ok(job)
    await started.promise
    await job.cancel()
    assert.ok((await job.err()) instanceof JobCancelledError)
    worker.stop()
  })

  test("a handler that ignores the cancel finishes as usual", async () => {
    const started = new Deferred<void>()
    const release = new Deferred<void>()
    const worker = new ResultWorker<number, number>(async () => {
      started.resolve()
      await release.promise // never looks at the signal
      return 7
    })
    const job = worker.bindQueue().add(1)
    assert.ok(job)
    await started.promise
    await job.cancel()
    release.resolve()
    assert.strictEqual(await job.result(), 7)
    assert.strictEqual(worker.metrics.failed, 0)
    worker.stop()
  })

  test("cancel after the job ended rejects with JobAlreadyClosedError", async () => {
    const worker = new Worker<number>(() => {})
    const job = worker.bindQueue().add(1)
    assert.ok(job)
    await job.wait()
    await assert.rejects(job.cancel(), JobAlreadyClosedError)
    worker.stop()
  })

  test("every job kind cancels: plain, result, and group members (which release their group)", async () => {
    const plain = new JobCell<number>(1, "")
    plain.markQueued()
    await plain.cancel()
    assert.strictEqual(plain.isClosed, true)
    await assert.rejects(plain.cancel(), JobAlreadyClosedError)

    const created = new JobCell<number>(1, "") // never queued: still waiting, still cancellable
    await created.cancel()
    assert.strictEqual(created.isClosed, true)

    const result = new JobCell<number, number>(1, "")
    result.markQueued()
    await result.cancel()
    await assert.rejects(new QueuedResultJob<number, number>(result).result(), JobCancelledError)

    const voidGroup = new GroupMembership({ kind: "void", size: 1 })
    const voidMember = new JobCell<number>(1, "", voidGroup)
    voidMember.markQueued()
    await voidMember.cancel()
    await new GroupJob(voidGroup).wait()

    const errGroup = new GroupMembership({ kind: "err", size: 1 })
    const errMember = new JobCell<number>(1, "", errGroup)
    errMember.markQueued()
    await errMember.cancel()
    const errors: Error[] = []
    for await (const error of new ErrGroupJob(errGroup).errs()) errors.push(error)
    assert.deepStrictEqual(errors, [], "a cancelled waiting member reports no error to its group")

    const resultGroup = new GroupMembership({ kind: "result", size: 1 })
    const resultMember = new JobCell<number, number>(1, "", resultGroup)
    resultMember.markQueued()
    await resultMember.cancel()
    let seen = 0
    for await (const item of new ResultGroupJob<number>(resultGroup).results()) {
      void item
      seen++
    }
    assert.strictEqual(seen, 0)
  })

  test("a processing job records the cancel; its failure becomes JobCancelledError", async () => {
    const cell = new JobCell<number>(1, "")
    cell.markQueued()
    assert.strictEqual(cell.startProcessing(), true)
    await cell.cancel()
    assert.strictEqual(cell.cancelRequested, true)
    assert.strictEqual(cell.isProcessing, true, "running jobs finish: cancel only signals")
    assert.ok(cell.signal.reason instanceof JobCancelledError)
    assert.ok(cell.sendError(new Error("boom")) instanceof JobCancelledError)
    assert.ok(cell.error instanceof JobCancelledError)

    const unrelated = new JobCell<number>(1, "")
    unrelated.markQueued()
    unrelated.startProcessing()
    assert.ok(unrelated.sendError(new Error("boom")) instanceof Error)
    assert.strictEqual(unrelated.error?.message, "boom", "no cancel: the error stays as it was")
  })
})

describe("cancelling a durable job from its own cell", () => {
  test("a taken-but-not-started job finishes cancelled in storage: no redelivery", async () => {
    const store = new CancelStore()
    const handle = await new ProducerErrQueue<number>(store).add(1, { jobId: "w" })
    assert.ok(handle)
    const got = await store.dequeue()
    assert.ok(got)

    // The consumer's copy, taken but not started (as in a worker's batch).
    const cell = new JobCell<number>(1, "w")
    cell.setAck(store, got.ackId)
    cell.markQueued()
    await cell.cancel()

    assert.ok(new QueuedErrJob(cell).err() instanceof Promise)
    assert.ok((await new QueuedErrJob(cell).err()) instanceof JobCancelledError)
    assert.ok((await handle.err()) instanceof JobCancelledError, "storage finished it cancelled")
    assert.strictEqual(store.pending.size, 0)
  })

  test("storage without acknowledgeCancelled settles a cancelled job with reject and the cancel reason", async () => {
    const store = new SharedStore()
    const handle = await new ProducerErrQueue<number>(store).add(1, { jobId: "w" })
    assert.ok(handle)
    const got = await store.dequeue()
    assert.ok(got)
    const cell = new JobCell<number>(1, "w")
    cell.setAck(store, got.ackId)
    cell.markQueued()
    await cell.cancel()
    assert.deepStrictEqual([...store.rejected.values()], ["varmq: job cancelled"])
    const error = await handle.err()
    assert.ok(error instanceof RemoteError && error.reason === "varmq: job cancelled")
  })

  test("a storage that refuses the cancelled finish rejects cancel, and the job is closed anyway", async () => {
    const store = new CancelStore()
    store.acknowledgeCancelled = () => Promise.resolve(false)
    await new ProducerErrQueue<number>(store).add(1, { jobId: "w" })
    const got = await store.dequeue()
    assert.ok(got)
    const cell = new JobCell<number>(1, "w")
    cell.setAck(store, got.ackId)
    cell.markQueued()
    await assert.rejects(cell.cancel(), /failed to acknowledge cancelled job/)
    assert.strictEqual(cell.isClosed, true)
    await cell.released
  })
})

describe("remote cancellation by storage and id", () => {
  test("a running job is cancelled from any handle; the producer's handle ends cancelled", async () => {
    const store = new CancelStore()
    const started = new Deferred<void>()
    const worker = new ErrWorker<number>(async (job) => {
      started.resolve()
      await aborted(job.signal)
      return job.signal.reason as Error
    })
    worker.withQueue(store)

    const job = await new ProducerErrQueue<number>(store).add(1, { jobId: "r1" })
    assert.ok(job)
    await started.promise
    await openErrJob(store, "r1").cancel() // from any handle
    assert.ok((await job.err()) instanceof JobCancelledError)
    await assert.rejects(job.cancel(), JobAlreadyClosedError, "the handle saw the outcome: no storage ask")
    worker.stop()
  })

  test("a waiting job is dropped at pop and never runs", async () => {
    const store = new CancelStore()
    const job = await new ProducerErrQueue<number>(store).add(1, { jobId: "w1" }) // no consumer yet
    assert.ok(job)
    await job.cancel()

    const ran: number[] = []
    const worker = new ErrWorker<number>((j) => {
      ran.push(j.data)
      return null
    })
    worker.withQueue(store)
    await job.wait({ signal: AbortSignal.timeout(5000) })
    assert.ok((await job.err()) instanceof JobCancelledError)
    assert.deepStrictEqual(ran, [])
    worker.stop()
  })

  test("storage that cannot cancel, or a job without an id, is CancelUnsupportedError", async () => {
    const plain = await new ProducerQueue<number>(new SharedStore()).add(1, { jobId: "x" })
    assert.ok(plain)
    await assert.rejects(plain.cancel(), CancelUnsupportedError)

    const noId = await new ProducerQueue<number>(new CancelStore()).add(1)
    assert.ok(noId)
    await assert.rejects(noId.cancel(), CancelUnsupportedError, "nothing to cancel by")
  })

  test("a request is scoped to its storage: the same id on another queue keeps running", async () => {
    const a = new CancelStore()
    const b = new CancelStore()
    const started = new Deferred<void>()
    const release = new Deferred<void>()
    const worker = new ErrWorker<number>(async (job) => {
      started.resolve()
      await Promise.race([aborted(job.signal), release.promise])
      return job.signal.aborted ? (job.signal.reason as Error) : null
    })
    worker.withQueue(a)
    worker.withQueue(b)

    const jobB = await new ProducerErrQueue<number>(b).add(1, { jobId: "same" })
    assert.ok(jobB)
    await started.promise
    await openErrJob(a, "same").cancel() // a request on queue a
    await sleep(20)
    release.resolve()
    assert.strictEqual(await jobB.err(), null, "queue b's job with the same id is not cancelled")
    worker.stop()
  })

  test("cancel reaches persistent, priority and producer-fed bindings", async () => {
    const adders: Record<string, (store: CancelStore, worker: Worker<number>) => Promise<unknown>> = {
      persistent: (store, worker) => worker.withQueue(store).add(1, { jobId: "d" }),
      priority: (store, worker) => worker.withPriorityQueue(store).add(1, 0, { jobId: "d" }),
      producer: async (store, worker) => {
        worker.withQueue(store)
        return new ProducerQueue<number>(store).add(1, { jobId: "d" })
      },
    }
    for (const [name, add] of Object.entries(adders)) {
      const store = new CancelStore()
      const started = new Deferred<void>()
      const stopped = new Deferred<void>()
      const worker = new Worker<number>(async (job) => {
        started.resolve()
        await aborted(job.signal)
        stopped.resolve()
      })
      assert.ok(await add(store, worker), name)
      await started.promise
      await openJob(store, "d").cancel()
      await stopped.promise // the running job saw the cancel
      worker.stop()
    }
  })

  test("a handler that fails after the cancel ends the job cancelled in storage; the worker reports it", async () => {
    const store = new CancelStore()
    const started = new Deferred<void>()
    const errors: Error[] = []
    const worker = new Worker<number>(
      async (job) => {
        started.resolve()
        await aborted(job.signal)
        throw new Error("after cancel")
      },
      { errorHandler: (_worker, error) => void errors.push(error) },
    )
    worker.withQueue(store)
    const job = await new ProducerQueue<number>(store).add(1, { jobId: "t" })
    assert.ok(job)
    await started.promise
    await job.cancel()
    await job.wait({ signal: AbortSignal.timeout(5000) })
    assert.ok(errors[0] instanceof JobCancelledError)
    assert.ok((await openErrJob(store, "t").err()) instanceof JobCancelledError, "storage finished it cancelled")
    worker.stop()
  })

  test("after a cancel, a re-add of the id runs; the old handle cannot cancel the new job", async () => {
    const store = new CancelStore()
    const started: number[] = []
    const release = new Deferred<void>()
    const worker = new ErrWorker<number>(async (job) => {
      started.push(job.data)
      await Promise.race([aborted(job.signal), release.promise])
      return job.signal.aborted ? (job.signal.reason as Error) : null
    })
    worker.withQueue(store)
    const producer = new ProducerErrQueue<number>(store)

    const old = await producer.add(1, { jobId: "x" })
    assert.ok(old)
    await eventually(() => started.length === 1)
    await old.cancel()
    assert.ok((await old.err()) instanceof JobCancelledError)

    const readded = await producer.add(2, { jobId: "x" }) // clears the mark, so it runs
    assert.ok(readded)
    await eventually(() => started.length === 2)
    assert.deepStrictEqual(started, [1, 2])
    await assert.rejects(old.cancel(), JobAlreadyClosedError, "the old handle does not cancel the new job")
    release.resolve()
    assert.strictEqual(await readded.err(), null)
    worker.stop()
  })

  test("one request reaches every live run of an id on the worker", async () => {
    const store = new CancelStore()
    const started = new Deferred<void>()
    let live = 0
    let stopped = 0
    const worker = new Worker<number>(
      async (job) => {
        if (++live === 2) started.resolve()
        await aborted(job.signal)
        stopped++
      },
      { concurrency: 2 },
    )
    worker.withQueue(store)
    const producer = new ProducerQueue<number>(store)
    assert.ok(await producer.add(1, { jobId: "dup" }))
    assert.ok(await producer.add(2, { jobId: "dup" }))
    await started.promise
    await openJob(store, "dup").cancel()
    await eventually(() => stopped === 2)
    worker.stop()
  })

  test("a detached handle still cancels by id; an id that ended unseen answers already-closed", async () => {
    const watcherless = (store: CancelStore): CancelStore => {
      ;(store as unknown as { watchOutcome: undefined }).watchOutcome = undefined
      ;(store as unknown as { subscribeOutcome: undefined }).subscribeOutcome = undefined
      return store
    }
    const store = watcherless(new CancelStore())
    const job = await new ProducerErrQueue<number>(store).add(1, { jobId: "c" })
    assert.ok(job)
    assert.ok((await job.err()) instanceof DetachedError)
    await job.cancel() // a detached handle still asks the storage
    assert.ok(store.marked.has("c"))

    const ended = watcherless(new CancelStore())
    ended.outcomes.set("e", { id: "e", state: "completed" })
    await assert.rejects(
      new RemoteJob("e", undefined, ended).cancel(),
      JobAlreadyClosedError,
    )
  })

  test("a storage error from the cancel request reaches the caller as it is", async () => {
    class Failing extends CancelStore {
      override cancelJob(): Promise<void> {
        return Promise.reject(new Error("down"))
      }
    }
    const job = await new ProducerQueue<number>(new Failing()).add(1, { jobId: "e" })
    assert.ok(job)
    await assert.rejects(job.cancel(), /down/)
  })
})
