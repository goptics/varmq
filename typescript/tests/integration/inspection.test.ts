import { afterEach, beforeEach, describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import type { WorkerCore } from "../../src/worker.ts"
import { MemoryPriorityQueue, MemoryQueue } from "../../src/storage/index.ts"
import { JobCell, remoteResultLimit } from "../../src/job/job.ts"
import { JobCancelledError, JobEndedError, JobNotFoundError, ResultTooLargeError } from "../../src/errors.ts"
import { MemoryWorkflowStore, memoryScope } from "../../src/workflow/memory-store.ts"
import { registerWorkflowStore, unregisterWorkflowStore } from "../../src/workflow/store.ts"
import { Workflow } from "../../src/workflow/workflow.ts"
import {
  MemQueueInspector,
  getInstanceId,
  listWorkflowStores,
  maxEndedJobs,
  pendingRecord,
  registerMemWorkflowStore,
  setInstanceId,
  workerRegistry,
} from "../../src/inspection/index.ts"
import type { JobRecord, QueueStats } from "../../src/inspection/index.ts"
import { queueRegistry } from "../../src/inspection/registry.ts"
import { setServed } from "../../src/inspection/memory.ts"
import { Metrics } from "../../src/metrics.ts"
import type { WorkflowRecord } from "../../src/workflow/types.ts"
import { Deferred, MockPersistentQueue, abortAfter, eventually, sleep } from "../helpers.ts"

const workers: WorkerCore[] = []
const own = <W extends WorkerCore>(w: W): W => {
  workers.push(w)
  return w
}

// Go sets `served` when a REST handler is built; every test here but the gate ones runs as if one exists.
let wasServed = false
beforeEach(() => {
  wasServed = setServed(true)
  workerRegistry.clear()
})
afterEach(async () => {
  setServed(wasServed)
  for (const w of workers.splice(0)) {
    try {
      w.stop()
      await w.waitUntilStopped()
    } catch {
      // not running
    }
  }
  workerRegistry.clear()
})

async function done(wf: Workflow): Promise<WorkflowRecord> {
  const { signal, clear } = abortAfter(5000)
  try {
    return await wf.wait({ signal })
  } finally {
    clear()
  }
}

const stats = (m: MemQueueInspector): Promise<QueueStats> => m.queueStats()
const inspectorOf = (q: { inspector: MemQueueInspector | null }): MemQueueInspector => {
  assert.ok(q.inspector, "in-memory queue has an inspector")
  return q.inspector
}
const ids = (rs: JobRecord[]): string[] => rs.map((r) => r.id)

describe("in-memory queue counts and listing (Go memory_inspector_test)", () => {
  test("counts its own jobs: submitted at add, processing while running, completed and failed at the end", async () => {
    const release = new Deferred<void>()
    const w = own(
      new ErrWorker<number>(
        async (j) => {
          if (j.data === 0) await release.promise
          return j.data === 2 ? new Error("boom") : null
        },
        { concurrency: 1, name: "memq-counts" },
      ),
    )
    const q = w.bindQueue()
    const m = inspectorOf(q)

    assert.ok(m.queueId().startsWith(`memory:${getInstanceId()}:`), m.queueId())
    assert.equal(queueRegistry.get(m.queueId()), m, "listed under /queues")
    assert.deepEqual(w.boundQueueIds(), [], "not an Instance Record queue id")

    q.add(0, { jobId: "a" })
    await eventually(() => m.processing === 1)
    q.add(1, { jobId: "b" })
    q.add(2)

    const s = await stats(m)
    assert.deepEqual(s.counts, { pending: 2, processing: 1, completed: 0, failed: 0 })
    assert.equal(s.totals.submitted, 3)
    assert.equal(s.paused, false)

    const jobs = await m.jobs("pending", 0, 10)
    assert.equal(jobs.length, 2)
    assert.equal(jobs[0]!.id, "b")
    assert.equal(jobs[0]!.payload, 1)
    assert.equal(jobs[1]!.state, "pending")
    const page = await m.jobs("pending", 1, 1)
    assert.equal(page[0]!.payload, 2, "offset and limit")
    assert.deepEqual(await m.jobs("pending", Number.MAX_SAFE_INTEGER, 1000), [], "no offset+limit overflow")
    assert.deepEqual(await m.jobs("completed", 0, 10), [], "finished jobs are not kept")

    release.resolve()
    await eventually(() => m.completed + m.failed === 3 && m.processing === 0)
    const end = await stats(m)
    assert.deepEqual(end.counts, { pending: 0, processing: 0, completed: 0, failed: 0 })
    assert.deepEqual(end.totals, { submitted: 3, completed: 2, failed: 1 }, "completed counts successful jobs, as redisq")
  })

  test("worker metrics hold outcomes only: no submitted", async () => {
    const w = own(new Worker<number>(() => {}))
    assert.equal("submitted" in w.metrics, false)
  })

  test("two unnamed workers' queues get distinct ids", () => {
    const a = own(new Worker<number>(() => {}))
    const b = own(new Worker<number>(() => {}))
    assert.notEqual(inspectorOf(a.bindQueue()).queueId(), inspectorOf(b.bindQueue()).queueId())
  })

  test("a priority queue lists pending jobs in hand-out order; kinds are in the id", async () => {
    const w = own(new Worker<number>(() => {}, { autoRun: false }))
    const q = w.bindPriorityQueue()
    for (const p of [5, 1, 3, 1]) q.add(p * 10, p)
    const jobs = await inspectorOf(q).jobs("pending", 0, 10)
    assert.deepEqual(jobs.map((j) => j.payload), [10, 10, 30, 50])
    assert.ok(inspectorOf(q).queueId().includes(":prio:"))
    assert.ok(inspectorOf(w.bindQueue()).queueId().includes(":fifo:"))
  })

  test("storage that inspects itself keeps its own: no in-memory inspector, its id is a bound queue id", () => {
    class SelfInspected extends MemoryQueue<JobCell> {
      queueId(): string {
        return "custom:self"
      }
      async queueStats(): Promise<QueueStats> {
        return { counts: { pending: 0, processing: 0, completed: 0, failed: 0 }, totals: { submitted: 0, completed: 0, failed: 0 }, paused: false }
      }
      async jobs(): Promise<JobRecord[]> {
        return []
      }
    }
    const w = own(new Worker<number>(() => {}))
    const q = w.withQueue(new SelfInspected())
    assert.equal(q.inspector, null)
    assert.deepEqual(w.boundQueueIds(), ["custom:self"])
    assert.ok(queueRegistry.has("custom:self"))
    queueRegistry.delete("custom:self")
  })

  test("in-memory storage that inspects itself with an empty id still binds; its workflow queue id is a generated one", () => {
    class EmptyId extends MemoryQueue<JobCell> {
      queueId(): string {
        return ""
      }
      async queueStats(): Promise<QueueStats> {
        return { counts: { pending: 0, processing: 0, completed: 0, failed: 0 }, totals: { submitted: 0, completed: 0, failed: 0 }, paused: false }
      }
      async jobs(): Promise<JobRecord[]> {
        return []
      }
    }
    const w = own(new Worker<number>(() => {}))
    const q = w.withQueue(new EmptyId())
    assert.equal(q.inspector, null)
    assert.ok(q.queueId.startsWith("memory:"), q.queueId)
    assert.deepEqual(w.boundQueueIds(), [])
    assert.equal(queueRegistry.has(""), false)
  })

  test("items custom storage holds are listed by their JSON, null when they have none", () => {
    assert.deepEqual(pendingRecord({ a: 1 }).payload, { a: 1 })
    assert.equal(pendingRecord(() => {}).payload, null)
    assert.equal(pendingRecord(10n).payload, null)
    const r = pendingRecord(new JobCell("x", "id-1"))
    assert.equal(r.id, "id-1")
    assert.equal(r.payload, "x")
    assert.equal(r.state, "pending")
  })

  test("a page past what the storage holds is empty, even if len said more", async () => {
    const m = new MemQueueInspector({ len: () => 5, values: () => [] }, { id: "shrink" })
    assert.deepEqual(await m.jobs("pending", 2, 10), [])
  })

  test("a bad page is empty, never an error", async () => {
    const w = own(new Worker<number>(() => {}, { autoRun: false }))
    const q = w.bindQueue()
    q.add(1)
    const m = inspectorOf(q)
    for (const [o, l] of [[0, -1], [-1, 5], [0, 0]] as const) {
      assert.deepEqual(await m.jobs("pending", o, l), [], `${o},${l}`)
    }
    const pq = w.bindPriorityQueue()
    pq.add(1, 0)
    assert.deepEqual(await inspectorOf(pq).jobs("pending", 1, Number.MAX_SAFE_INTEGER), [])
    assert.equal((await inspectorOf(pq).jobs("pending", 0, Number.MAX_SAFE_INTEGER)).length, 1)
  })

  test("a job closed while it waits is left off the pending page, fifo and priority", async () => {
    const w = own(new Worker<number>(() => {}))
    w.pause()
    const fifo = w.bindQueue()
    const prio = w.bindPriorityQueue()

    fifo.add(0, { jobId: "c" })
    const a = fifo.add(1, { jobId: "a" })!
    fifo.add(2, { jobId: "b" })
    await a.close()
    for (const id of ["pa", "pc"]) await prio.add(1, 0, { jobId: id })!.close()
    prio.add(2, 1, { jobId: "pb" })
    prio.add(3, 2, { jobId: "pd" })

    const page = async (m: MemQueueInspector, o: number, l: number) => ids(await m.jobs("pending", o, l))
    const mf = inspectorOf(fifo)
    const mp = inspectorOf(prio)
    assert.deepEqual(await page(mf, 0, 2), ["c", "b"])
    assert.deepEqual(await page(mf, 1, 1), ["b"])
    assert.deepEqual(await page(mf, 2, 1), [])
    assert.deepEqual(await page(mf, 0, 10), ["c", "b"])
    assert.deepEqual(await page(mp, 0, 1), ["pb"])
    assert.deepEqual(await page(mp, 1, 1), ["pd"])
    assert.deepEqual(await page(mp, 2, 1), [])
    assert.deepEqual(await page(mp, 0, 10), ["pb", "pd"])
    assert.equal((await stats(mf)).counts.pending, 3, "the closed one still waits in the queue")
    assert.equal((await stats(mp)).counts.pending, 4, "closed ones still wait in the queue")
  })

  test("pause is the storage's: stats report paused and pausedAt, pause and resume forward", async () => {
    const w = own(new Worker<number>(() => {}, { autoRun: false }))
    const q = w.bindQueue()
    const m = inspectorOf(q)
    assert.equal((await stats(m)).paused, false)
    await m.pause()
    const s = await stats(m)
    assert.equal(s.paused, true)
    assert.ok(s.pausedAt! > 0)
    assert.equal(m.paused(), true)
    await m.resume()
    const after = await stats(m)
    assert.equal(after.paused, false)
    assert.equal(after.pausedAt, undefined)
  })
})

describe("job phases (memQueue.Job and Jobs)", () => {
  const phases: Array<[string, (c: JobCell) => void, string | ""]> = [
    ["Created", () => {}, "pending"],
    ["Queued", (c) => c.markQueued(), "pending"],
    ["Processing", (c) => (c.markQueued(), c.startProcessing()), "processing"],
    ["Finished", (c) => (c.markQueued(), c.startProcessing(), c.finish()), ""],
    ["Closed", (c) => c.closeInternal(), ""],
  ]
  for (const [name, setup, state] of phases) {
    test(`a ${name} job: Job says ${state || "not found"}, data read only when it waits`, async () => {
      const storage = new MemoryQueue<unknown>()
      const m = new MemQueueInspector(storage, { id: "phase" })
      let reads = 0
      const data = {
        toJSON() {
          reads++
          return "data"
        },
      }
      const cell = new JobCell(data, "x")
      cell.countedBy(m)
      setup(cell)
      storage.enqueue(cell)
      const read = state === "pending" ? 1 : 0

      if (state === "") {
        await assert.rejects(m.job("x"), JobNotFoundError)
      } else {
        const rec = await m.job("x")
        assert.equal(rec.state, state)
        if (state === "processing") {
          assert.equal(rec.payload, null)
          assert.equal(rec.attempts, 1)
        }
      }
      assert.equal(reads, read, "Job data reads")
      reads = 0

      const page = await m.jobs("pending", 0, 10)
      assert.equal(page.length === 1, state === "pending", "listed only while pending")
      assert.equal(reads, read, "Jobs data reads")
    })
  }

  test("other stored items are always listed, as they are", async () => {
    const storage = new MemoryQueue<unknown>()
    storage.enqueue("raw item")
    const m = new MemQueueInspector(storage, { id: "raw" })
    assert.deepEqual(await m.jobs("pending", 0, 10), [{ id: "", state: "pending", payload: "raw item", attempts: 0 }])
  })

  test("a job added through another handle on the same storage is left out", async () => {
    const storage = new MemoryQueue<unknown>()
    const a = new MemQueueInspector(storage, { id: "a" })
    const b = new MemQueueInspector(storage, { id: "b" })
    const cell = new JobCell(1, "mine")
    cell.countedBy(b)
    cell.markQueued()
    storage.enqueue(cell)
    assert.deepEqual(await a.jobs("pending", 0, 10), [])
    assert.deepEqual(ids(await b.jobs("pending", 0, 10)), ["mine"])
    await assert.rejects(a.job("mine"), JobNotFoundError)
  })
})

describe("job by id and cancel by id", () => {
  test("job: waiting, running, ended, not found", async () => {
    const release = new Deferred<void>()
    const w = own(
      new Worker<number>(
        async (j) => {
          if (j.data === 1) await release.promise
        },
        { name: "tr-1", concurrency: 1 },
      ),
    )
    const q = w.bindQueue({ endedJobs: 5 })
    const m = inspectorOf(q)
    q.add(1, { jobId: "run" })
    await eventually(() => m.processing === 1)
    q.add(2, { jobId: "wait" })

    assert.equal((await m.job("run")).state, "processing")
    assert.equal((await m.job("run")).payload, null, "a running job's data is never read")
    const waiting = await m.job("wait")
    assert.equal(waiting.state, "pending")
    assert.equal(waiting.payload, 2)
    await assert.rejects(m.job("nope"), JobNotFoundError)
    await assert.rejects(m.job(""), JobNotFoundError)

    release.resolve()
    await eventually(() => m.completed === 2)
    const done = await m.job("wait")
    assert.equal(done.state, "completed")
    assert.equal(done.attempts, 1)
  })

  test("cancelJob: a waiting job, a running job, an ended job, an unknown id", async () => {
    const release = new Deferred<void>()
    const w = own(
      new Worker<number>(
        async (j) => {
          if (j.data === 1) {
            await release.promise
            if (j.signal.aborted) throw new Error("stopped")
          }
        },
        { name: "tr-2", concurrency: 1 },
      ),
    )
    const q = w.bindQueue({ endedJobs: 5 })
    const m = inspectorOf(q)
    const run = q.add(1, { jobId: "run" })!
    await eventually(() => m.processing === 1)
    const waiting = q.add(2, { jobId: "wait" })!
    q.add(3, { jobId: "done" })

    await m.cancelJob("wait")
    assert.equal(waiting.isClosed, true)
    await m.cancelJob("run")
    release.resolve()
    await run.wait()
    await eventually(() => m.completed === 1 && w.numProcessing === 0)

    await assert.rejects(m.cancelJob("done"), JobEndedError)
    await assert.rejects(m.cancelJob("run"), JobEndedError, "a kept record only: ended")
    await assert.rejects(m.cancelJob("nobody"), JobNotFoundError)
  })
})

describe("ended job records (bounded retention)", () => {
  test("the last n are kept, newest first; counts and pages follow the kept records", async () => {
    const w = own(
      new ResultWorker<number, string>(
        (j) => {
          if (j.data === 3) throw new Error("boom")
          return `r${j.data}`
        },
        { name: "tr-3", concurrency: 1 },
      ),
    )
    const q = w.bindQueue({ endedJobs: 3 })
    const m = inspectorOf(q)
    for (let i = 1; i <= 5; i++) await q.add(i, { jobId: `j${i}` })!.wait()

    const s = await stats(m)
    assert.deepEqual(s.counts, { pending: 0, processing: 0, completed: 2, failed: 1 }, "counts: kept records only")
    assert.deepEqual(s.totals, { submitted: 5, completed: 4, failed: 1 }, "totals count every job")

    const done = await m.jobs("completed", 0, 10)
    assert.deepEqual(ids(done), ["j5", "j4"])
    assert.equal(done[0]!.result, "r5")
    assert.equal(done[0]!.resultSize, 4)
    assert.equal(done[0]!.payload, 5)
    assert.equal(done[0]!.attempts, 1)
    assert.ok(done[0]!.finishedAt! >= done[1]!.finishedAt!, "newest first")
    assert.deepEqual(ids(await m.jobs("completed", 1, 1)), ["j4"])

    const failed = await m.jobs("failed", 0, 10)
    assert.deepEqual(ids(failed), ["j3"])
    assert.equal(failed[0]!.attempts, 1)
    assert.deepEqual(failed[0]!.errors, [{ attempt: 1, at: failed[0]!.finishedAt!, error: "boom" }])
    assert.equal(failed[0]!.result, undefined)
    assert.deepEqual(await m.jobs("cancelled", 0, 10), [])
    assert.deepEqual(await m.jobs("processing", 0, 10), [])
    assert.deepEqual(await m.jobs("waiting", 0, 10), [])

    assert.equal((await m.job("j4")).state, "completed")
    await assert.rejects(m.job("j1"), JobNotFoundError, "past the bound")
  })

  test("endedJobs 0 (the default) keeps nothing; a job with no id is never kept", async () => {
    const w = own(new Worker<number>(() => {}, { name: "tr-4" }))
    const none = w.bindQueue()
    await none.add(1, { jobId: "a" })!.wait()
    assert.deepEqual(await inspectorOf(none).jobs("completed", 0, 10), [])

    const anon = w.bindQueue({ endedJobs: 5 })
    await anon.add(1)!.wait()
    assert.deepEqual(await inspectorOf(anon).jobs("completed", 0, 10), [])
    assert.equal((await stats(inspectorOf(anon))).totals.completed, 1, "still totalled")
  })

  test("the bound is capped at maxEndedJobs", async () => {
    assert.equal(maxEndedJobs, 200)
    const m = new MemQueueInspector(new MemoryQueue<unknown>(), { id: "cap", endedJobs: 999 })
    m.markListed()
    for (let i = 0; i < 250; i++) m.keep(new JobCell(i, `id${i}`), "completed", "", undefined)
    const s = await stats(m)
    assert.equal(s.counts.completed, 200)
    const page = await m.jobs("completed", 0, 1000)
    assert.equal(page.length, 200)
    assert.equal(page[0]!.id, "id249")
    assert.equal(page[199]!.id, "id50")
    const neg = new MemQueueInspector(new MemoryQueue<unknown>(), { id: "neg", endedJobs: -4 })
    neg.markListed()
    neg.keep(new JobCell(1, "x"), "completed", "", undefined)
    assert.equal((await stats(neg)).counts.completed, 0)
  })

  test("payload and result caps: over 64 KiB, unserializable or absent leave null / none; reasons are cut", async () => {
    const w = own(
      new ResultWorker<unknown, unknown>(
        (j) => {
          const d = j.data as { r?: unknown; fail?: string; big?: boolean; fit?: boolean }
          if (d.fail) throw new Error(d.fail)
          if (d.big) return "x".repeat(remoteResultLimit + 1)
          if (d.fit) return "x".repeat(remoteResultLimit - 2) // 64 KiB with its quotes
          return d.r
        },
        { name: "tr-5", concurrency: 1 },
      ),
    )
    const q = w.bindQueue({ endedJobs: 10 })
    const m = inspectorOf(q)
    const big = "x".repeat(remoteResultLimit + 1)
    await q.add({ big: true }, { jobId: "bigResult" })!.wait()
    await q.add({ r: 1, pad: big }, { jobId: "bigPayload" })!.wait()
    await q.add({ r: 1, n: 10n }, { jobId: "badPayload" })!.wait()
    await q.add({ r: undefined }, { jobId: "noResult" })!.wait()
    await q.add({ fit: true }, { jobId: "fits" })!.wait() // 64 KiB with quotes
    await q.add({ fail: "e".repeat(remoteResultLimit + 500) }, { jobId: "longReason" })!.wait().catch(() => {})
    await q.add({ fail: "é".repeat(40000) }, { jobId: "wideReason" })!.wait().catch(() => {})

    const rec = async (id: string): Promise<JobRecord> => m.job(id)
    const bigResult = await rec("bigResult")
    assert.equal(bigResult.state, "completed", "the job still completes")
    assert.equal(bigResult.result, undefined)
    assert.equal(bigResult.resultSize, undefined)
    assert.equal(bigResult.payload !== null, true, "its small payload is kept")
    assert.equal((await rec("bigPayload")).payload, null)
    assert.equal((await rec("badPayload")).payload, null)
    assert.equal((await rec("noResult")).result, undefined)
    const fits = await rec("fits")
    assert.equal(fits.resultSize, remoteResultLimit)
    assert.equal((fits.result as string).length, remoteResultLimit - 2)

    const long = (await rec("longReason")).errors![0]!.error
    assert.equal(long.length, remoteResultLimit)
    const wide = (await rec("wideReason")).errors![0]!.error
    assert.ok(new TextEncoder().encode(wide).length <= remoteResultLimit, "cut by bytes, at a character")
    assert.ok(!wide.includes("�"))
  })

  test("finishedAt never goes backwards when the clock steps back; the error's time is the finish time", async () => {
    const times = [100, 90, 95, 120]
    const m = new MemQueueInspector(new MemoryQueue<unknown>(), { id: "clock", endedJobs: 10, now: () => times.shift()! })
    m.markListed()
    m.keep(new JobCell(1, "a"), "completed", "", undefined)
    m.keep(new JobCell(2, "b"), "failed", "bad", undefined)
    m.keep(new JobCell(3, "c"), "completed", "", undefined)
    m.keep(new JobCell(4, "d"), "failed", "worse", undefined)
    const completed = await m.jobs("completed", 0, 10)
    const failed = await m.jobs("failed", 0, 10)
    assert.deepEqual(completed.map((r) => r.finishedAt), [100, 100])
    assert.deepEqual(failed.map((r) => r.finishedAt), [120, 100])
    assert.equal(failed[1]!.errors![0]!.at, 100, "the clamped time")
  })

  test("a job cancelled before it ran is a cancelled record with no attempt; one cancelled while running counts failed", async () => {
    const release = new Deferred<void>()
    const w = own(
      new Worker<number>(
        async (j) => {
          if (j.data === 1) {
            await release.promise
            throw new Error("gave up")
          }
        },
        { name: "tr-6", concurrency: 1 },
      ),
    )
    const q = w.bindQueue({ endedJobs: 10 })
    const m = inspectorOf(q)
    const running = q.add(1, { jobId: "running" })!
    await eventually(() => m.processing === 1)
    const waiting = q.add(2, { jobId: "waiting" })!
    q.add(3, { jobId: "closed" })!.close()
    await waiting.cancel()
    await running.cancel()
    release.resolve()
    await running.wait()
    await eventually(() => w.numProcessing === 0)

    const cancelled = await m.jobs("cancelled", 0, 10)
    assert.deepEqual(ids(cancelled).sort(), ["running", "waiting"])
    const pre = cancelled.find((r) => r.id === "waiting")!
    assert.equal(pre.attempts, 0)
    assert.equal(pre.errors, undefined)
    const mid = cancelled.find((r) => r.id === "running")!
    assert.equal(mid.attempts, 1)
    assert.deepEqual(mid.errors!.map((e) => e.error), [new JobCancelledError().message])

    const s = await stats(m)
    assert.deepEqual(s.totals, { submitted: 3, completed: 0, failed: 1 }, "cancelled before running counts in no total; cancelled running counts failed")
    assert.deepEqual(s.counts, { pending: 0, processing: 0, completed: 0, failed: 0 }, "cancelled records are in neither count")
    await assert.rejects(m.job("closed"), JobNotFoundError, "a closed job is not an ended execution")
  })

  test("closed and purged jobs never appear as ended; processing returns to zero", async () => {
    const w = own(new Worker<number>(() => {}, { name: "tr-7", concurrency: 2 }))
    const q = w.bindQueue({ endedJobs: 50 })
    const m = inspectorOf(q)
    w.pause()
    const handles = []
    for (let i = 0; i < 30; i++) handles.push(q.add(i, { jobId: `p${i}` })!)
    for (let i = 0; i < 10; i++) await handles[i]!.close()
    q.purge()
    w.resume()
    for (let i = 0; i < 20; i++) q.add(i, { jobId: `r${i}` })
    await w.wait()

    const all = [...(await m.jobs("completed", 0, 100)), ...(await m.jobs("failed", 0, 100)), ...(await m.jobs("cancelled", 0, 100))]
    assert.equal(all.length, 20)
    assert.ok(all.every((r) => r.id.startsWith("r")), ids(all).join())
    const s = await stats(m)
    assert.equal(s.counts.processing, 0)
    assert.equal(s.totals.submitted, 50)
    assert.equal(s.totals.completed, 20)
    for (let i = 0; i < 30; i++) await assert.rejects(m.job(`p${i}`), JobNotFoundError)
  })

  test("many concurrent jobs finishing out of order: page is in finish order, no duplicates, counts add up", async () => {
    const order: string[] = []
    const w = own(
      new Worker<number>(
        async (j) => {
          await sleep((j.data * 7) % 5)
          order.push(`j${j.data}`)
        },
        { name: "tr-8", concurrency: 6 },
      ),
    )
    const q = w.bindQueue({ endedJobs: 40 })
    const m = inspectorOf(q)
    for (let i = 0; i < 120; i++) q.add(i, { jobId: `j${i}` })
    await w.wait()

    const page = await m.jobs("completed", 0, 100)
    assert.equal(page.length, 40)
    assert.deepEqual(ids(page), order.slice(-40).reverse(), "newest first, in finish order")
    assert.equal(new Set(ids(page)).size, 40)
    const s = await stats(m)
    assert.deepEqual(s.totals, { submitted: 120, completed: 120, failed: 0 })
    assert.equal(s.counts.processing, 0)
  })

  test("a stop mid-run: running jobs finish and are recorded, waiting ones stay pending", async () => {
    const release = new Deferred<void>()
    const w = own(
      new Worker<number>(
        async (j) => {
          if (j.data < 2) await release.promise
        },
        { name: "tr-9", concurrency: 2 },
      ),
    )
    const q = w.bindQueue({ endedJobs: 10 })
    const m = inspectorOf(q)
    for (let i = 0; i < 5; i++) q.add(i, { jobId: `s${i}` })
    await eventually(() => m.processing === 2)
    w.stop()
    release.resolve()
    await w.waitUntilStopped()
    const s = await stats(m)
    assert.deepEqual(s.counts, { pending: 3, processing: 0, completed: 2, failed: 0 })
    assert.deepEqual(ids(await m.jobs("pending", 0, 10)), ["s2", "s3", "s4"])
    // restart carries on
    w.start()
    await w.wait()
    assert.equal((await stats(m)).totals.completed, 5)
  })
})

describe("shared storage and counting", () => {
  test("two handles on one storage: each counts only the jobs it added, wherever they run", async () => {
    const shared = new MemoryQueue<JobCell>()
    const release = new Deferred<void>()
    const w1 = own(
      new Worker<number>(
        async (j) => {
          if (j.data === 0) await release.promise
        },
        { concurrency: 1 },
      ),
    )
    const w2 = own(new Worker<number>(() => {}, { concurrency: 1 }))
    const qa = w1.withQueue(shared)
    const qb = w2.withQueue(shared)
    w2.pause()
    const ma = inspectorOf(qa)
    const mb = inspectorOf(qb)

    qa.add(0)
    await eventually(() => ma.processing === 1)
    qb.add(1, { jobId: "b1" })
    qb.add(2, { jobId: "b2" })

    assert.deepEqual(ids(await ma.jobs("pending", 0, 10)), [], "a lists none of b's")
    assert.deepEqual(ids(await mb.jobs("pending", 0, 10)), ["b1", "b2"])
    assert.equal(ma.submitted, 1)
    assert.equal(mb.submitted, 2)

    release.resolve()
    await eventually(() => ma.completed === 1 && mb.completed === 2 && ma.processing === 0 && mb.processing === 0)
    assert.equal(mb.processing, 0, "each gets back what it counted")
  })

  test("a refused add counts nothing", async () => {
    const w = own(new Worker<number>(() => {}, { autoRun: false }))
    const q = w.bindQueue({ capacity: 1 })
    const m = inspectorOf(q)
    assert.ok(q.add(1, { jobId: "a" }))
    assert.equal(q.add(2, { jobId: "b" }), null)
    assert.equal(q.add(3, { jobId: "a" }), null)
    assert.equal(m.submitted, 1)
    assert.equal(q.submitted, 1)
  })

  test("a result over the in-memory store's limit counts failed for the queue, not for the worker, and reaches no errs()", async () => {
    const store = new MemoryWorkflowStore({ resultLimit: 8 })
    const w = own(new ResultWorker<number, string>(() => "x".repeat(20)))
    const errs: Error[] = []
    void (async () => {
      for await (const e of w.errs()) errs.push(e)
    })()
    const q = w.bindQueue()
    const wf = new Workflow(store, { id: "big" })
    wf.add("a", q, 1)
    await wf.submit()
    const r = await done(wf)
    assert.equal(r.tasks[0]!.state, "failed")
    assert.equal(r.tasks[0]!.reason, new ResultTooLargeError().message)

    const m = inspectorOf(q)
    await eventually(() => m.failed === 1)
    assert.deepEqual((await stats(m)).totals, { submitted: 1, completed: 0, failed: 1 })
    assert.equal(w.metrics.successful, 1)
    assert.equal(w.metrics.failed, 0)
    assert.equal(w.metrics.completed, 1)
    await sleep(10)
    assert.deepEqual(errs, [])
  })

  test("the task job id is kept as a failed record with the too-large reason when the queue keeps ended jobs", async () => {
    const store = new MemoryWorkflowStore({ resultLimit: 8 })
    const w = own(new ResultWorker<number, string>(() => "x".repeat(20), { name: "tr-10" }))
    const q = w.bindQueue({ endedJobs: 5 })
    const wf = new Workflow(store, { id: "big2" })
    wf.add("a", q, 1)
    await wf.submit()
    await done(wf)
    const m = inspectorOf(q)
    await eventually(() => m.failed === 1)
    const failed = await m.jobs("failed", 0, 10)
    assert.equal(failed.length, 1)
    assert.equal(failed[0]!.errors![0]!.error, new ResultTooLargeError().message)
    assert.equal(failed[0]!.result, undefined)
  })
})

describe("numIdleWorkers", () => {
  test("free slots while active; zero before the first start and after a stop", async () => {
    const w = own(new Worker<number>(() => {}, { autoRun: false, concurrency: 3 }))
    assert.equal(w.numIdleWorkers, 0, "Initiated: no pool yet")
    w.start()
    assert.equal(w.numIdleWorkers, 3)
    w.stop()
    await w.waitUntilStopped()
    assert.equal(w.numIdleWorkers, 0, "a stopped worker keeps no pool")
    w.start()
    assert.equal(w.numIdleWorkers, 3)
  })

  test("running jobs take slots; a stop in flight keeps the pool until the jobs end", async () => {
    const release = new Deferred<void>()
    const w = own(new Worker<number>(() => release.promise, { concurrency: 3 }))
    const q = w.bindQueue()
    q.add(1)
    await eventually(() => w.numProcessing === 1)
    assert.equal(w.numIdleWorkers, 2)
    w.stop()
    assert.equal(w.status, "Stopping")
    assert.equal(w.numIdleWorkers, 2, "a stopping worker keeps its pool until its running jobs end")
    release.resolve()
    await w.waitUntilStopped()
    assert.equal(w.numIdleWorkers, 0)
  })

  test("a paused worker keeps its idle slots", () => {
    const w = own(new Worker<number>(() => {}, { concurrency: 4 }))
    w.pause()
    assert.equal(w.numIdleWorkers, 4)
  })
})

describe("worker and queue registries", () => {
  test("a queue is listed while its named worker is registered: never for an unnamed one, until the stopped retention for a named one", async () => {
    const anon = own(new Worker<number>(() => {}))
    assert.equal(queueRegistry.has(inspectorOf(anon.bindQueue()).queueId()), false, "unnamed worker: not listed")

    const w = own(new Worker<number>(() => {}, { name: "memq-retention", stoppedRetentionMs: 20 }))
    const id = inspectorOf(w.bindQueue()).queueId()
    assert.ok(queueRegistry.has(id))
    assert.equal(workerRegistry.get("memq-retention"), w)

    w.stop()
    await eventually(() => !queueRegistry.has(id) && !workerRegistry.has("memq-retention"))
    w.start()
    assert.ok(queueRegistry.has(id), "back on restart")
    assert.equal(workerRegistry.get("memq-retention"), w)
  })

  test("a start before the retention ends keeps the worker; retention 0 keeps it forever", async () => {
    const w = own(new Worker<number>(() => {}, { name: "keep-1", stoppedRetentionMs: 30 }))
    w.stop()
    await sleep(10)
    w.start()
    await sleep(60)
    assert.equal(workerRegistry.get("keep-1"), w, "the pending removal was cancelled")

    const forever = own(new Worker<number>(() => {}, { name: "keep-2", stoppedRetentionMs: 0 }))
    forever.stop()
    await sleep(40)
    assert.equal(workerRegistry.get("keep-2"), forever)
  })

  test("a worker that takes over a name unlists the other's queues; the old one's timer never removes the new one", async () => {
    const a = own(new Worker<number>(() => {}, { name: "memq-takeover", stoppedRetentionMs: 20 }))
    const idA = inspectorOf(a.bindQueue()).queueId()
    assert.ok(queueRegistry.has(idA))

    const b = own(new Worker<number>(() => {}, { name: "memq-takeover" }))
    const idB = inspectorOf(b.bindQueue()).queueId()
    assert.equal(queueRegistry.has(idA), false, "a's queue left with a's name")
    assert.ok(queueRegistry.has(idB))
    assert.equal(workerRegistry.get("memq-takeover"), b)

    // a binds while b holds the name: not listed until a takes it back
    const ma = inspectorOf(a.bindQueue())
    assert.equal(queueRegistry.has(ma.queueId()), false)
    a.stop()
    await sleep(50)
    assert.equal(workerRegistry.get("memq-takeover"), b, "a's retention timer compares before it deletes")
    assert.ok(queueRegistry.has(idB))

    await a.waitUntilStopped()
    a.start()
    assert.ok(queueRegistry.has(ma.queueId()), "start re-lists")
    assert.equal(workerRegistry.get("memq-takeover"), a)
    assert.equal(queueRegistry.has(idB), false)
  })

  test("a late drop, after the worker took its name back, keeps its queues listed", () => {
    const w = own(new Worker<number>(() => {}, { name: "memq-late-drop" }))
    const id = inspectorOf(w.bindQueue()).queueId()
    w.dropMemQueues()
    assert.ok(queueRegistry.has(id))
  })

  test("listedQueueIds adds the in-memory queues to the bound ones, sorted", () => {
    class Insp extends MockPersistentQueue {
      queueId(): string {
        return "zz:durable"
      }
      async queueStats(): Promise<QueueStats> {
        return { counts: { pending: 0, processing: 0, completed: 0, failed: 0 }, totals: { submitted: 0, completed: 0, failed: 0 }, paused: false }
      }
      async jobs(): Promise<JobRecord[]> {
        return []
      }
    }
    const w = own(new Worker<number>(() => {}, { name: "listed-ids" }))
    const mem = inspectorOf(w.bindQueue()).queueId()
    w.withQueue(new Insp())
    assert.deepEqual(w.boundQueueIds(), ["zz:durable"])
    assert.deepEqual(w.listedQueueIds(), [mem, "zz:durable"].sort())
  })

  test("a registered priority and fifo handle on one storage-less worker never share an id", () => {
    const w = own(new Worker<number>(() => {}, { name: "uniq" }))
    const seen = new Set<string>()
    for (let i = 0; i < 5; i++) {
      seen.add(inspectorOf(w.bindQueue()).queueId())
      seen.add(inspectorOf(w.withPriorityQueue(new MemoryPriorityQueue<JobCell>())).queueId())
    }
    assert.equal(seen.size, 10)
  })
})

describe("workflow store registry (registerMemWorkflowStore)", () => {
  test("every in-memory store is listed with the scope of the instance id", () => {
    const old = getInstanceId()
    setInstanceId("pod-wf")
    try {
      const a = new MemoryWorkflowStore()
      const b = new MemoryWorkflowStore()
      const listed = listWorkflowStores()
      assert.ok(listed.includes(a))
      assert.ok(listed.includes(b))
      assert.equal(a.scopeId(), "memory:pod-wf")
      assert.equal(memoryScope(), "memory:pod-wf")
    } finally {
      setInstanceId(old)
    }
  })

  test("registering the same store twice lists it twice only once", () => {
    const a = new MemoryWorkflowStore()
    registerMemWorkflowStore(a)
    assert.equal(listWorkflowStores().filter((s) => s === a).length, 1)
  })

  test("a durable store registered by scope is listed once; a memory store in the scope registry is not doubled", () => {
    const durable = {
      scopeId: () => "durable-scope-9",
    } as unknown as Parameters<typeof registerWorkflowStore>[0]
    registerWorkflowStore(durable)
    const mem = new MemoryWorkflowStore()
    try {
      const listed = listWorkflowStores()
      assert.equal(listed.filter((s) => s === durable).length, 1)
      assert.equal(listed.filter((s) => s === mem).length, 1)
    } finally {
      unregisterWorkflowStore(durable)
    }
  })
})

describe("metrics", () => {
  test("increment methods count completed, successful and failed", () => {
    const m = new Metrics()
    m.incCompleted()
    assert.equal(m.completed, 1)
    m.incSuccessful()
    assert.equal(m.successful, 1)
    m.incFailed()
    assert.equal(m.failed, 1)
  })

  test("interleaved updates from many jobs add up; reset zeroes every counter", async () => {
    const m = new Metrics()
    await Promise.all(
      Array.from({ length: 100 }, async () => {
        for (let i = 0; i < 1000; i++) {
          m.incCompleted()
          m.incSuccessful()
          m.incFailed()
          if (i % 250 === 0) await Promise.resolve()
        }
      }),
    )
    assert.equal(m.completed, 100_000)
    assert.equal(m.successful, 100_000)
    assert.equal(m.failed, 100_000)
    m.reset()
    assert.deepEqual([m.completed, m.successful, m.failed], [0, 0, 0])
  })

  test("a worker counts outcomes per job: completed = successful + failed", async () => {
    const w = own(
      new ErrWorker<number>((j) => (j.data % 2 ? new Error("odd") : null), { concurrency: 3 }),
    )
    const q = w.bindQueue()
    for (let i = 0; i < 10; i++) q.add(i)
    await w.wait()
    assert.deepEqual([w.metrics.completed, w.metrics.successful, w.metrics.failed], [10, 5, 5])
  })
})

describe("listed and served gate (Go memQueue.tracked)", () => {
  test("an unnamed worker's queue is not listed: no running-job index, no ended record, totals still count", async () => {
    const release = new Deferred<void>()
    const w = own(new Worker<number>(async () => release.promise, { concurrency: 1 }))
    const q = w.bindQueue({ endedJobs: 5 })
    const m = inspectorOf(q)
    q.add(1, { jobId: "run" })
    await eventually(() => m.processing === 1)
    await assert.rejects(m.job("run"), JobNotFoundError, "not tracked while running")
    release.resolve()
    await eventually(() => m.completed === 1 && w.numProcessing === 0)
    assert.deepEqual(await m.jobs("completed", 0, 10), [], "no record kept")
    assert.equal((await stats(m)).counts.completed, 0)
    assert.equal((await stats(m)).totals.completed, 1, "still totalled")
    assert.equal(m.keeps("run"), false)
  })

  test("a named worker's queue is not tracked or kept until a REST handler is served", async () => {
    setServed(false)
    const release = new Deferred<void>()
    const w = own(new Worker<number>(async () => release.promise, { name: "gate-noserve", concurrency: 1 }))
    const q = w.bindQueue({ endedJobs: 5 })
    const m = inspectorOf(q)
    q.add(1, { jobId: "run" })
    await eventually(() => m.processing === 1)
    await assert.rejects(m.job("run"), JobNotFoundError, "not tracked without a mux")
    release.resolve()
    await eventually(() => m.completed === 1 && w.numProcessing === 0)
    assert.deepEqual(await m.jobs("completed", 0, 10), [])
    assert.equal(m.keeps("run"), false)
  })

  test("named and served: tracked while running, kept when ended", async () => {
    const release = new Deferred<void>()
    const w = own(new Worker<number>(async () => release.promise, { name: "gate-both", concurrency: 1 }))
    const q = w.bindQueue({ endedJobs: 5 })
    const m = inspectorOf(q)
    q.add(1, { jobId: "run" })
    await eventually(() => m.processing === 1)
    assert.equal((await m.job("run")).state, "processing")
    assert.equal(m.keeps("run"), true)
    assert.equal(m.keeps(""), false, "never without an id")
    release.resolve()
    await eventually(() => m.completed === 1 && w.numProcessing === 0)
    assert.deepEqual(ids(await m.jobs("completed", 0, 10)), ["run"])
  })

  test("jobs already running when the handler is served stay untracked until they end", async () => {
    setServed(false)
    const release = new Deferred<void>()
    const w = own(new Worker<number>(async () => release.promise, { name: "gate-late", concurrency: 2 }))
    const q = w.bindQueue({ endedJobs: 5 })
    const m = inspectorOf(q)
    q.add(1, { jobId: "early" })
    await eventually(() => m.processing === 1)
    setServed(true) // a mux is built now
    q.add(2, { jobId: "later" })
    await eventually(() => m.processing === 2)
    await assert.rejects(m.job("early"), JobNotFoundError, "started before the mux: untracked")
    assert.equal((await m.job("later")).state, "processing")
    release.resolve()
    await eventually(() => m.completed === 2 && w.numProcessing === 0)
    assert.deepEqual(ids(await m.jobs("completed", 0, 10)), ["later", "early"], "both ended after the mux: both kept")
  })

  test("the gate is the queue's, not the runner's: a named owner's job run by an unnamed worker is tracked", async () => {
    const shared = new MemoryQueue<JobCell>()
    const release = new Deferred<void>()
    const runner = own(new Worker<number>(async () => release.promise)) // unnamed
    runner.withQueue(shared)
    const owner = own(new Worker<number>(() => {}, { name: "gate-owner" }))
    const q = owner.withQueue(shared)
    const m = inspectorOf(q)
    owner.pause()
    runner.pause()
    q.add(1, { jobId: "x" })
    runner.resume()
    await eventually(() => runner.numProcessing === 1)
    assert.equal((await m.job("x")).state, "processing")
    release.resolve()
    await eventually(() => runner.numProcessing === 0)
  })

  test("a queue bound before its named worker starts is listed by the start", async () => {
    const w = own(new Worker<number>(() => {}, { name: "gate-start", autoRun: false }))
    const q = w.bindQueue({ endedJobs: 5 })
    const m = inspectorOf(q)
    q.add(1, { jobId: "a" })
    assert.equal(m.keeps("a"), false, "not registered yet: not listed")
    w.start()
    assert.equal(m.keeps("a"), true, "start lists it")
    await w.wait()
    assert.deepEqual(ids(await m.jobs("completed", 0, 10)), ["a"])
  })
})
