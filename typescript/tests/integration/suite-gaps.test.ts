import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ErrWorker, ResultWorker, Worker, errFunc, func, resultFunc } from "../../src/main.ts"
import { Topic } from "../../src/topic.ts"
import { DuplicateSubscriptionError, WorkerStateError } from "../../src/errors.ts"
import type { Strategy } from "../../src/types.ts"
import { eventually, tick } from "../helpers.ts"

/** Handler order of `n` jobs across named sources, one slot, autoRun off. */
function recorder(strategy: Strategy): { worker: Worker<string>; seen: string[] } {
  const seen: string[] = []
  const worker = new Worker<string>((job) => void seen.push(job.data), { concurrency: 1, strategy, autoRun: false })
  return { worker, seen }
}

describe("topics (Go topic_test.go core)", () => {
  test("publish is false with no subscriber, after close, and when full", () => {
    const empty = new Topic<number>()
    assert.strictEqual(empty.publish(1), false, "no subscriber")

    const worker = new Worker<number>(() => {}, { autoRun: false })
    const topic = new Topic<number>({ capacity: 2 })
    worker.withTopic(topic)
    assert.strictEqual(topic.publish(1), true)
    assert.strictEqual(topic.publish(2), true)
    assert.strictEqual(topic.isFull, true)
    assert.strictEqual(topic.publish(3), false, "full")

    topic.close()
    assert.strictEqual(topic.publish(4), false, "closed")
    topic.close() // idempotent
  })

  test("a second subscription from the same worker throws DuplicateSubscriptionError; another worker may subscribe", () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const topic = new Topic<number>()
    worker.withTopic(topic)
    assert.throws(() => worker.withTopic(topic), DuplicateSubscriptionError)
    const other = new Worker<number>(() => {}, { autoRun: false })
    other.withTopic(topic)
    assert.strictEqual(topic.numSubscribers, 2)
  })

  test("unsubscribe drops unread payloads; the worker can subscribe again", async () => {
    const seen: number[] = []
    const worker = new Worker<number>((job) => void seen.push(job.data), { autoRun: false })
    const topic = new Topic<number>()
    const sub = worker.withTopic(topic)
    topic.publish(1)
    assert.strictEqual(sub.len, 1)
    sub.unsubscribe()
    sub.unsubscribe() // idempotent
    assert.strictEqual(topic.numSubscribers, 0)
    assert.strictEqual(topic.publish(2), false, "no subscriber left")

    const again = worker.withTopic(topic)
    topic.publish(3)
    assert.strictEqual(again.len, 1)
    worker.start()
    await eventually(() => seen.length === 1)
    assert.deepStrictEqual(seen, [3], "the dropped payload did not come back")
    worker.stop()
  })

  test("capacity and isFull on the subscription follow its own unread count", () => {
    const slow = new Worker<number>(() => {}, { autoRun: false })
    const fast = new Worker<number>(() => {}, { autoRun: false })
    const topic = new Topic<number>({ capacity: 2 })
    const slowSub = slow.withTopic(topic)
    const fastSub = fast.withTopic(topic)
    topic.publish(1)
    topic.publish(2)
    assert.strictEqual(slowSub.isFull, true)
    assert.strictEqual(fastSub.isFull, true)
    fastSub.purge()
    assert.strictEqual(fastSub.isFull, false)
    assert.strictEqual(slowSub.isFull, true, "the slowest subscription keeps the topic full")
    assert.strictEqual(topic.isFull, true)
    assert.strictEqual(topic.publish(3), false)
  })

  test("a late subscriber misses earlier payloads", async () => {
    const early: number[] = []
    const late: number[] = []
    const a = new Worker<number>((job) => void early.push(job.data))
    const b = new Worker<number>((job) => void late.push(job.data))
    const topic = new Topic<number>()
    a.withTopic(topic)
    topic.publish(1)
    b.withTopic(topic)
    topic.publish(2)
    await eventually(() => early.length === 2 && late.length === 1)
    assert.deepStrictEqual(early, [1, 2])
    assert.deepStrictEqual(late, [2])
    a.stop()
    b.stop()
  })

  test("a topic subscription ranks among the worker's sources by priority", async () => {
    // Topic outranks the queue.
    {
      const { worker, seen } = recorder("priority")
      const queue = worker.bindQueue({ priority: 5 })
      const topic = new Topic<string>()
      worker.withTopic(topic, { priority: 1 })
      queue.add("q1")
      queue.add("q2")
      topic.publish("t1")
      topic.publish("t2")
      worker.start()
      await eventually(() => seen.length === 4)
      assert.deepStrictEqual(seen, ["t1", "t2", "q1", "q2"])
      worker.stop()
    }
    // Queue outranks the topic.
    {
      const { worker, seen } = recorder("priority")
      const queue = worker.bindQueue({ priority: 1 })
      const topic = new Topic<string>()
      worker.withTopic(topic, { priority: 5 })
      queue.add("q1")
      queue.add("q2")
      topic.publish("t1")
      topic.publish("t2")
      worker.start()
      await eventually(() => seen.length === 4)
      assert.deepStrictEqual(seen, ["q1", "q2", "t1", "t2"])
      worker.stop()
    }
  })
})

describe("func / errFunc / resultFunc", () => {
  test("func runs a function payload", async () => {
    const errors: string[] = []
    let ran = 0
    const worker = new Worker(func(), { errorHandler: (_w, e) => void errors.push(e.message) })
    const queue = worker.bindQueue()
    const job = queue.add(() => void ran++)
    assert.ok(job)
    await job.wait()
    assert.strictEqual(ran, 1)
    assert.deepStrictEqual(errors, [])
    worker.stop()
  })

  test("errFunc returns the function's error, null means success", async () => {
    const worker = new ErrWorker(errFunc())
    const queue = worker.bindQueue()
    const boom = new Error("boom")
    assert.strictEqual(await queue.add(() => boom)!.err(), boom)
    assert.strictEqual(await queue.add(() => null)!.err(), null)
    assert.strictEqual(await queue.add(() => undefined)!.err(), null)
    worker.stop()
  })

  test("resultFunc returns the function's result, sync or async; a throw is the job's error", async () => {
    const worker = new ResultWorker(resultFunc<number>())
    const queue = worker.bindQueue()
    assert.strictEqual(await queue.add(() => 21 * 2)!.result(), 42)
    assert.strictEqual(await queue.add(async () => 7)!.result(), 7)
    await assert.rejects(
      queue.add(() => {
        throw new Error("nope")
      })!.result(),
      /nope/,
    )
    worker.stop()
  })
})

describe("max-len and min-len strategies", () => {
  async function firstRun(strategy: Strategy): Promise<string> {
    const { worker, seen } = recorder(strategy)
    const a = worker.bindQueue()
    const b = worker.bindQueue()
    a.add("a1")
    b.add("b1")
    b.add("b2")
    b.add("b3")
    worker.start()
    await eventually(() => seen.length === 4)
    worker.stop()
    return seen[0]!
  }

  test("max-len serves the longest queue first", async () => {
    assert.strictEqual(await firstRun("max-len"), "b1")
  })

  test("min-len serves the shortest non-empty queue first", async () => {
    assert.strictEqual(await firstRun("min-len"), "a1")
  })

  test("min-len skips an empty queue", async () => {
    const { worker, seen } = recorder("min-len")
    worker.bindQueue()
    const b = worker.bindQueue()
    b.add("b1")
    worker.start()
    await eventually(() => seen.length === 1)
    assert.deepStrictEqual(seen, ["b1"])
    worker.stop()
  })
})

describe("worker state errors", () => {
  function code(fn: () => void): string | undefined {
    try {
      fn()
    } catch (error) {
      assert.ok(error instanceof WorkerStateError)
      return error.code
    }
    return undefined
  }

  test("start twice, stop from Initiated, resume after stop", () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    assert.strictEqual(worker.status, "Initiated")
    assert.strictEqual(code(() => worker.stop()), "not-running")
    worker.start()
    assert.strictEqual(code(() => worker.start()), "running")
    worker.stop()
    assert.strictEqual(code(() => worker.resume()), "stopped")
  })

  test("tunePool to the same value is same-concurrency; on a stopped worker it is a state error", async () => {
    const worker = new Worker<number>(() => {}, { concurrency: 3 })
    assert.strictEqual(code(() => worker.tunePool(3)), "same-concurrency")
    worker.tunePool(4)
    assert.strictEqual(worker.numConcurrency, 4)
    worker.stop()
    await tick()
    assert.strictEqual(code(() => worker.tunePool(5)), "stopped")
  })
})
