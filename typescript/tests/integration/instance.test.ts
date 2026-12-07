import { afterEach, beforeEach, describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Worker } from "../../src/main.ts"
import type { WorkerCore } from "../../src/worker.ts"
import {
  getInstanceId,
  instanceChanged,
  instanceRecord,
  instanceSnapshot,
  processStart,
  reportInstances,
  setInstanceId,
  setInstanceSource,
  varmqVersion,
  workerRegistry,
  encodeInstanceRecord,
  decodeInstanceRecord,
} from "../../src/inspection/index.ts"
import type { InstanceRecord, InstanceRegistry, InstanceWorker, JobRecord, QueueStats } from "../../src/inspection/index.ts"
import { Deferred, MockPersistentQueue, eventually, projectRoot, sleep } from "../helpers.ts"

const workers: WorkerCore[] = []
const own = <W extends WorkerCore>(w: W): W => {
  workers.push(w)
  return w
}

let savedId = ""
beforeEach(() => {
  workerRegistry.clear()
  savedId = getInstanceId()
})
afterEach(async () => {
  for (const w of workers.splice(0)) {
    try {
      w.stop()
      await w.waitUntilStopped()
    } catch {
      // not running
    }
  }
  workerRegistry.clear()
  setInstanceId(savedId)
})

/** A durable queue that inspects itself, as redisq's does. */
class InspectedQueue extends MockPersistentQueue {
  constructor(readonly id: string) {
    super()
  }
  queueId(): string {
    return this.id
  }
  async queueStats(): Promise<QueueStats> {
    return { counts: { pending: 0, processing: 0, completed: 0, failed: 0 }, totals: { submitted: 0, completed: 0, failed: 0 }, paused: false }
  }
  async jobs(): Promise<JobRecord[]> {
    return []
  }
}

describe("the instance record", () => {
  test("lists named workers with their status, concurrency and bound Queue IDs; in-memory queues and queues with no id are left out", async () => {
    setInstanceId("pod-a")
    const w = own(new Worker<string>(() => {}, { name: "emails", concurrency: 3 }))
    w.withQueue(new InspectedQueue("redisq:prio:{emails}"))
    w.withQueue(new MockPersistentQueue()) // no Queue ID
    w.bindQueue() // in-memory: not readable by other processes
    w.bindPriorityQueue()
    await w.wait() // the empty pops of the durable bindings are over

    const r = instanceSnapshot()!
    assert.equal(r.id, "pod-a")
    assert.equal(r.startedAt, processStart)
    assert.equal(r.intervalMs, 0, "the reporter's to fill")
    assert.equal(r.workers.length, 1)
    const iw = r.workers[0]!
    assert.equal(iw.name, "emails")
    assert.equal(iw.status, w.status)
    assert.equal(iw.concurrency, 3)
    assert.deepEqual(iw.queueIds, ["redisq:prio:{emails}"])
    assert.equal(iw.numProcessing, 0)
    assert.equal(iw.numIdleWorkers, 3)
  })

  test("host, pid and version are the process's; every field is deterministic for a given registry", () => {
    setInstanceId("pod-b")
    own(new Worker<string>(() => {}, { name: "w1" }))
    const a = instanceRecord()
    const b = instanceRecord()
    assert.deepEqual(a, b)
    assert.equal(a.pid, process.pid)
    assert.equal(typeof a.host, "string")
    assert.equal(a.version, varmqVersion())
    assert.equal(a.beatAt, undefined, "the reader's to fill")
    assert.equal(a.lost, undefined)
    assert.equal(a.owners, undefined, "storage fills it in")
    assert.deepEqual(Object.keys(a).sort(), ["host", "id", "intervalMs", "pid", "startedAt", "version", "workers"])
  })

  test("the version is the package's", () => {
    const pkg = JSON.parse(readFileSync(path.join(projectRoot(), "package.json"), "utf8")) as { version: string }
    assert.equal(varmqVersion(), pkg.version)
  })

  test("workers are sorted by name; a registry entry that only has the Worker surface reports no Queue IDs", async () => {
    const real = own(new Worker<string>(() => {}, { name: "real" }))
    workerRegistry.delete("real")
    const plain = {
      name: "plain",
      get status() {
        return real.status
      },
      numConcurrency: 2,
      numProcessing: 1,
      numIdleWorkers: 1,
      metrics: real.metrics,
    }
    workerRegistry.set("plain", plain)
    own(new Worker<string>(() => {}, { name: "a-first" }))

    const r = instanceRecord()
    assert.deepEqual(r.workers.map((w) => w.name), ["a-first", "plain"])
    assert.deepEqual(r.workers[1]!.queueIds, [])
    assert.equal(r.workers[1]!.numProcessing, 1)
  })

  test("the metrics are completed, successful and failed; the record has no submitted", async () => {
    const w = own(
      new Worker<number>(
        (j) => {
          if (j.data === 2) throw new Error("x")
        },
        { name: "counts" },
      ),
    )
    const q = w.bindQueue()
    q.add(1)
    await w.wait()
    let iw: InstanceWorker = instanceRecord().workers[0]!
    assert.deepEqual([iw.completed, iw.successful, iw.failed], [1, 1, 0])
    q.add(2)
    await w.wait()
    iw = instanceRecord().workers[0]!
    assert.deepEqual([iw.completed, iw.successful, iw.failed], [2, 1, 1])
    assert.equal("submitted" in iw, false)
  })

  test("a QueueInspector with an empty Queue ID is not listed in queueIds", () => {
    const w = own(new Worker<string>(() => {}, { name: "empty-qid" }))
    w.withQueue(new InspectedQueue(""))
    assert.deepEqual(w.boundQueueIds(), [])
    assert.deepEqual(instanceRecord().workers[0]!.queueIds, [])
  })

  test("a stopped worker still reports (until its retention ends), with no idle slots", async () => {
    const w = own(new Worker<string>(() => {}, { name: "gone", concurrency: 2, stoppedRetentionMs: 30 }))
    w.stop()
    const iw = instanceRecord().workers[0]!
    assert.equal(iw.status, "Stopped")
    assert.equal(iw.numIdleWorkers, 0)
    await eventually(() => instanceRecord().workers.length === 0)
  })

  test("the default source is this process; setInstanceSource swaps it and hands back the old one", () => {
    const old = setInstanceSource(() => ({ id: "fixed" }) as InstanceRecord)
    try {
      assert.equal(instanceSnapshot()!.id, "fixed")
      assert.equal(setInstanceSource(null) !== null, true)
      assert.equal(instanceSnapshot(), undefined)
    } finally {
      setInstanceSource(old)
    }
    assert.notEqual(instanceSnapshot(), undefined)
  })
})

/** Logs each call as "report:<id>" or "remove:<id>"; next() waits for one. */
class FakeRegistry implements InstanceRegistry {
  readonly calls: string[] = []
  readonly records: InstanceRecord[] = []
  failReports = false
  failRemove = false
  #waiters: Array<() => void> = []

  async reportInstance(r: InstanceRecord): Promise<void> {
    this.records.push(r)
    this.#log(`report:${r.id}`)
    if (this.failReports) throw new Error("report failed")
  }
  async removeInstance(id: string): Promise<void> {
    this.#log(`remove:${id}`)
    if (this.failRemove) throw new Error("remove failed")
  }
  async instances(): Promise<InstanceRecord[]> {
    return []
  }
  #log(call: string): void {
    this.calls.push(call)
    for (const w of this.#waiters.splice(0)) w()
  }
  /** The next unread call, failing after 3s. */
  async next(): Promise<string> {
    const deadline = Date.now() + 3000
    while (this.calls.length === 0) {
      if (Date.now() > deadline) throw new Error("no call within 3s")
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve)
        setTimeout(resolve, 20)
      })
    }
    return this.calls.shift()!
  }
  async expect(...want: string[]): Promise<void> {
    for (const w of want) assert.equal(await this.next(), w)
  }
}

/** A manual interval: fire() is one tick; the reporter's cancel is recorded. */
function manualTicker() {
  let fn: (() => void) | null = null
  return {
    intervalMs: 0,
    cancelled: false,
    schedule(f: () => void, ms: number): () => void {
      fn = f
      this.intervalMs = ms
      return () => {
        this.cancelled = true
        fn = null
      }
    },
    fire(): void {
      fn?.()
    },
  }
}

/** Starts reportInstances; stop aborts and resolves with its outcome. */
function run(reg: InstanceRegistry, intervalMs = 1000, schedule?: (f: () => void, ms: number) => () => void) {
  const c = new AbortController()
  const done = reportInstances(reg, intervalMs, { signal: c.signal, ...(schedule ? { schedule } : {}) })
  done.catch(() => {})
  return {
    stop: () => {
      c.abort()
      return done
    },
    done,
  }
}

function withSource(fn: (() => InstanceRecord) | null): () => void {
  const old = setInstanceSource(fn)
  return () => void setInstanceSource(old)
}

describe("reportInstances (Go contract.ReportInstances)", () => {
  test("a lifecycle change reports at once in every running reporter, long before the tick; a report carries the reporter's interval", async () => {
    const restore = withSource(() => ({ id: "pod-a" }) as InstanceRecord)
    try {
      const a = new FakeRegistry()
      const b = new FakeRegistry()
      const ta = manualTicker()
      const tb = manualTicker()
      const ra = run(a, 60_000, (f, ms) => ta.schedule(f, ms))
      const rb = run(b, 60_000, (f, ms) => tb.schedule(f, ms))
      await a.expect("report:pod-a")
      await b.expect("report:pod-a")
      assert.equal(b.records[0]!.intervalMs, 60_000)
      assert.equal(ta.intervalMs, 60_000)

      instanceChanged()
      await a.expect("report:pod-a") // not at the 60s tick
      await b.expect("report:pod-a")

      await ra.stop()
      await rb.stop()
      await a.expect("remove:pod-a")
      await b.expect("remove:pod-a")
      assert.equal(ta.cancelled, true, "the heartbeat is stopped")
      assert.equal(tb.cancelled, true)
    } finally {
      restore()
    }
  })

  test("reports go out at start and on each tick under the id read at start, even after the id changes; stopping removes that record", async () => {
    let id = "pod-a"
    const restore = withSource(() => ({ id }) as InstanceRecord)
    try {
      const reg = new FakeRegistry()
      const t = manualTicker()
      const r = run(reg, 1000, (f, ms) => t.schedule(f, ms))
      await reg.expect("report:pod-a")
      id = "pod-b"
      t.fire()
      await reg.expect("report:pod-a") // after a tick, still the first id
      await r.stop()
      await reg.expect("remove:pod-a")
      assert.deepEqual(reg.calls, [])
    } finally {
      restore()
    }
  })

  test("without a source there is nothing to report or remove", async () => {
    const restore = withSource(null)
    try {
      const reg = new FakeRegistry()
      await reportInstances(reg, 1000)
      assert.deepEqual(reg.calls, [])
    } finally {
      restore()
    }
  })

  test("a bad interval or an empty id is an error, and nothing is reported", async () => {
    const reg = new FakeRegistry()
    for (const ms of [999, 60_001, Number.NaN]) {
      await assert.rejects(reportInstances(reg, ms), /interval/, `interval ${ms}`)
    }
    const restore = withSource(() => ({ id: "" }) as InstanceRecord)
    try {
      await assert.rejects(reportInstances(reg, 1000), /Instance ID/)
    } finally {
      restore()
    }
    assert.deepEqual(reg.calls, [])
  })

  test("a failing report is ignored (no unhandled rejection) and the next one still goes out; a failing final remove is the result", async () => {
    const restore = withSource(() => ({ id: "pod-f" }) as InstanceRecord)
    try {
      const reg = new FakeRegistry()
      reg.failReports = true
      reg.failRemove = true
      const t = manualTicker()
      const r = run(reg, 1000, (f, ms) => t.schedule(f, ms))
      await reg.expect("report:pod-f")
      t.fire()
      await reg.expect("report:pod-f")
      await assert.rejects(r.stop(), /remove failed/)
      await reg.expect("remove:pod-f")
    } finally {
      restore()
    }
  })

  test("changes that land while a report is written go out together in the next one; reports never overlap", async () => {
    const restore = withSource(() => ({ id: "pod-c" }) as InstanceRecord)
    try {
      const gate = new Deferred<void>()
      let inFlight = 0
      let maxInFlight = 0
      let reports = 0
      const reg: InstanceRegistry = {
        async reportInstance() {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          reports++
          if (reports === 1) await gate.promise
          inFlight--
        },
        async removeInstance() {},
        async instances() {
          return []
        },
      }
      const r = run(reg, 60_000, () => () => {})
      await eventually(() => reports === 1)
      instanceChanged()
      instanceChanged()
      instanceChanged()
      await sleep(10)
      assert.equal(reports, 1, "the first report is still being written")
      gate.resolve()
      await eventually(() => reports === 2)
      await sleep(20)
      assert.equal(reports, 2, "three changes, one report")
      assert.equal(maxInFlight, 1)
      await r.stop()
    } finally {
      restore()
    }
  })

  test("an already-aborted signal reports once and removes", async () => {
    const restore = withSource(() => ({ id: "pod-z" }) as InstanceRecord)
    try {
      const reg = new FakeRegistry()
      const c = new AbortController()
      c.abort()
      await reportInstances(reg, 1000, { signal: c.signal, schedule: () => () => {} })
      await reg.expect("report:pod-z", "remove:pod-z")
    } finally {
      restore()
    }
  })

  test("the default heartbeat is an unref'd interval that the stop clears", async () => {
    const restore = withSource(() => ({ id: "pod-t" }) as InstanceRecord)
    const realSet = globalThis.setInterval
    const realClear = globalThis.clearInterval
    const made: Array<ReturnType<typeof setInterval>> = []
    const cleared: unknown[] = []
    globalThis.setInterval = ((...a: Parameters<typeof setInterval>) => {
      const t = realSet(...a)
      if (a[1] === 60_000) made.push(t)
      return t
    }) as typeof setInterval
    globalThis.clearInterval = ((t: Parameters<typeof clearInterval>[0]) => {
      cleared.push(t)
      return realClear(t)
    }) as typeof clearInterval
    try {
      const reg = new FakeRegistry()
      const r = run(reg, 60_000)
      await reg.expect("report:pod-t")
      assert.equal(made.length, 1)
      assert.equal((made[0] as unknown as { hasRef(): boolean }).hasRef(), false, "does not keep the process alive")
      await r.stop()
      assert.ok(cleared.includes(made[0]), "cleared on stop")
    } finally {
      globalThis.setInterval = realSet
      globalThis.clearInterval = realClear
      restore()
    }
  })
})

describe("worker lifecycle reports (Go TestLifecycleReportsAtOnce)", () => {
  test("pause, resume, tune and stop are reported at once with the new status and concurrency; the record carries the processed counts", async () => {
    setInstanceId("pod-life")
    const w = own(new Worker<number>(() => {}, { name: "life", concurrency: 2 }))
    const q = w.bindQueue()
    q.add(1)
    await w.wait()

    const reg = new FakeRegistry()
    const t = manualTicker()
    const r = run(reg, 60_000, (f, ms) => t.schedule(f, ms))
    const next = async (): Promise<InstanceWorker> => {
      await reg.next()
      const rec = reg.records.shift()!
      assert.equal(rec.workers.length, 1)
      return rec.workers[0]!
    }

    const first = await next()
    assert.deepEqual([first.completed, first.successful, first.failed], [1, 1, 0])

    w.pause()
    assert.equal((await next()).status, "Paused")
    w.resume()
    assert.equal((await next()).status, "Idle")
    w.tunePool(5)
    assert.equal((await next()).concurrency, 5)

    w.stop()
    let s = (await next()).status // Stopping, then Stopped
    while (s !== "Stopped") {
      assert.equal(s, "Stopping")
      s = (await next()).status
    }
    await r.stop()
  })

  test("a busy worker's pause and stop report the in-between and the settled status", async () => {
    const release = new Deferred<void>()
    const w = own(new Worker<number>(() => release.promise, { name: "busy", concurrency: 1 }))
    w.bindQueue().add(1)
    await eventually(() => w.numProcessing === 1)

    const reg = new FakeRegistry()
    const t = manualTicker()
    const r = run(reg, 60_000, (f, ms) => t.schedule(f, ms))
    const statusOf = async (): Promise<string> => {
      await reg.next()
      return reg.records.shift()!.workers[0]!.status
    }
    assert.equal(await statusOf(), "Running")
    w.pause()
    assert.equal(await statusOf(), "Pausing")
    release.resolve()
    assert.equal(await statusOf(), "Paused")
    await r.stop()
  })

  test("an unnamed worker is not in records, and its lifecycle wakes no reporter", async () => {
    const reg = new FakeRegistry()
    const t = manualTicker()
    const r = run(reg, 60_000, (f, ms) => t.schedule(f, ms))
    await reg.expect(`report:${getInstanceId()}`)
    const w = own(new Worker<number>(() => {}))
    w.pause()
    w.resume()
    w.tunePool(3)
    w.stop()
    await sleep(30)
    assert.deepEqual(reg.calls, [], "no report")
    assert.deepEqual(instanceRecord().workers, [])
    await r.stop()
  })

  test("a worker leaving the registry (stopped retention) reports at once", async () => {
    const w = own(new Worker<number>(() => {}, { name: "leaver", stoppedRetentionMs: 80 }))
    w.stop()
    const reg = new FakeRegistry()
    const t = manualTicker()
    const r = run(reg, 60_000, (f, ms) => t.schedule(f, ms))
    await reg.next()
    assert.equal(reg.records.shift()!.workers.length, 1, "still retained")
    await reg.next()
    assert.equal(reg.records.shift()!.workers.length, 0, "left, reported at once")
    await r.stop()
  })
})

describe("instance record storage JSON (Go contract.InstanceRecord, spec 8.2)", () => {
  const worker: InstanceWorker = {
    name: "w",
    status: "Running",
    concurrency: 4,
    numProcessing: 1,
    numIdleWorkers: 3,
    completed: 5,
    successful: 4,
    failed: 1,
    queueIds: ["redisq:fifo:q"],
  }
  const base: InstanceRecord = { id: "pod-1", host: "h", pid: 7, version: "0.1.0", startedAt: 1000, intervalMs: 5000, workers: [worker] }

  test("encodes snake_case in Go struct order; no beat_at or lost; owners only when non-empty", () => {
    const want =
      '{"id":"pod-1","host":"h","pid":7,"version":"0.1.0","started_at":1000,"interval_ms":5000,' +
      '"workers":[{"name":"w","status":"Running","concurrency":4,"num_processing":1,"num_idle_workers":3,' +
      '"completed":5,"successful":4,"failed":1,"queue_ids":["redisq:fifo:q"]}]}'
    assert.equal(encodeInstanceRecord({ ...base, beatAt: 9, lost: true, owners: [] }), want)
    assert.equal(encodeInstanceRecord({ ...base, owners: ["o1"] }), want.slice(0, -1) + ',"owners":["o1"]}')
    assert.equal(
      encodeInstanceRecord({ ...base, workers: [] }),
      '{"id":"pod-1","host":"h","pid":7,"version":"0.1.0","started_at":1000,"interval_ms":5000,"workers":[]}',
    )
  })

  test("decodes what it encodes", () => {
    const r = { ...base, owners: ["o1", "o2"] }
    assert.deepEqual(decodeInstanceRecord(encodeInstanceRecord(r)), r)
    assert.deepEqual(decodeInstanceRecord(encodeInstanceRecord(base)), base)
  })

  test("decodes an older or foreign writer: absent counters are 0, null arrays [], unknown fields and beat_at ignored", () => {
    const r = decodeInstanceRecord(
      '{"id":"go-1","host":"h","pid":1,"version":"v1.11.0","started_at":5,"beat_at":99,"lost":true,"interval_ms":1000,"extra":1,' +
        '"workers":[{"name":"a","status":"Idle","concurrency":1,"num_processing":0,"num_idle_workers":1,"queue_ids":null}],"owners":null}',
    )
    assert.deepEqual(r, {
      id: "go-1",
      host: "h",
      pid: 1,
      version: "v1.11.0",
      startedAt: 5,
      intervalMs: 1000,
      workers: [{ name: "a", status: "Idle", concurrency: 1, numProcessing: 0, numIdleWorkers: 1, completed: 0, successful: 0, failed: 0, queueIds: [] }],
    })
    assert.deepEqual(decodeInstanceRecord('{"id":"x","workers":null}').workers, [])
    assert.throws(() => decodeInstanceRecord("[]"), /not a JSON object/)
    assert.throws(() => decodeInstanceRecord("{bad"))
  })

  test("decode throws on a non-integer integer field, as Go's decode fails and Instances() skips", () => {
    assert.equal(decodeInstanceRecord('{"id":"x","pid":null,"started_at":null}').pid, 0)
    for (const bad of ['{"pid":1.5}', '{"started_at":"5"}', '{"interval_ms":true}', '{"workers":[{"failed":0.5}]}', '{"workers":[{"concurrency":"4"}]}']) {
      assert.throws(() => decodeInstanceRecord(bad), /is not an integer/, bad)
    }
  })
})
