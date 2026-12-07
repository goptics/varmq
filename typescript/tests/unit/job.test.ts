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
    assert.strictEqual(failing.pending.has("ack-1"), false)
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

  test("serializeJob writes undefined data as null, so the envelope always has data", () => {
    const payload = serializeJob("j1", undefined)
    assert.match(payload, /^\{"id":"j1","status":"Created","data":null,"enqueued_at":\d+\}$/)
    assert.strictEqual(parseStoredJob(payload).data, null)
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

  // Spec 3 and redisq's Lua wftag: workflow fields a submit could write, read alike by Go and cjson.
  test("parseStoredJob accepts only workflow tags Go and redisq read alike", () => {
    const env = (fields: string) => `{"status":"Queued","data":1,${fields}}`
    const wf128 = "w".repeat(128)
    const task64 = "t".repeat(64)
    const ok: Record<string, string> = {
      task: `"id":"wf:w:a","wf":"w","task":"a"`,
      undo: `"id":"wf:w:a:undo","wf":"w","task":"a","undo":true`,
      "undo false": `"id":"wf:w:a","wf":"w","task":"a","undo":false`,
      "null undo": `"id":"wf:w:k","wf":"w","task":"k","undo":null`,
      "max lengths": `"id":"wf:${wf128}:${task64}","wf":"${wf128}","task":"${task64}"`,
      "charset": `"id":"wf:A-z_0.9:T-1","wf":"A-z_0.9","task":"T-1"`,
      plain: `"id":"j"`,
      "plain null fields": `"id":"j","wf":null,"task":null,"undo":null`,
      "dotted I: Go does not fold": `"id":"wf:w:a","wf":"w","task":"a","İd":"x","ıd":"y"`,
      "plain, ID key": `"id":"j","ID":"x"`,
      "plain, Undo false": `"id":"j","Undo":false`,
      "plain, Wf empty": `"id":"j","Wf":""`,
      "plain, Task null": `"id":"j","Task":null`,
    }
    for (const [name, fields] of Object.entries(ok)) {
      assert.doesNotThrow(() => parseStoredJob(env(fields)), name)
    }
    const undo = parseStoredJob(env(ok.undo!)).taskTag()
    assert.deepStrictEqual([undo?.wf, undo?.task, undo?.undo], ["w", "a", true])
    assert.strictEqual(parseStoredJob(env(ok["null undo"]!)).taskTag()?.undo, undefined)

    const bad: Record<string, string> = {
      "Undo key": `"id":"wf:w:a:undo","wf":"w","task":"a","Undo":true`,
      "UNDO key": `"id":"wf:w:a","wf":"w","task":"a","UNDO":false`,
      "WF key": `"id":"wf:w:h","wf":"w","task":"h","WF":""`,
      "ID key": `"id":"wf:w:j","wf":"w","task":"j","ID":"x"`,
      "Kelvin k": `"id":"wf:w:i","wf":"w","task":"i","tas\\u212a":""`,
      "long s": `"id":"wf:w:i","wf":"w","task":"i","ta\\u017fk":""`,
      "Undo key on a task id": `"id":"wf:w:a","wf":"w","task":"a","Undo":true`,
      "Kelvin k on an undo id": `"id":"wf:w:a:undo","wf":"w","task":"a","undo":true,"tas\\u212a":"a"`,
      "undo string": `"id":"wf:w:c","wf":"w","task":"c","undo":"yes"`,
      "undo string on an undo id": `"id":"wf:w:c:undo","wf":"w","task":"c","undo":"yes"`,
      "undo number": `"id":"wf:w:c:undo","wf":"w","task":"c","undo":1`,
      "undo zero": `"id":"wf:w:c","wf":"w","task":"c","undo":0`,
      "undo empty string": `"id":"wf:w:c","wf":"w","task":"c","undo":""`,
      "wf array": `"id":"wf:a:b","wf":["a"],"task":"b"`,
      "task number": `"id":"wf:a:1","wf":"a","task":1`,
      "no task": `"id":"wf:w:b","wf":"w"`,
      "null wf": `"id":"wf:w:g","wf":null,"task":"g"`,
      "undo without wf": `"id":"j","undo":true`,
      "Undo key without wf": `"id":"j","Undo":true`,
      "wf charset": `"id":"wf:bad id!:a","wf":"bad id!","task":"a"`,
      "task charset": `"id":"wf:w:a/b","wf":"w","task":"a/b"`,
      "wf too long": `"id":"wf:${wf128}w:a","wf":"${wf128}w","task":"a"`,
      "task too long": `"id":"wf:w:${task64}t","wf":"w","task":"${task64}t"`,
      "reserved wf": `"id":"wf:index:f","wf":"index","task":"f"`,
      "id names another workflow": `"id":"wf:x:d","wf":"w","task":"d"`,
      "undo id without undo": `"id":"wf:w:e:undo","wf":"w","task":"e"`,
      "undo without undo id": `"id":"wf:w:e","wf":"w","task":"e","undo":true`,
    }
    for (const [name, fields] of Object.entries(bad)) {
      assert.throws(() => parseStoredJob(env(fields)), /bad workflow tag/, name)
    }
    assert.strictEqual(parseStoredJob(env(ok["plain, ID key"]!)).id, "x", "folded id, last key wins, as Go reads it")
  })

  // Go's encoding/json: folded keys set the field, last wins, null is a no-op, a wrong type fails.
  test("parseStoredJob reads id, status, data and enqueued_at as Go decodes them", () => {
    const parse = (o: string) => parseStoredJob(`{${o}}`)
    assert.strictEqual(parse(`"id":"j","status":"Queued","Status":"Closed"`).isClosed, true)
    assert.strictEqual(parse(`"id":"j","status":"Closed","Status":null`).isClosed, true)
    assert.strictEqual(parse(`"id":"j","status":"Queued","\u017ftatus":"Closed"`).isClosed, true)
    assert.strictEqual(parse(`"id":"j","Status":"Queued"`).status, "Queued")
    assert.strictEqual(parse(`"id":"j","status":"Queued","data":1,"Data":2`).data, 2)
    assert.strictEqual(parse(`"id":"j","status":"Queued","data":1,"Data":null`).data, null)
    assert.doesNotThrow(() => parse(`"id":"j","status":"Queued","enqueued_at":null`))
    assert.doesNotThrow(() => parse(`"id":"j","status":"Queued","enqueued_at":1700000000000`))

    for (const o of [
      `"id":5,"status":"Queued"`,
      `"id":"j","ID":5,"status":"Queued"`,
      `"id":"j","status":"Queued","STATUS":5`,
      `"id":"j","status":"Queued","enqueued_at":1.5`,
      `"id":"j","status":"Queued","enqueued_at":"1"`,
      `"id":"j","status":"Queued","Enqueued_At":"x"`,
    ]) {
      assert.throws(() => parse(o), /stored job: bad/, o)
    }
    assert.throws(() => parse(`"id":"j","status":null`), /not a job view/)

    // BUG 1: tag fields take their final value, so a later empty/false key makes these plain.
    for (const o of [
      `"id":"j","status":"Queued","data":1,"wf":"w","Wf":""`,
      `"id":"j","status":"Queued","data":1,"Wf":"w","wf":""`,
      `"id":"j","status":"Queued","data":1,"undo":true,"Undo":false`,
      `"id":"j","status":"Queued","data":1,"task":"a","Task":""`,
    ]) {
      const job = parse(o)
      assert.strictEqual(job.id, "j", o)
      assert.strictEqual(job.taskTag(), undefined, o)
      assert.strictEqual(job.status, "Queued", o)
    }
    // BUG 2: the plain id folds as Go reads it, last key wins.
    assert.strictEqual(parse(`"id":"j","ID":"x","status":"Queued"`).id, "x")
    assert.strictEqual(parse(`"ID":"x","status":"Queued"`).id, "x")
    // Tagged items keep the exact-key rule.
    const tagged = parse(`"id":"wf:w:a","status":"Queued","data":1,"wf":"w","task":"a"`).taskTag()
    assert.deepStrictEqual([tagged?.wf, tagged?.task], ["w", "a"])
    assert.throws(() => parse(`"id":"wf:w:a","status":"Queued","data":1,"Wf":"w","task":"a"`), /bad workflow tag/)
  })
})
