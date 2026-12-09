import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ResultWorker, Worker } from "../../src/main.ts"
import { MemoryQueue } from "../../src/storage/index.ts"
import { JobCell } from "../../src/job/job.ts"
import { Deferred, tick } from "../helpers.ts"

describe("addAll group ids", () => {
  test("prefixes every member id and calls the generator only for unnamed items", () => {
    let generated = 0
    const worker = new Worker<number>(() => {}, {
      autoRun: false,
      jobIdGenerator: () => `n${++generated}`,
    })
    const storage = new MemoryQueue<JobCell>()
    const queue = worker.withQueue(storage)

    queue.addAll([{ data: 1, id: "a" }, { data: 2 }, { data: 3, id: "b" }, { data: 4 }])

    assert.deepStrictEqual(
      storage.values().map((cell) => cell.id),
      ["g:a", "g:n1", "g:b", "g:n2"],
    )
    assert.strictEqual(generated, 2)
  })

  test("a member without an id keeps the empty id when the generator returns none", () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const storage = new MemoryQueue<JobCell>()
    const queue = worker.withQueue(storage)

    queue.addAll([{ data: 1 }])

    assert.deepStrictEqual(
      storage.values().map((cell) => cell.id),
      [""],
    )
  })
})

describe("addAll group counting", () => {
  test("counts each member down once and wait resolves after a purge", async () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.bindQueue()
    const group = queue.addAll([{ data: 1 }, { data: 2 }, { data: 3 }])

    assert.strictEqual(group.numPending, 3)
    queue.purge()
    assert.strictEqual(group.numPending, 0)
    await group.wait()
  })

  test("a member refused for a duplicate id still counts down", async () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.bindQueue()
    const group = queue.addAll([
      { data: 1, id: "dup" },
      { data: 2, id: "dup" },
    ])

    assert.strictEqual(group.numPending, 1)
    queue.purge()
    assert.strictEqual(group.numPending, 0)
    await group.wait()
  })
})

describe("group drain while running", () => {
  test("keeps later member results until completion, then ends the iteration", async () => {
    const gate = new Deferred<void>()
    const started: number[] = []
    const worker = new ResultWorker<number, number>(
      async (job) => {
        started.push(job.data)
        await gate.promise
        return job.data * 10
      },
      { concurrency: 2 },
    )
    const queue = worker.bindQueue()
    const group = queue.addAll([{ data: 1 }, { data: 2 }, { data: 3 }])

    await tick()
    assert.deepStrictEqual(started, [1, 2])

    group.drain() // members 1 and 2 are mid-flight
    const next = group.results()[Symbol.asyncIterator]().next()
    let settled = false
    void next.then(() => {
      settled = true
    })
    await tick()
    assert.strictEqual(settled, false) // not closed: later members still send

    gate.resolve()
    await group.wait()
    assert.deepStrictEqual(started, [1, 2, 3])
    assert.strictEqual((await next).done, true) // group completion ends the iteration

    await worker.waitAndStop()
  })
})

