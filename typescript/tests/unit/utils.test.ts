import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { Heap } from "../../src/utils/heap.ts"
import { Countdown, Deferred } from "../../src/utils/deferred.ts"
import { AsyncChannel } from "../../src/utils/async-channel.ts"
import { cpuCount } from "../../src/utils/cpu-count.ts"
import { asError } from "../../src/utils/error.ts"

describe("Heap", () => {
  test("pops in comparator order", () => {
    const heap = new Heap<number>((a, b) => a - b)
    heap.push(5)
    heap.push(1)
    heap.push(3)

    assert.strictEqual(heap.size, 3)
    assert.strictEqual(heap.pop(), 1)
    assert.strictEqual(heap.pop(), 3)
    assert.strictEqual(heap.pop(), 5)
    assert.strictEqual(heap.pop(), undefined)
  })

  test("breaks ties with the comparator's second term", () => {
    const heap = new Heap<{ priority: number; seq: number }>(
      (a, b) => a.priority - b.priority || a.seq - b.seq,
    )
    heap.push({ priority: 1, seq: 2 })
    heap.push({ priority: 1, seq: 1 })
    heap.push({ priority: 0, seq: 9 })

    assert.strictEqual(heap.pop()!.seq, 9)
    assert.strictEqual(heap.pop()!.seq, 1)
    assert.strictEqual(heap.pop()!.seq, 2)
  })

  test("raw exposes the backing array and clear empties it", () => {
    const heap = new Heap<number>((a, b) => a - b)
    heap.push(2)
    heap.push(4)
    assert.strictEqual(heap.raw.length, 2)

    heap.clear()
    assert.strictEqual(heap.size, 0)
    assert.strictEqual(heap.pop(), undefined)
  })
})

describe("Countdown", () => {
  test("resolves when the count reaches zero", async () => {
    const latch = new Countdown(3)
    assert.strictEqual(latch.count, 3)

    const done = latch.wait()
    assert.strictEqual(latch.done(), false)
    assert.strictEqual(latch.done(), false)
    assert.strictEqual(latch.done(), true)
    assert.strictEqual(latch.count, 0)

    await done
    await latch.wait() // idempotent once resolved
  })

  test("never counts below zero", () => {
    const latch = new Countdown(1)
    assert.strictEqual(latch.done(), true)
    assert.strictEqual(latch.done(), false)
    assert.strictEqual(latch.count, 0)
  })

  test("a zero count starts resolved", async () => {
    const latch = new Countdown(0)
    assert.strictEqual(latch.count, 0)
    await latch.wait()
    assert.strictEqual(latch.done(), false)
  })
})

describe("Deferred", () => {
  test("resolves and rejects", async () => {
    const d = new Deferred<number>()
    d.resolve(7)
    assert.strictEqual(await d.promise, 7)

    const e = new Deferred<number>()
    e.reject(new Error("boom"))
    await assert.rejects(e.promise, /boom/)
  })
})

describe("AsyncChannel", () => {
  test("buffers and iterates in order", async () => {
    const channel = new AsyncChannel<number>()
    channel.push(1)
    channel.push(2)
    channel.close()

    const out: number[] = []
    for await (const value of channel) out.push(value)
    assert.deepStrictEqual(out, [1, 2])
  })

  test("hands values to waiting iterators directly", async () => {
    const channel = new AsyncChannel<string>()
    const iterator = channel[Symbol.asyncIterator]()

    const pending = iterator.next() // parks
    channel.push("a")

    const result = await pending
    assert.strictEqual(result.done, false)
    assert.strictEqual(result.value, "a")
  })

  test("close ends parked iterators", async () => {
    const channel = new AsyncChannel<string>()
    const iterator = channel[Symbol.asyncIterator]()
    const pending = iterator.next()

    channel.close()
    assert.strictEqual((await pending).done, true)
  })

  test("values buffered before close are still delivered", async () => {
    const channel = new AsyncChannel<number>()
    channel.push(1)
    channel.push(2)
    channel.close()
    channel.push(3) // ignored after close

    const iterator = channel[Symbol.asyncIterator]()
    assert.strictEqual((await iterator.next()).value, 1)
    assert.strictEqual((await iterator.next()).value, 2)
    assert.strictEqual((await iterator.next()).done, true)
  })

  test("a finite capacity drops the NEW value when full", () => {
    const channel = new AsyncChannel<number>(1)
    assert.strictEqual(channel.push(1), true)
    assert.strictEqual(channel.push(2), false) // dropped, like Go's non-blocking send
    assert.strictEqual(channel.size, 1)
  })

  test("drain clears the buffer", () => {
    const channel = new AsyncChannel<number>()
    channel.push(1)
    channel.push(2)
    channel.drain()
    assert.strictEqual(channel.size, 0)
  })

  test("multiple iterators compete for values", async () => {
    const channel = new AsyncChannel<number>()
    channel.push(1)
    channel.push(2)
    channel.close()

    const a = channel[Symbol.asyncIterator]()
    const b = channel[Symbol.asyncIterator]()
    const first = await a.next()
    const second = await b.next()

    assert.deepStrictEqual([first.value, second.value].sort(), [1, 2])
  })
})

describe("cpuCount and asError", () => {
  test("cpuCount is at least 1", () => {
    assert.ok(cpuCount() >= 1)
  })

  test("asError wraps non-errors", () => {
    assert.ok(asError(new Error("x")) instanceof Error)
    assert.strictEqual(asError("plain").message, "plain")
    assert.strictEqual(asError(42).message, "42")
  })
})
