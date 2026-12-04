import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { JobCell, parseStoredJob, serializeJob } from "../../src/job/job.ts"
import {
  ErrGroupJob,
  GroupMembership,
  QueuedErrJob,
  QueuedJob,
  QueuedResultJob,
  ResultGroupJob,
} from "../../src/job/handles.ts"
import { JobProcessingError } from "../../src/errors.ts"
import { MockPersistentQueue } from "../helpers.ts"

describe("JobCell state machine", () => {
  test("created -> queued -> processing -> finished -> closed", () => {
    const cell = new JobCell<number>(1, "j1")
    assert.strictEqual(cell.status, "Created")

    cell.markQueued()
    assert.strictEqual(cell.status, "Queued")
    cell.markQueued() // only moves a Created job
    assert.strictEqual(cell.status, "Queued")

    assert.strictEqual(cell.startProcessing(), true)
    assert.strictEqual(cell.status, "Processing")

    cell.finish()
    assert.strictEqual(cell.status, "Finished")

    assert.strictEqual(cell.closeInternal(), true)
    assert.strictEqual(cell.status, "Closed")
  })

  test("a queued job closed by hand is skipped by startProcessing", () => {
    const cell = new JobCell<number>(1, "j1")
    cell.markQueued()
    assert.strictEqual(cell.close(), true)

    assert.strictEqual(cell.isClosed, true)
    assert.strictEqual(cell.startProcessing(), false)
  })

  test("close is idempotent and refuses processing jobs", () => {
    const cell = new JobCell<number>(1, "j1")
    cell.markQueued()
    cell.startProcessing()

    assert.throws(() => cell.close(), JobProcessingError)
    cell.finish()
    assert.strictEqual(cell.close(), true)
    assert.strictEqual(cell.close(), false)
  })

  test("wait resolves when the job closes, whatever closed it", async () => {
    const cell = new JobCell<number>(1, "j1")
    const done = cell.released
    cell.markQueued()
    cell.close()

    await done
  })

  test("closeInternal acknowledges before closing and keeps the job open when the ack fails", async () => {
    const failing = new MockPersistentQueue()
    failing.failAcks = true

    const cell = new JobCell<number>(1, "j1")
    cell.setAck(failing, "ack-1")
    failing.pending.set("ack-1", "payload") // the retry must find a pending ack
    cell.markQueued()
    cell.startProcessing()
    cell.finish()

    await assert.rejects(
      async () => {
        await cell.closeInternal()
      },
      /failed to acknowledge/,
    )
    assert.strictEqual(cell.isClosed, false)

    failing.failAcks = false
    assert.strictEqual(await cell.closeInternal(), true)
    assert.strictEqual(cell.isClosed, true)
    assert.strictEqual(await failing.acknowledge("ack-1"), false)
  })

  test("result and error slots record what the handler sent", () => {
    const cell = new JobCell<string, number>("x", "j1")
    cell.sendResult(31)
    assert.strictEqual(cell.result, 31)

    const failure = new JobCell<string, number>("x", "j2")
    const boom = new Error("boom")
    failure.sendError(boom)
    assert.strictEqual(failure.error, boom)
  })
})

describe("GroupMembership", () => {
  test("counts members down and fires on the last close", () => {
    const membership = new GroupMembership({ kind: "void", size: 3 })
    assert.strictEqual(membership.countdown.count, 3)

    membership.onClosed()
    membership.onClosed()
    assert.strictEqual(membership.countdown.count, 1) // one decrement per member
    membership.onClosed()
    assert.strictEqual(membership.countdown.count, 0)
    membership.onClosed() // a late close never counts below zero
    assert.strictEqual(membership.countdown.count, 0)
  })

  test("resolves wait when every member closed", async () => {
    const membership = new GroupMembership({ kind: "void", size: 2 })
    const done = membership.countdown.wait()
    membership.onClosed()
    membership.onClosed()
    await done
  })

  test("result groups collect results and close on the last member", async () => {
    const membership = new GroupMembership({ kind: "result", size: 2 })
    membership.onResult("a", 1)
    membership.onError("b", new Error("bad"))

    const results: Array<{ jobId: string; error: unknown }> = []
    const collecting = (async () => {
      for await (const result of membership.responses!) results.push(result)
    })()

    membership.onClosed()
    membership.onClosed()
    await collecting

    assert.strictEqual(results.length, 2)
    const first = results[0] as { jobId: string; data: unknown; error: unknown }
    assert.deepStrictEqual(
      { jobId: first.jobId, data: first.data, error: first.error },
      { jobId: "a", data: 1, error: null },
    )
    assert.strictEqual(results[1]!.jobId, "b")
    assert.strictEqual((results[1]!.error as Error).message, "bad")
  })

  test("error groups collect bare errors", async () => {
    const membership = new GroupMembership({ kind: "err", size: 1 })
    membership.onError("a", new Error("only"))

    const errors: Error[] = []
    const collecting = (async () => {
      for await (const error of membership.errors!) errors.push(error)
    })()

    membership.onClosed()
    await collecting
    assert.strictEqual(errors.length, 1)
  })

  test("drain discards current values but permits later member results until completion", async () => {
    const membership = new GroupMembership({ kind: "result", size: 2 })
    const group = new ResultGroupJob<number>(membership)

    membership.onResult("early", 1)
    group.drain()

    assert.strictEqual(membership.responses!.size, 0)
    assert.strictEqual(membership.responses!.closed, false)
    assert.strictEqual(membership.responses!.push({ jobId: "late", data: 2, error: null }), true)

    membership.onClosed()
    assert.strictEqual(membership.responses!.closed, false)
    membership.onClosed()
    assert.strictEqual(membership.responses!.closed, true)

    const seen: unknown[] = []
    for await (const result of group.results()) seen.push(result)
    assert.deepStrictEqual(seen, []) // drained values are discarded
  })

  test("error-group drain keeps the channel open until the last member closes", async () => {
    const membership = new GroupMembership({ kind: "err", size: 1 })
    const group = new ErrGroupJob(membership)

    membership.onError("early", new Error("early"))
    group.drain()

    assert.strictEqual(membership.errors!.size, 0)
    assert.strictEqual(membership.errors!.closed, false)
    assert.strictEqual(membership.errors!.push(new Error("late")), true)

    membership.onClosed()
    assert.strictEqual(membership.errors!.closed, true)

    const seen: Error[] = []
    for await (const error of group.errs()) seen.push(error)
    assert.deepStrictEqual(seen, [])
  })

  test("an empty group starts closed", async () => {
    const membership = new GroupMembership({ kind: "result", size: 0 })
    await membership.countdown.wait()

    const iterator = membership.responses![Symbol.asyncIterator]()
    assert.strictEqual((await iterator.next()).done, true)
  })
})

describe("job handles", () => {
  test("QueuedJob exposes id, data, status and close", () => {
    const cell = new JobCell<string>("payload", "j1")
    const job = new QueuedJob(cell)

    assert.strictEqual(job.id, "j1")
    assert.strictEqual(job.data, "payload")
    assert.strictEqual(job.status, "Created")
    assert.strictEqual(job.isClosed, false)
    assert.strictEqual(typeof job.isClosed, "boolean") // reads the getter, never invokes it

    cell.markQueued()
    assert.strictEqual(job.status, "Queued")
    assert.strictEqual(job.close(), true)
    assert.strictEqual(job.close(), false)
    assert.strictEqual(job.isClosed, true)
    assert.strictEqual(typeof job.isClosed, "boolean")
  })

  test("QueuedErrJob resolves the recorded error", async () => {
    const cell = new JobCell<string>("x", "j1")
    const job = new QueuedErrJob(cell)
    cell.sendError(new Error("nope"))
    cell.markQueued()
    cell.close()

    assert.strictEqual((await job.err())!.message, "nope")
  })

  test("QueuedErrJob resolves null on success", async () => {
    const cell = new JobCell<string>("x", "j1")
    const job = new QueuedErrJob(cell)
    cell.close()
    assert.strictEqual(await job.err(), null)
  })

  test("QueuedResultJob resolves the result and rejects the error", async () => {
    const ok = new QueuedResultJob<string, number>(new JobCell<string, number>("x", "j1"))
    ok["cell" as never] // keep TS honest about the protected field
    const okCell = (ok as unknown as { cell: JobCell<string, number> }).cell
    okCell.sendResult(5)
    okCell.close()

    assert.strictEqual(await ok.result(), 5)
    assert.strictEqual(await ok, 5)

    const bad = new QueuedResultJob<string, number>(new JobCell<string, number>("x", "j2"))
    const badCell = (bad as unknown as { cell: JobCell<string, number> }).cell
    badCell.sendError(new Error("bad"))
    badCell.close()

    await assert.rejects(bad.result(), /bad/)
  })
})

describe("serialization", () => {
  test("serializeJob and parseStoredJob round-trip", () => {
    const payload = serializeJob("j1", { hello: "world" })
    const cell = parseStoredJob(payload)

    assert.strictEqual(cell.id, "j1")
    assert.strictEqual(cell.status, "Created")
    assert.deepStrictEqual(cell.data, { hello: "world" })
  })

  test("parseStoredJob restores stored statuses", () => {
    const cell = parseStoredJob(JSON.stringify({ id: "j1", status: "Closed", data: 1 }))
    assert.strictEqual(cell.isClosed, true)
  })

  test("parseStoredJob rejects garbage", () => {
    assert.throws(() => parseStoredJob("not json"))
    assert.throws(() => parseStoredJob(JSON.stringify({ id: "j" })))
    assert.throws(() => parseStoredJob(JSON.stringify({ id: "j", status: "Bogus", data: 1 })))
  })
})
