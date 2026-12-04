import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import { JobCell, serializeJob } from "../../src/job/job.ts"
import type { Job } from "../../src/job/handles.ts"
import type { FacadeStorage } from "../../src/queues.ts"
import type { IQueue } from "../../src/storage/interfaces.ts"
import { setDefaultErrorHandler, setDefaultSignal } from "../../src/config.ts"
import { Deferred, MockPersistentQueue, projectRoot, tick } from "../helpers.ts"

/** A custom in-memory storage whose len always throws. */
class ThrowingLenQueue implements FacadeStorage {
  items: unknown[] = []

  enqueue(item: unknown): boolean {
    this.items.push(item)
    return true
  }

  len(): number {
    throw new Error("len failed")
  }

  dequeue(): unknown {
    return this.items.shift() ?? null
  }

  values(): unknown[] {
    return [...this.items]
  }

  purge(): void {
    this.items = []
  }

  close(): void {}
}

describe("handler job facade", () => {
  test("handlers receive a complete Job<T>, not the raw cell", async () => {
    const seen = {
      view: null as Job<number> | null,
      status: "",
      isClosed: true,
      abortedDuring: true,
      signal: null as AbortSignal | null,
    }
    const worker = new Worker<number>((job) => {
      seen.view = job
      seen.status = job.status
      seen.isClosed = job.isClosed
      seen.abortedDuring = job.signal.aborted
      seen.signal = job.signal
    })
    const queue = worker.bindQueue()

    const handle = queue.add(42, { jobId: "j1" })
    assert.ok(handle)
    await handle.wait()

    const view = seen.view!
    assert.ok(view)
    assert.ok(!(view instanceof JobCell), "the handler received the raw cell")
    assert.strictEqual(view.id, "j1")
    assert.strictEqual(view.data, 42)
    assert.strictEqual(seen.status, "Processing")
    assert.strictEqual(seen.isClosed, false)
    assert.ok(seen.signal instanceof AbortSignal)
    assert.strictEqual(seen.abortedDuring, false)
    assert.strictEqual(typeof view.wait, "function")
    assert.strictEqual(typeof view.close, "function")
    assert.strictEqual(view.isClosed, true)
    assert.strictEqual(seen.signal.aborted, true, "the job signal aborts when its run ends")
    await view.wait() // already closed: resolves
  })

  test("error and result handlers receive the same complete facade", async () => {
    const views: Array<Job<number> | null> = []

    const errWorker = new ErrWorker<number>((job) => {
      views.push(job)
      return null
    })
    const resultWorker = new ResultWorker<number, string>((job) => {
      views.push(job)
      return "ok"
    })

    const errJob = errWorker.bindQueue().add(1)
    const resultJob = resultWorker.bindQueue().add(2)
    assert.ok(errJob)
    assert.ok(resultJob)
    assert.strictEqual(await resultJob.result(), "ok")
    await errJob.wait()

    assert.strictEqual(views.length, 2)
    for (const view of views) {
      assert.ok(view)
      assert.ok(!(view instanceof JobCell))
      assert.strictEqual(typeof view.wait, "function")
      assert.ok(view.signal instanceof AbortSignal)
      assert.strictEqual(view.signal.aborted, true)
    }
  })
})

describe("exact pending and idle slots", () => {
  test("numPendingExact reads storage exactly while numPending stays a hint", async () => {
    const storage = new MockPersistentQueue()
    await storage.enqueue(serializeJob("a", 1), "a")
    await storage.enqueue(serializeJob("b", 2), "b")

    const worker = new Worker<number>(() => {}, { autoRun: false })
    worker.withQueue(storage)

    assert.strictEqual(worker.numPending, 0) // the refresh is asynchronous: still the hint
    assert.strictEqual(await worker.numPendingExact(), 2)

    worker.start()
    await worker.wait()
    assert.strictEqual(await worker.numPendingExact(), 0)
    assert.strictEqual(worker.status, "Idle")
    worker.stop()
  })

  test("numIdleWorkers reports free concurrency slots", async () => {
    const gate = new Deferred<void>()
    const worker = new Worker<number>(
      async () => {
        await gate.promise
      },
      { concurrency: 3 },
    )
    assert.strictEqual(worker.numIdleWorkers, 3)

    const queue = worker.bindQueue()
    queue.add(1)
    assert.strictEqual(worker.numIdleWorkers, 2)
    assert.strictEqual(worker.numProcessing, 1)

    await tick()
    gate.resolve()
    await worker.wait()
    assert.strictEqual(worker.numIdleWorkers, 3)
    worker.stop()
  })
})

describe("signal-aware waits", () => {
  test("worker waits reject with the signal's reason", async () => {
    const worker = new Worker<number>(() => {})
    const reason = new Error("worker wait aborted")

    const pending = worker.waitUntilStopped({ signal: AbortSignal.abort(reason) })
    await assert.rejects(pending, (error) => error === reason)

    const controller = new AbortController()
    const live = worker.wait({ signal: controller.signal })
    controller.abort(reason)
    await assert.rejects(live, (error) => error === reason)

    await worker.stopAndWait()
  })

  test("job and group waits reject with the signal's reason", async () => {
    const reason = new Error("handle wait aborted")
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.bindQueue()
    const job = queue.add(1)
    const group = queue.addAll([{ data: 2 }, { data: 3 }])
    assert.ok(job)

    const controller = new AbortController()
    const jobWait = job.wait({ signal: controller.signal })
    const groupWait = group.wait({ signal: controller.signal })
    controller.abort(reason)

    await assert.rejects(jobWait, (error) => error === reason)
    await assert.rejects(groupWait, (error) => error === reason)

    // Without a signal the waits still resolve once the jobs close.
    worker.start()
    await job.wait()
    await group.wait()
    await worker.wait()
    worker.stop()
  })

  test("waitAndPause and waitAndStop accept a signal", async () => {
    const reason = new Error("composed wait aborted")
    const worker = new Worker<number>(() => {})
    const controller = new AbortController()

    const paused = worker.waitAndPause({ signal: controller.signal })
    controller.abort(reason)
    await assert.rejects(paused, (error) => error === reason)

    const stopped = worker.waitAndStop({ signal: AbortSignal.abort(reason) })
    await assert.rejects(stopped, (error) => error === reason)
    await worker.stopAndWait()
  })
})

describe("storage length errors", () => {
  test("a throwing custom len is contained through worker errors", async () => {
    const errors: Error[] = []
    const worker = new Worker<number>(() => {}, {
      errorHandler: (_worker, error) => {
        errors.push(error)
      },
    })
    worker.withQueue(new ThrowingLenQueue() as unknown as IQueue<JobCell>)

    assert.strictEqual(worker.numPending, 0)
    assert.strictEqual(await worker.numPendingExact(), 0)
    assert.ok(errors.length >= 1)
    assert.strictEqual(errors[0]!.message, "len failed")
    worker.stop()
  })
})

describe("process-wide defaults", () => {
  test("a default error handler sees handler failures", async () => {
    const errors: Error[] = []
    setDefaultErrorHandler((_worker, error) => {
      errors.push(error)
    })
    try {
      const worker = new Worker<number>(() => {
        throw new Error("boom")
      })
      const job = worker.bindQueue().add(1)
      assert.ok(job)
      await job.wait()
      assert.deepStrictEqual(
        errors.map((error) => error.message),
        ["boom"],
      )
      worker.stop()
    } finally {
      setDefaultErrorHandler(null)
    }
  })

  test("a default signal stops workers created afterwards", async () => {
    const controller = new AbortController()
    setDefaultSignal(controller.signal)
    try {
      const worker = new Worker<number>(() => {})
      assert.strictEqual(worker.isIdle, true)
      controller.abort()
      await worker.waitUntilStopped()
      assert.strictEqual(worker.status, "Stopped")
    } finally {
      setDefaultSignal(null)
    }
  })
})

describe("tunePool", () => {
  test("shrinking then growing keeps the running count within the limit", async () => {
    const gates: Deferred<void>[] = []
    let active = 0
    const worker = new Worker<number>(
      async () => {
        active++
        assert.ok(active <= worker.numConcurrency)
        const gate = new Deferred<void>()
        gates.push(gate)
        await gate.promise
        active--
      },
      { concurrency: 2 },
    )
    const queue = worker.bindQueue()
    queue.add(1)
    queue.add(2)
    queue.add(3)

    await tick()
    assert.strictEqual(worker.numProcessing, 2)

    worker.tunePool(1)
    gates.shift()!.resolve()
    await tick()
    assert.strictEqual(worker.numProcessing, 1, "a shrunk pool started another job")

    worker.tunePool(3)
    for (let guard = 0; worker.numProcessing > 0; guard++) {
      assert.ok(guard < 100, "tuned worker never drained")
      await tick()
      for (const gate of gates.splice(0)) gate.resolve()
    }
    await worker.wait()
    assert.strictEqual(worker.numProcessing, 0)
    assert.strictEqual(worker.numIdleWorkers, 3)
    worker.stop()
  })
})

describe("job waiters", () => {
  test("every result(), await and wait() settles, before and after the run", async () => {
    const gate = new Deferred<void>()
    const worker = new ResultWorker<number, number>(async (job) => {
      await gate.promise
      if (job.data < 0) throw new Error("neg")
      return job.data * 2
    }, 2)
    const queue = worker.bindQueue()
    const ok = queue.add(5)!
    const bad = queue.add(-1)!
    const early = Promise.all([
      ok.result(),
      ok.result(),
      ok,
      ok.err(),
      ok.wait(),
      bad.result().catch((e: Error) => e.message),
      bad.err().then((e) => e?.message),
      bad.wait(),
    ])
    gate.resolve()
    assert.deepStrictEqual(await early, [10, 10, 10, null, undefined, "neg", "neg", undefined])
    assert.strictEqual(await ok.result(), 10)
    assert.strictEqual(await ok, 10)
    assert.strictEqual(await bad.result().catch((e: Error) => e.message), "neg")
    assert.strictEqual(await ok.wait(), undefined)
    worker.stop()
  })

  test("ErrWorker err() resolves for every waiter", async () => {
    const worker = new ErrWorker<number>((job) => (job.data < 0 ? new Error("neg") : null), 1)
    const queue = worker.bindQueue()
    const ok = queue.add(1)!
    const bad = queue.add(-1)!
    const got = await Promise.all([ok.err(), ok.err(), bad.err(), bad.err()])
    assert.deepStrictEqual(got.map((e) => e?.message ?? null), [null, null, "neg", "neg"])
    worker.stop()
  })

  test("a throwing release waiter does not stop the others or the group", () => {
    // own process: node:test fails any test that leaves an unhandled rejection
    const code = `import { JobCell } from "@goptics/varmq"
const calls = [], rejected = []
let closed = 0
process.on("unhandledRejection", (e) => rejected.push(e.message))
const cell = new JobCell(1, "", { onClosed: () => closed++, onResult() {}, onError() {} })
cell.onRelease(() => { throw new Error("boom") })
cell.onRelease(() => calls.push("second"))
const released = cell.released
cell.close()
await released
await new Promise((r) => setTimeout(r, 10))
console.log(JSON.stringify({ calls, closed, rejected }))`
    const args = "Bun" in globalThis ? ["-e", code] : ["--input-type=module", "-e", code]
    const r = spawnSync(process.execPath, args, { cwd: projectRoot(), encoding: "utf8", timeout: 30_000 })
    assert.equal(r.status, 0, r.stderr)
    assert.deepStrictEqual(JSON.parse(r.stdout), { calls: ["second"], closed: 1, rejected: ["boom"] })
  })
})
