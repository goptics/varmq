import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import {
  ProducerErrQueue,
  ProducerPriorityQueue,
  ProducerQueue,
  ProducerResultQueue,
} from "../../src/producer.ts"
import { openErrJob, openJob, openResultJob } from "../../src/job/remote.ts"
import { DetachedError, JobCancelledError, NoResultError, RemoteError } from "../../src/errors.ts"
import { remoteResultLimit } from "../../src/job/job.ts"
import type { JobOutcome } from "../../src/storage/contract-types.ts"
import { Deferred, MockPersistentQueue, SharedStore, abortAfter, eventually, sleep } from "../helpers.ts"

/**
 * Runs each job to completion inside enqueue and keeps no ended record: the
 * outcome is published before the push call is back, and only a live
 * subscription can ever see it (redisq's default for completed jobs).
 */
class InstantStore extends SharedStore {
  override async enqueue(payload: string, id: string): Promise<boolean> {
    const ok = await super.enqueue(payload, id)
    const got = await this.dequeue()
    if (got) await this.acknowledge(got.ackId)
    this.outcomes.clear()
    return ok
  }
}

/** A store that reports outcomes through watchOutcome only (no OutcomeSubscriber). */
function watcherOnly<S extends SharedStore>(store: S): S {
  ;(store as unknown as { subscribeOutcome: undefined }).subscribeOutcome = undefined
  return store
}

/** A store with no outcome watching at all. */
function outcomeless<S extends SharedStore>(store: S): S {
  ;(store as unknown as { subscribeOutcome: undefined }).subscribeOutcome = undefined
  ;(store as unknown as { watchOutcome: undefined }).watchOutcome = undefined
  return store
}

describe("watch ordering on add", () => {
  test("a given id on an OutcomeSubscriber subscribes before the push and catches up after", async () => {
    const store = new SharedStore()
    const queue = new ProducerQueue<number>(store)
    const job = await queue.add(1, { jobId: "x" })
    assert.ok(job)
    assert.deepStrictEqual(store.events, ["subscribe:x", "enqueue:x", "catchUp:x"])
    assert.strictEqual(job.isClosed, false)
  })

  test("a given id on a plain OutcomeWatcher watches after the push", async () => {
    const store = watcherOnly(new SharedStore())
    const job = await new ProducerQueue<number>(store).add(1, { jobId: "x" })
    assert.ok(job)
    assert.deepStrictEqual(store.events, ["enqueue:x", "watch:x"])
  })

  test("a generated id is watched before the push (it is new: no stale record to read)", async () => {
    const store = new SharedStore()
    const worker = new Worker<number>(() => {}, { autoRun: false, jobIdGenerator: () => "gen-1" })
    const job = await worker.withQueue(store).add(1)
    assert.ok(job)
    assert.deepStrictEqual(store.events, ["watch:gen-1", "enqueue:gen-1"])
  })

  test("a job without an id is neither watched nor subscribed", async () => {
    const store = new SharedStore()
    const job = await new ProducerQueue<number>(store).add(1)
    assert.ok(job)
    assert.deepStrictEqual(store.events, ["enqueue:"])
    assert.strictEqual(store.watchCount, 0)
    assert.strictEqual(job.isClosed, true)
  })

  test("a refused push cancels the watch: none is left in storage", async () => {
    const store = new SharedStore()
    store.dedupById = true
    const queue = new ProducerQueue<number>(store)
    assert.ok(await queue.add(1, { jobId: "d" }))
    assert.strictEqual(store.watchCount, 1)
    assert.strictEqual(await queue.add(2, { jobId: "d" }), null)
    assert.strictEqual(store.watchCount, 1, "the refused add's subscription is gone")

    const closed = new SharedStore()
    await closed.close()
    assert.strictEqual(await new ProducerQueue<number>(closed).add(1, { jobId: "z" }), null)
    assert.strictEqual(closed.watchCount, 0)
  })
})

describe("outcomes before the add returns (pre-subscription)", () => {
  test("an outcome emitted inside the push still resolves the handle on an OutcomeSubscriber", async () => {
    const store = new InstantStore()
    const job = await new ProducerQueue<number>(store).add(1, { jobId: "fast" })
    assert.ok(job)
    assert.strictEqual(store.outcomes.size, 0, "storage keeps no record: only a live subscription can see it")
    await job.wait({ signal: AbortSignal.timeout(5000) })
    assert.strictEqual(await (job as unknown as { err(): Promise<Error | null> }).err(), null)
  })

  test("the same outcome is lost by watch-after-push on a watcher-only storage with no record", async () => {
    // Documents why subscribe-before exists: without it (Go does the same)
    // the outcome that came first is gone when storage keeps no record.
    const store = watcherOnly(new InstantStore())
    const job = await new ProducerQueue<number>(store).add(1, { jobId: "fast" })
    assert.ok(job)
    await sleep(30)
    assert.strictEqual(job.isClosed, false, "still waiting: the outcome preceded the watch")
    job.close()
  })

  test("a record that exists after the push is found by the post-watch catch-up", async () => {
    // Watcher-only storage keeping its record: watch-after-push reports an
    // outcome that already ended (post-watch catch-up, not a live event).
    const store = watcherOnly(new SharedStore())
    store.outcomes.clear()
    const original = store.enqueueWithPriority.bind(store)
    store.enqueueWithPriority = async (payload, priority, id) => {
      const ok = await original(payload, priority, id)
      store.outcomes.set("late", { id: "late", state: "completed" }) // ended meanwhile, record kept
      return ok
    }
    const job = await new ProducerQueue<number>(store).add(1, { jobId: "late" })
    assert.ok(job)
    await job.wait({ signal: AbortSignal.timeout(5000) })
    assert.strictEqual(await (job as unknown as { err(): Promise<Error | null> }).err(), null)
    assert.deepStrictEqual(store.events, ["enqueue:late", "watch:late"])
  })

  test("a stale record of an earlier run is never reported as the new job's outcome", async () => {
    const store = new SharedStore()
    store.outcomes.set("x", { id: "x", state: "failed", error: "old run" })
    const queue = new ProducerErrQueue<number>(store)
    const job = await queue.add(1, { jobId: "x" }) // the push clears the old record; catch-up comes after it
    assert.ok(job)
    assert.strictEqual(job.isClosed, false, "the old run's failure was not read")
    const worker = new ErrWorker<number>(() => null)
    worker.withQueue(store)
    assert.strictEqual(await job.err(), null)
    worker.stop()
  })
})

describe("detached handles", () => {
  test("an id'd handle on storage without OutcomeWatcher ends detached at once", async () => {
    const store = outcomeless(new SharedStore())
    const job = await new ProducerErrQueue<number>(store).add(1, { jobId: "x" })
    assert.ok(job)
    assert.strictEqual(job.id, "x")
    assert.strictEqual(job.isClosed, true)
    const error = await job.err()
    assert.ok(error instanceof DetachedError)
    assert.strictEqual(store.watchCount, 0)
  })

  test("a result handle with no way to learn the outcome rejects with DetachedError", async () => {
    const job = await new ProducerResultQueue<number, number>(outcomeless(new SharedStore())).add(1, { jobId: "x" })
    assert.ok(job)
    await assert.rejects(job.result(), DetachedError)
  })

  test("close detaches without cancelling: the job still runs and the outcome is DetachedError", async () => {
    const store = new SharedStore()
    const job = await new ProducerErrQueue<number>(store).add(1, { jobId: "c" })
    assert.ok(job)
    assert.strictEqual(job.close(), true)
    assert.ok((await job.err()) instanceof DetachedError)
    assert.strictEqual(job.close(), false)
    assert.strictEqual(store.items.length, 1, "the job is still stored")
    assert.strictEqual(store.watchCount, 0, "the watch was cancelled")
  })

  test("closing an old handle keeps a re-added job's watch", async () => {
    const store = new SharedStore()
    const queue = new ProducerErrQueue<number>(store)
    const worker = new ErrWorker<number>(() => null)
    worker.withQueue(store)

    const old = await queue.add(1, { jobId: "r" })
    assert.ok(old)
    assert.strictEqual(await old.err(), null)
    const readded = await queue.add(2, { jobId: "r" })
    assert.ok(readded)
    ;(old as unknown as { close(): boolean }).close() // must not cancel the new watch
    await readded.wait({ signal: AbortSignal.timeout(5000) })
    assert.strictEqual(await readded.err(), null)
    worker.stop()
  })

  test("purge and close of the queue detach live handles", async () => {
    const store = new SharedStore()
    const queue = new ProducerErrQueue<number>(store)
    const a = await queue.add(1, { jobId: "a" })
    assert.ok(a)
    await queue.purge()
    assert.ok((await a.err()) instanceof DetachedError)

    const b = await queue.add(1, { jobId: "b" })
    assert.ok(b)
    await queue.close()
    assert.ok((await b.err()) instanceof DetachedError)
  })

  test("close still stops the resync and detaches handles when the adapter's close rejects", async () => {
    class FailingClose extends SharedStore {
      override close(): Promise<void> {
        return Promise.reject(new Error("adapter down"))
      }
    }
    const store = new FailingClose()
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(store)
    const job = await queue.add(1, { jobId: "a" })
    assert.ok(job)
    await assert.rejects(queue.close(), /adapter down/)
    assert.strictEqual(job.isClosed, true, "detached in the finally")
    assert.strictEqual(store.watchCount, 0)
  })
})

describe("outcome states", () => {
  test("a completed plain job ends its handle; status moves Queued -> Closed", async () => {
    const store = new SharedStore()
    const worker = new Worker<number>(() => {})
    const job = await worker.withQueue(store).add(1, { jobId: "p" })
    assert.ok(job)
    assert.strictEqual(job.status, "Queued")
    await job.wait({ signal: AbortSignal.timeout(5000) })
    assert.strictEqual(job.status, "Closed")
    assert.strictEqual(job.signal.aborted, true)
    worker.stop()
  })

  test("a failed err-worker job reports a RemoteError carrying the reason", async () => {
    const store = new SharedStore()
    const worker = new ErrWorker<string>((job) => (job.data === "bad" ? new Error("bad data") : null))
    const queue = worker.withQueue(store)
    const good = await queue.add("ok", { jobId: "g" })
    const bad = await queue.add("bad", { jobId: "b" })
    assert.ok(good && bad)
    assert.strictEqual(await good.err(), null)
    const error = await bad.err()
    assert.ok(error instanceof RemoteError)
    assert.strictEqual((error as RemoteError).reason, "bad data")
    worker.stop()
  })

  test("a result worker's R round-trips through the outcome JSON", async () => {
    const store = new SharedStore()
    const worker = new ResultWorker<number, { n: number }>((job) => ({ n: job.data * 2 }))
    const job = await worker.withQueue(store).add(21, { jobId: "r" })
    assert.ok(job)
    assert.deepStrictEqual(await job.result(), { n: 42 })
    worker.stop()
  })

  test("a null result is a real result; an outcome's result is the decoded value", async () => {
    const store = new SharedStore()
    const worker = new ResultWorker<number, unknown>((job) => (job.data === 0 ? null : [job.data]))
    const queue = worker.withQueue(store)
    const none = await queue.add(0, { jobId: "null" })
    const list = await queue.add(1, { jobId: "list" })
    assert.ok(none && list)
    assert.strictEqual(await none.result(), null)
    assert.deepStrictEqual(await list.result(), [1])
    assert.strictEqual(store.outcomes.get("null")!.result, null)
    assert.ok("result" in store.outcomes.get("null")!)
    assert.ok(Array.isArray(store.outcomes.get("list")!.result), "decoded, not JSON text")
    worker.stop()
  })

  test("a failed result job rejects with RemoteError", async () => {
    const store = new SharedStore()
    const worker = new ResultWorker<number, number>(() => {
      throw new Error("nope")
    })
    const job = await worker.withQueue(store).add(1, { jobId: "r" })
    assert.ok(job)
    await assert.rejects(job.result(), (error: unknown) => error instanceof RemoteError && error.reason === "nope")
    worker.stop()
  })

  test("storage without acknowledgeResult, or one that refuses it, completes with NoResultError", async () => {
    const resultless = new SharedStore()
    ;(resultless as unknown as { acknowledgeResult: undefined }).acknowledgeResult = undefined
    const refusing = new SharedStore()
    refusing.acknowledgeResult = () => Promise.resolve(false)

    for (const [name, store] of [["resultless", resultless], ["refusing", refusing]] as const) {
      const worker = new ResultWorker<number, number>(() => 3)
      const job = await worker.withQueue(store).add(1, { jobId: name })
      assert.ok(job)
      await assert.rejects(job.result(), NoResultError, name)
      assert.strictEqual(await (job as unknown as { err(): Promise<Error | null> }).err(), null, `${name}: the job still completed`)
      worker.stop()
    }
  })
})

describe("result size limit and unserializable results", () => {
  async function resultOf(make: () => unknown): Promise<{ result: () => Promise<unknown>; err: () => Promise<Error | null>; stop: () => void }> {
    const store = new SharedStore()
    const worker = new ResultWorker<number, unknown>(make)
    const job = await worker.withQueue(store).add(1, { jobId: `r${Math.random()}` })
    assert.ok(job)
    return {
      result: () => job.result(),
      err: () => (job as unknown as { err(): Promise<Error | null> }).err(),
      stop: () => worker.stop(),
    }
  }

  test("the JSON at exactly 64 KiB is kept; one byte over completes with no result", async () => {
    const atLimit = await resultOf(() => "a".repeat(remoteResultLimit - 2)) // two quotes
    assert.strictEqual(((await atLimit.result()) as string).length, remoteResultLimit - 2)
    atLimit.stop()

    const over = await resultOf(() => "a".repeat(remoteResultLimit - 1))
    await assert.rejects(over.result(), NoResultError)
    assert.strictEqual(await over.err(), null, "the job still completed")
    over.stop()
  })

  test("the limit counts UTF-8 bytes, not characters", async () => {
    const twoByte = "é".repeat(32767) // JSON: 2 quotes + 65534 bytes = 64 KiB exactly
    const fits = await resultOf(() => twoByte)
    assert.strictEqual(((await fits.result()) as string).length, 32767)
    fits.stop()

    const tooBig = await resultOf(() => "é".repeat(32768)) // 32768 chars, 65538 bytes
    await assert.rejects(tooBig.result(), NoResultError)
    tooBig.stop()
  })

  test("circular and BigInt results complete deterministically with no result; the worker survives", async () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const store = new SharedStore()
    const worker = new ResultWorker<number, unknown>((job) => (job.data === 1 ? circular : job.data === 2 ? 2n : "ok"))
    const queue = worker.withQueue(store)
    const a = await queue.add(1, { jobId: "circ" })
    const b = await queue.add(2, { jobId: "big" })
    const c = await queue.add(3, { jobId: "fine" })
    assert.ok(a && b && c)
    await assert.rejects(a.result(), NoResultError)
    await assert.rejects(b.result(), NoResultError)
    assert.strictEqual(await c.result(), "ok", "later jobs on the same worker are unaffected")
    assert.strictEqual(worker.metrics.failed, 0)
    worker.stop()
  })

  test("an undefined result is no result either", async () => {
    const none = await resultOf(() => undefined)
    await assert.rejects(none.result(), NoResultError)
    none.stop()
  })
})

describe("opening handles by storage and id", () => {
  test("openJob / openErrJob / openResultJob find an ended job while the record is kept", async () => {
    const store = new SharedStore()
    const worker = new ResultWorker<number, number>((job) => job.data * 10)
    worker.withQueue(store)
    const producer = new ProducerResultQueue<number, number>(store)
    const job = await producer.add(4, { jobId: "job-4" })
    assert.ok(job)
    assert.strictEqual(await job.result(), 40)

    assert.strictEqual(await openResultJob<number>(store, "job-4").result(), 40)
    assert.strictEqual(await openErrJob(store, "job-4").err(), null)
    const plain = openJob(store, "job-4")
    await plain.wait({ signal: AbortSignal.timeout(5000) })
    assert.strictEqual(plain.isClosed, true)
    worker.stop()
  })

  test("an unknown id waits until the caller's signal ends it, and close detaches it", async () => {
    const store = new SharedStore()
    const handle = openJob(store, "nope")
    const timeout = abortAfter(20)
    try {
      await assert.rejects(handle.wait({ signal: timeout.signal }), { name: "TimeoutError" })
    } finally {
      timeout.clear()
    }
    assert.strictEqual(handle.isClosed, false)
    assert.strictEqual(handle.close(), true)
    assert.strictEqual(store.watchCount, 0)
    await handle.wait()
  })

  test("an empty id, or a storage that cannot watch, opens detached", async () => {
    const store = new SharedStore()
    assert.strictEqual(openJob(store, "").isClosed, true)
    const plain = outcomeless(new SharedStore())
    const handle = openErrJob(plain as unknown as SharedStore, "x")
    assert.ok((await handle.err()) instanceof DetachedError)
  })

  test("a handle opened on a failed and a cancelled outcome reports them", async () => {
    const store = new SharedStore()
    const outcome = (state: JobOutcome["state"], error?: string): JobOutcome => ({ id: state, state, ...(error ? { error } : {}) })
    store.outcomes.set("failed", outcome("failed", "boom"))
    store.outcomes.set("cancelled", outcome("cancelled", "varmq: job cancelled"))
    const failed = await openErrJob(store, "failed").err()
    assert.ok(failed instanceof RemoteError && failed.reason === "boom")
    assert.ok((await openErrJob(store, "cancelled").err()) instanceof JobCancelledError)
  })
})

describe("re-adding an id after it ended", () => {
  test("the new handle reports the new run, not the old one", async () => {
    const store = new SharedStore()
    const worker = new ResultWorker<number, number>((job) => job.data)
    worker.withQueue(store)
    const producer = new ProducerResultQueue<number, number>(store)

    const first = await producer.add(1, { jobId: "x" })
    assert.ok(first)
    assert.strictEqual(await first.result(), 1)
    const second = await producer.add(2, { jobId: "x" })
    assert.ok(second)
    assert.strictEqual(await second.result(), 2, "the push cleared the earlier record")
    assert.strictEqual(await first.result(), 1, "the old handle keeps what it saw")
    worker.stop()
  })
})

describe("two workers and two producers on one storage", () => {
  test("each producer's handles get their own outcomes from whichever worker ran them", async () => {
    const store = new SharedStore()
    const ranBy: Record<string, number> = { a: 0, b: 0 }
    const make = (name: string) =>
      new ResultWorker<number, string>(async (job) => {
        ranBy[name]!++
        await sleep(2)
        return `${name}:${job.data}`
      })
    const workerA = make("a")
    const workerB = make("b")
    workerA.withQueue(store)
    workerB.withQueue(store)

    const producerA = new ProducerResultQueue<number, string>(store)
    const producerB = new ProducerResultQueue<number, string>(store)
    const jobsA = await Promise.all(Array.from({ length: 8 }, (_, i) => producerA.add(i, { jobId: `pa-${i}` })))
    const jobsB = await Promise.all(Array.from({ length: 8 }, (_, i) => producerB.add(100 + i, { jobId: `pb-${i}` })))

    const results = await Promise.all([...jobsA, ...jobsB].map((job) => job!.result() as Promise<string>))
    assert.deepStrictEqual(
      results.map((r) => r.split(":")[1]),
      [...Array.from({ length: 8 }, (_, i) => String(i)), ...Array.from({ length: 8 }, (_, i) => String(100 + i))],
      "every handle got its own job's result",
    )
    assert.strictEqual(ranBy.a! + ranBy.b!, 16)
    workerA.stop()
    workerB.stop()
  })
})

describe("remote groups", () => {
  test("durable addAll stores exactly: caller-given member ids prefixed, generated ids as generated", async () => {
    const store = new SharedStore()
    const worker = new Worker<number>(() => {}, { autoRun: false, jobIdGenerator: () => "gen" })
    const group = await worker.withQueue(store).addAll([{ data: 1 }, { data: 2, id: "a" }, { data: 3 }])
    assert.deepStrictEqual(
      store.items.map((item) => JSON.parse(item.payload).id),
      ["gen", "g:a", "gen"],
      "stored ids",
    )
    // Watchers subscribe to the exact id stored: generated members watch "gen", the given one subscribes "g:a".
    assert.deepStrictEqual(store.events, [
      "watch:gen",
      "enqueue:gen",
      "subscribe:g:a",
      "enqueue:g:a",
      "catchUp:g:a",
      "watch:gen",
      "enqueue:gen",
    ])
    assert.strictEqual(group.numPending, 3)
  })

  test("a result group's members resolve through the outcomes of their exact stored ids", async () => {
    const store = new SharedStore()
    let next = 0
    const worker = new ResultWorker<number, number>((job) => job.data + 1, { jobIdGenerator: () => `n${++next}` })
    const queue = worker.withQueue(store)
    const group = await queue.addAll([{ data: 1, id: "a" }, { data: 2 }, { data: 3, id: "b" }])
    const got: Array<[string, number | undefined]> = []
    for await (const result of group.results()) got.push([result.jobId, result.data])
    assert.deepStrictEqual(got.map(([, data]) => data).sort(), [2, 3, 4])
    assert.deepStrictEqual(got.map(([id]) => id).sort(), ["g:a", "g:b", "n1"], "exact stored ids")
    assert.strictEqual(group.numPending, 0)
    worker.stop()
  })

  test("a result group sends a no-result completion to results(), not as a failure", async () => {
    const store = new SharedStore()
    ;(store as unknown as { acknowledgeResult: undefined }).acknowledgeResult = undefined
    const worker = new ResultWorker<number, number>(() => 1)
    const group = await worker.withQueue(store).addAll([{ data: 1, id: "1" }, { data: 2, id: "2" }])
    let n = 0
    for await (const result of group.results()) {
      n++
      assert.ok(result.error instanceof NoResultError, "the result is gone, not zero")
    }
    assert.strictEqual(n, 2)
    worker.stop()
  })

  test("an err group hears the remote failure of an id'd member", async () => {
    const store = new SharedStore()
    const worker = new ErrWorker<number>((job) => (job.data < 0 ? new Error("neg") : null))
    const group = await worker.withQueue(store).addAll([{ data: 1, id: "a" }, { data: -1, id: "b" }])
    const errors: Error[] = []
    for await (const error of group.errs()) errors.push(error)
    assert.strictEqual(errors.length, 1)
    assert.ok(errors[0] instanceof RemoteError)
    assert.strictEqual((errors[0] as RemoteError).reason, "neg")
    worker.stop()
  })

  test("priority producers watch like the FIFO ones", async () => {
    const store = new SharedStore()
    const worker = new Worker<number>(() => {})
    worker.withQueue(store)
    const job = await new ProducerPriorityQueue<number>(store).add(1, 3, { jobId: "p" })
    assert.ok(job)
    await job.wait({ signal: AbortSignal.timeout(5000) })
    assert.strictEqual(job.isClosed, true)
    worker.stop()
  })

  test("producers and workers never leave a refused member hanging in a group", async () => {
    const store = new MockPersistentQueue()
    await store.close()
    const group = await new ProducerQueue<number>(store).addAll([{ data: 1, id: "a" }])
    assert.strictEqual(group.numPending, 0)
    await group.wait()
  })
})

describe("fix round 1: purge/close during an add, and adapter failures", () => {
  /** Commits the item, then yields before resolving: a purge or close can run in that gap. */
  class SlowCommit extends SharedStore {
    #gate = new Deferred<void>()
    open(): void {
      this.#gate.resolve()
    }
    override async enqueue(payload: string, id: string): Promise<boolean> {
      const ok = await super.enqueue(payload, id)
      await this.#gate.promise
      return ok
    }
  }

  for (const how of ["purge", "close"] as const) {
    test(`${how} during an in-flight add detaches a watcher-only given-id handle`, async () => {
      const store = watcherOnly(new SlowCommit())
      const queue = new ProducerQueue<number>(store)
      const adding = queue.add(1, { jobId: "x" })
      await sleep(5) // the item is committed; the add is parked in the push
      const done = how === "purge" ? queue.purge() : queue.close()
      await done
      store.open()
      const job = await adding
      assert.ok(job)
      assert.strictEqual(job.isClosed, true, "detached: the job it watches is gone")
      await job.wait({ signal: AbortSignal.timeout(2000) })
      assert.ok(((await (job as unknown as { err(): Promise<Error | null> }).err())) instanceof DetachedError)
      assert.strictEqual(store.watchCount, 0)
      assert.strictEqual(queue.submitted, 1, "the stored job still counts")
    })
  }

  test("an adapter enqueue rejection propagates from add and leaves no watch", async () => {
    class Down extends SharedStore {
      override enqueue(): Promise<boolean> {
        return Promise.reject(new Error("io down"))
      }
    }
    for (const store of [new Down(), watcherOnly(new Down())]) {
      const queue = new ProducerQueue<number>(store)
      await assert.rejects(queue.add(1, { jobId: "x" }), /io down/)
      assert.strictEqual(store.watchCount, 0)
      assert.strictEqual(queue.submitted, 0)
    }
  })

  test("a throwing catchUp after a stored push still counts, wakes the worker and detaches the handle", async () => {
    class BadCatchUp extends SharedStore {
      override subscribeOutcome(id: string, fn: (o: JobOutcome) => void) {
        const sub = super.subscribeOutcome(id, fn)
        return { ...sub, catchUp: () => { throw new Error("catch-up failed") } }
      }
    }
    const store = new BadCatchUp()
    const ran: number[] = []
    const errors: Error[] = []
    const worker = new Worker<number>(
      (job) => void ran.push(job.data),
      { errorHandler: (_w, e) => void errors.push(e) },
    )
    const queue = worker.withQueue(store)
    const job = await queue.add(7, { jobId: "bad" })
    assert.ok(job)
    assert.strictEqual(queue.submitted, 1)
    assert.strictEqual(job.isClosed, true)
    await eventually(() => ran.length === 1)
    assert.ok(errors.some((e) => /catch-up failed/.test(e.message)))
    worker.stop()
  })
})
