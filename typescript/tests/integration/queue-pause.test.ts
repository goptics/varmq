import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { Worker } from "../../src/main.ts"
import { ProducerPriorityQueue, ProducerQueue } from "../../src/producer.ts"
import { PauseUnsupportedError } from "../../src/errors.ts"
import { MemoryPriorityQueue, MemoryQueue } from "../../src/storage/index.ts"
import type { JobCell } from "../../src/job/job.ts"
import { MockPersistentQueue, PausableStore, SharedStore, eventually, sleep } from "../helpers.ts"

/** True when nothing satisfying cond happens for ms: a negative assertion with a real wait. */
async function stays(cond: () => boolean, message: string, ms = 40): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    assert.strictEqual(cond(), false, message)
    await sleep(5)
  }
}

describe("a paused queue runs nothing", () => {
  test("in-memory FIFO and priority queues, and durable storage: adds land, the handle counts them, the worker does not", async () => {
    let ran = 0
    const worker = new Worker<number>(() => {
      ran++
    }, 2)
    const fifo = worker.bindQueue()
    const priority = worker.bindPriorityQueue()
    const durable = worker.withQueue(new PausableStore()) // acknowledging storage: the ack path

    const cases = [
      { name: "fifo", queue: fifo, add: (i: number) => fifo.add(i), len: async () => fifo.len },
      { name: "priority", queue: priority, add: (i: number) => priority.add(i, i), len: async () => priority.len },
      { name: "durable", queue: durable, add: (i: number) => durable.add(i), len: () => durable.len() },
    ]
    for (const { name, queue, add, len } of cases) {
      ran = 0
      await queue.pause()
      assert.strictEqual(queue.isPaused, true, name)
      for (let i = 0; i < 5; i++) await add(i)

      await stays(() => ran > 0, `${name}: nothing runs while paused`)
      assert.strictEqual(await len(), 5, `${name}: the handle counts paused jobs`)
      assert.strictEqual(await worker.numPendingExact(), 0, `${name}: the worker does not`)
      await worker.wait({ signal: AbortSignal.timeout(2000) }) // returns: paused jobs are not the worker's

      await queue.resume()
      assert.strictEqual(queue.isPaused, false, name)
      await eventually(() => ran === 5)
    }
    worker.stop()
  })

  test("the built-in storages refuse dequeue while paused and still accept adds", async () => {
    for (const storage of [new MemoryQueue<string>(), new MemoryPriorityQueue<string>()]) {
      const enqueue = (item: string): boolean =>
        storage instanceof MemoryQueue ? storage.enqueue(item) : (storage as MemoryPriorityQueue<string>).enqueue(item, 0)
      storage.pause()
      assert.strictEqual(storage.paused(), true)
      assert.strictEqual(enqueue("a"), true, "adds still land")
      assert.strictEqual(storage.len(), 1)
      assert.strictEqual(storage.dequeue(), null)
      storage.pause() // idempotent
      storage.resume()
      assert.strictEqual(storage.paused(), false)
      assert.strictEqual(storage.dequeue(), "a")
    }
  })
})

describe("resume wakes every bound worker", () => {
  test("through any handle, on in-memory storage shared by several workers", async () => {
    class CountingQueue extends MemoryQueue<JobCell> {
      resumes = 0
      override onPauseChange(fn: (paused: boolean) => void): () => void {
        return super.onPauseChange((paused) => {
          if (!paused) this.resumes++
          fn(paused)
        })
      }
    }
    const storage = new CountingQueue()
    let ran = 0
    const handles = []
    const workers = []
    for (let i = 0; i < 3; i++) {
      const worker = new Worker<number>(() => {
        ran++
      })
      workers.push(worker)
      handles.push(worker.withQueue(storage))
    }

    await handles[0]!.pause()
    handles.forEach((handle, i) => handle.add(i))
    await stays(() => ran > 0, "paused for every worker")

    await handles[2]!.resume()
    assert.strictEqual(storage.resumes, 3, "each worker's hook heard the resume")
    await eventually(() => ran === 3)
    workers.forEach((worker) => worker.stop())
  })

  test("durable pause holds two workers on one storage; one resume runs everything", async () => {
    const store = new PausableStore()
    const seen = new Set<string>()
    let ran = 0
    const make = (name: string) =>
      new Worker<number>(async () => {
        seen.add(name)
        ran++
        await sleep(5)
      })
    const a = make("a")
    const b = make("b")
    const queueA = a.withQueue(store)
    const queueB = b.withQueue(store)
    assert.strictEqual(store.hookCount, 2)

    await queueA.pause() // one handle pauses for every worker
    assert.strictEqual(queueB.isPaused, true, "the flag lives in the storage")
    for (let i = 0; i < 6; i++) await queueB.add(i, { jobId: `j${i}` })
    await stays(() => ran > 0, "no worker takes a job")
    assert.strictEqual(store.items.length, 6, "adds still land")

    await queueB.resume() // from the other handle
    await eventually(() => ran === 6)
    assert.ok(seen.size >= 1)
    a.stop()
    b.stop()
  })

  test("a pause kept in storage holds a worker that binds later", async () => {
    const store = new PausableStore()
    const producer = new ProducerQueue<number>(store)
    await producer.pause()
    await producer.add(1)

    let ran = 0
    const worker = new Worker<number>(() => {
      ran++
    })
    const queue = worker.withQueue(store)
    assert.strictEqual(queue.isPaused, true)
    await stays(() => ran > 0, "a late worker also waits")
    await producer.resume()
    await eventually(() => ran === 1)
    worker.stop()
  })

  test("closing a facade drops its pause hook", async () => {
    const store = new PausableStore()
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(store)
    assert.strictEqual(store.hookCount, 1)
    await queue.close()
    assert.strictEqual(store.hookCount, 0)
  })
})

describe("worker pause and queue pause are separate", () => {
  test("a job runs only when neither is paused; resuming one does not resume the other", async () => {
    let ran = 0
    const worker = new Worker<number>(() => {
      ran++
    })
    const queue = worker.bindQueue()

    worker.pause()
    await queue.pause()
    queue.add(1)

    worker.resume()
    await stays(() => ran > 0, "the queue is still paused")

    worker.pause()
    await queue.resume()
    await stays(() => ran > 0, "the worker is still paused")

    worker.resume()
    await eventually(() => ran === 1)
    worker.stop()
  })
})

describe("a stale pause cache", () => {
  /** Paused by another process: its cache says running until a dequeue finds the flag. */
  class StaleStore extends SharedStore {
    remote = false
    cache = false
    dequeues = 0
    pause(): void {
      this.remote = true
      this.cache = true
    }
    resume(): void {
      this.remote = false
      this.cache = false
    }
    paused(): boolean {
      return this.cache
    }
    override dequeue(): Promise<{ payload: string; ackId: string } | null> {
      this.dequeues++
      if (this.remote) {
        this.cache = true
        return Promise.resolve(null)
      }
      return super.dequeue()
    }
  }

  test("costs one empty pop, never a spin, and is no error; a resume without a notifier is still seen", async () => {
    const store = new StaleStore()
    let ran = 0
    const errors: Error[] = []
    const worker = new Worker<number>(
      () => {
        ran++
      },
      { errorHandler: (_worker, error) => void errors.push(error) },
    )
    const queue = worker.withQueue(store)

    store.remote = true // paused elsewhere; this process has not heard
    await queue.add(1)
    await stays(() => ran > 0, "the storage refuses")
    assert.ok(store.dequeues <= 2, `no spin (${store.dequeues} dequeues)`)
    assert.strictEqual(queue.isPaused, true, "the refused dequeue set the cache")

    await queue.resume() // no PauseNotifier: the dry resync notices the items
    await eventually(() => ran === 1)
    await queue.add(2)
    await eventually(() => ran === 2)
    assert.deepStrictEqual(errors, [], "a refused dequeue is not an error")
    worker.stop()
  })
})

describe("storage that cannot pause", () => {
  test("says so: PauseUnsupportedError, isPaused false", async () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const durable = worker.withQueue(new MockPersistentQueue())
    await assert.rejects(durable.pause(), PauseUnsupportedError)
    await assert.rejects(durable.resume(), PauseUnsupportedError)
    assert.strictEqual(durable.isPaused, false)

    const producer = new ProducerQueue<number>(new MockPersistentQueue())
    await assert.rejects(producer.pause(), PauseUnsupportedError)

    // A custom in-memory storage with no pause methods.
    const inner = new MemoryQueue<JobCell>()
    const plain = {
      len: () => inner.len(),
      values: () => inner.values(),
      purge: () => inner.purge(),
      close: () => inner.close(),
      enqueue: (item: JobCell) => inner.enqueue(item),
      enqueueOnce: (item: JobCell, id: string) => inner.enqueueOnce(item, id),
      dequeue: () => inner.dequeue(),
    }
    const custom = worker.withQueue(plain)
    await assert.rejects(custom.pause(), PauseUnsupportedError)
    assert.strictEqual(custom.isPaused, false)
  })

  test("a producer handle forwards pause to a pausable storage", async () => {
    const fifo = new ProducerQueue<number>(new PausableStore())
    await fifo.pause()
    assert.strictEqual(fifo.isPaused, true)
    await fifo.resume()
    assert.strictEqual(fifo.isPaused, false)

    const priority = new ProducerPriorityQueue<number>(new PausableStore())
    await priority.pause()
    assert.strictEqual(priority.isPaused, true)
    await priority.resume()
    assert.strictEqual(priority.isPaused, false)
  })
})

describe("pause and resume racing adds", () => {
  test("every job runs once and no error is reported", async () => {
    let ran = 0
    const errors: Error[] = []
    const worker = new Worker<number>(
      () => {
        ran++
      },
      { concurrency: 4, errorHandler: (_worker, error) => void errors.push(error) },
    )
    const queue = worker.bindQueue()

    const adds = (async () => {
      for (let i = 0; i < 2000; i++) {
        queue.add(i)
        if (i % 100 === 0) await sleep(0)
      }
    })()
    const toggles = (async () => {
      for (let i = 0; i < 200; i++) {
        await queue.pause()
        await queue.resume()
        if (i % 20 === 0) await sleep(0)
      }
    })()
    await Promise.all([adds, toggles])
    await queue.resume()
    await eventually(() => ran === 2000, 5000)
    assert.deepStrictEqual(errors, [])
    worker.stop()
  })

  test("durable storage: toggling while adding still runs every job", async () => {
    const store = new PausableStore()
    let ran = 0
    const worker = new Worker<number>(() => {
      ran++
    }, 3)
    const queue = worker.withQueue(store)
    await Promise.all([
      (async () => {
        for (let i = 0; i < 300; i++) await queue.add(i)
      })(),
      (async () => {
        for (let i = 0; i < 60; i++) {
          await queue.pause()
          await sleep(1)
          await queue.resume()
        }
      })(),
    ])
    await queue.resume()
    await eventually(() => ran === 300, 5000)
    worker.stop()
  })
})
