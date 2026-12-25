import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { Worker } from "../../src/main.ts"
import type { FacadeStorage } from "../../src/queues.ts"
import { waitRecheckMs } from "../../src/wait.ts"
import { Deferred, MockPersistentQueue, sleep, tick } from "../helpers.ts"

/**
 * A persistent mock whose dequeue stays pending until the test resolves it,
 * so pause/stop/restart races are synchronized by controlled deferreds, not
 * by sleeps.
 */
class GatedQueue extends MockPersistentQueue {
  readonly pops: Array<Deferred<{ payload: string; ackId: string } | null>> = []
  #seq = 0

  override dequeue(): Promise<{ payload: string; ackId: string } | null> {
    const pop = new Deferred<{ payload: string; ackId: string } | null>()
    this.pops.push(pop)
    return pop.promise
  }

  /** Takes the next stored item into pending, as a real dequeue would. */
  take(): { payload: string; ackId: string } | null {
    const item = this.items.shift()
    if (item === undefined) return null
    const ackId = `gated-${this.#seq++}`
    this.pending.set(ackId, item.payload)
    return { payload: item.payload, ackId }
  }

  resolvePop(item = this.take()): void {
    const pop = this.pops.shift()
    assert.ok(pop, "no pop in flight")
    pop.resolve(item)
  }
}

/** A custom in-memory storage whose dequeue always throws. */
class ThrowingQueue implements FacadeStorage {
  items: unknown[] = []

  enqueue(item: unknown): boolean {
    this.items.push(item)
    return true
  }

  len(): number {
    return this.items.length
  }

  dequeue(): unknown {
    throw new Error("dequeue exploded")
  }

  values(): unknown[] {
    return [...this.items]
  }

  purge(): void {
    this.items = []
  }

  close(): void {}
}

/** Counts live recheck timers scheduled by waits (others are ignored). */
function trackRecheckTimers() {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const live = new Set<ReturnType<typeof setTimeout>>()

  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    const timer = originalSetTimeout(fn as never, ms, ...args)
    if (ms === waitRecheckMs) live.add(timer)
    return timer
  }) as typeof setTimeout
  globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => {
    live.delete(timer)
    return originalClearTimeout(timer)
  }) as typeof clearTimeout

  return {
    live,
    restore() {
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    },
  }
}

describe("in-flight asynchronous pops", () => {
  test("pause waits for a pop already in flight, and its job runs before Paused", async () => {
    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    const storage = new GatedQueue()
    const queue = worker.withQueue(storage)
    await queue.add(1)

    // The pop reserved a concurrency slot before awaiting the storage.
    assert.strictEqual(worker.numProcessing, 1)

    const paused = worker.pauseAndWait()
    let settled = false
    void paused.then(() => {
      settled = true
    })
    await tick()
    assert.strictEqual(settled, false, "pauseAndWait resolved while the pop was still in flight")
    assert.strictEqual(worker.status, "Pausing")

    storage.resolvePop()
    await paused
    assert.deepStrictEqual(handled, [1], "the popped job must run before the pause completes")
    assert.strictEqual(worker.status, "Paused")
    worker.stop()
  })

  test("stop waits for a pop already in flight; its job still runs before Stopped", async () => {
    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    const storage = new GatedQueue()
    const queue = worker.withQueue(storage)
    await queue.add(7)

    const stopped = worker.stopAndWait()
    let settled = false
    void stopped.then(() => {
      settled = true
    })
    await tick()
    assert.strictEqual(settled, false, "stopAndWait resolved while the pop was still in flight")

    storage.resolvePop()
    await stopped
    assert.deepStrictEqual(handled, [7], "the popped job must run before the stop completes")
    assert.strictEqual(worker.status, "Stopped")
  })

  test("restart does not dispatch again before the in-flight pop resolves", async () => {
    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    const storage = new GatedQueue()
    const queue = worker.withQueue(storage)
    await queue.add(1)

    const restarted = worker.restart()
    let settled = false
    void restarted.then(() => {
      settled = true
    })
    await tick()
    assert.strictEqual(settled, false, "restart finished while the pop was still in flight")
    assert.strictEqual(storage.pops.length, 1, "a second pop started before the first resolved")

    storage.resolvePop()
    await restarted
    assert.deepStrictEqual(handled, [1])
    assert.strictEqual(worker.status, "Idle")

    await worker.wait()
    assert.strictEqual(worker.numProcessing, 0)
    worker.stop()
  })

  test("wait includes a dispatch whose pop just cleared the pending hint", async () => {
    const handled: number[] = []
    const release = new Deferred<void>()
    const worker = new Worker<number>(async (job) => {
      handled.push(job.data)
      await release.promise
    })
    const storage = new GatedQueue()
    const queue = worker.withQueue(storage)
    await queue.add(5)
    const pop = storage.pops[0]!

    // Runs after the source decremented its hint but before the worker could
    // count the popped job.
    let early: Promise<void> | null = null
    let earlySettled = false
    pop.promise.then(() => {
      early = worker.wait()
      void early.then(() => {
        earlySettled = true
      })
    })

    pop.resolve(storage.take())
    await tick()
    assert.ok(early)
    assert.strictEqual(earlySettled, false, "wait resolved while a dispatch was still in flight")

    release.resolve()
    await worker.wait()
    assert.deepStrictEqual(handled, [5])
    worker.stop()
  })
})

describe("storage errors", () => {
  test("a throwing custom dequeue is reported, not thrown out of add", () => {
    const errors: Error[] = []
    const worker = new Worker<number>(() => {}, {
      errorHandler: (_worker, error) => {
        errors.push(error)
      },
    })
    const queue = worker.withQueue(new ThrowingQueue() as never)

    let threw: unknown = null
    try {
      queue.add(1)
    } catch (error) {
      threw = error
    }

    assert.strictEqual(threw, null, "add leaked a storage exception")
    assert.deepStrictEqual(
      errors.map((error) => error.message),
      ["dequeue exploded"],
    )
    worker.stop()
  })

  test("a rejected asynchronous dequeue is reported and releases its reservation", async () => {
    const errors: Error[] = []
    class RejectingQueue extends MockPersistentQueue {
      override dequeue(): Promise<{ payload: string; ackId: string } | null> {
        this.items.shift()
        return Promise.reject(new Error("pop failed"))
      }
    }

    const worker = new Worker<number>(() => {}, {
      errorHandler: (_worker, error) => {
        errors.push(error)
      },
    })
    const storage = new RejectingQueue()
    const queue = worker.withQueue(storage)
    await queue.add(1)

    await worker.wait()
    assert.deepStrictEqual(
      errors.map((error) => error.message),
      ["pop failed"],
    )
    assert.strictEqual(worker.numProcessing, 0)
    worker.stop()
  })
})

describe("wait cleanup", () => {
  test("an aborted wait clears its recheck timer and never keeps the process alive", async () => {
    const worker = new Worker<number>(() => {})
    const tracker = trackRecheckTimers()
    const controller = new AbortController()
    const reason = new Error("give up")
    try {
      const waitUntilStopped = worker.waitUntilStopped.bind(worker) as (options?: {
        signal?: AbortSignal
      }) => Promise<void>
      const pending = waitUntilStopped({ signal: controller.signal })
      await tick()
      assert.strictEqual(tracker.live.size, 1, "the wait scheduled no recheck timer")
      for (const timer of tracker.live) {
        assert.strictEqual((timer as { hasRef?: () => boolean }).hasRef?.() ?? false, false)
      }

      controller.abort(reason)
      // Bounded: an implementation that ignores the signal fails here, not hangs.
      const outcome = await Promise.race([
        pending.then(
          () => "resolved" as const,
          (error: unknown) => error,
        ),
        sleep(100).then(() => "timeout" as const),
      ])
      assert.strictEqual(outcome, reason)

      await tick()
      assert.strictEqual(tracker.live.size, 0, "an aborted wait left its recheck timer live")
    } finally {
      tracker.restore()
      worker.stop()
    }
  })
})
