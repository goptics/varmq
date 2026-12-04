import { afterEach, beforeEach, describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { once } from "node:events"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { hostname } from "node:os"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import type { WorkerCore } from "../../src/worker.ts"
import { MemoryQueue } from "../../src/storage/index.ts"
import type { JobCell } from "../../src/job/job.ts"
import { JobAlreadyClosedError, JobEndedError, JobNotFoundError, WorkflowNotFoundError } from "../../src/errors.ts"
import { Topic } from "../../src/topic.ts"
import { MemoryWorkflowStore } from "../../src/workflow/memory-store.ts"
import { registerWorkflowStore, workflowStores, unregisterWorkflowStore } from "../../src/workflow/store.ts"
import type { WorkflowStore } from "../../src/workflow/store.ts"
import { registerPoker, unregisterPoker } from "../../src/workflow/registry.ts"
import { Workflow } from "../../src/workflow/workflow.ts"
import type { WorkflowPlan, WorkflowRecord, WorkflowState, TaskEnd } from "../../src/workflow/types.ts"
import {
  getInstanceId,
  setInstanceId,
  workerRegistry,
} from "../../src/inspection/index.ts"
import type { JobRecord, QueueInspector, QueueStats, RegisteredWorker } from "../../src/inspection/index.ts"
import { clearMemWorkflowStores, queueRegistry } from "../../src/inspection/registry.ts"
import { setServed } from "../../src/inspection/memory.ts"
import { RestHandler, instanceHeader, maxBodyBytes, maxUrlLength, nodeListener } from "../../src/http/index.ts"
import { CancelStore, Deferred, MockPersistentQueue, eventually, sleep } from "../helpers.ts"
import { Clock } from "../workflow-fixtures.ts"

const workers: WorkerCore[] = []
const own = <W extends WorkerCore>(w: W): W => {
  workers.push(w)
  return w
}

let h: RestHandler
let wasServed = false
const savedId = getInstanceId()

beforeEach(() => {
  wasServed = setServed(false)
  workerRegistry.clear()
  queueRegistry.clear()
  resetWorkflowStores()
  h = new RestHandler()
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
  queueRegistry.clear()
  resetWorkflowStores()
  setInstanceId(savedId)
  setServed(wasServed)
})

function resetWorkflowStores(): void {
  for (const s of workflowStores()) unregisterWorkflowStore(s)
  clearMemWorkflowStores()
}

/** One request through the handler; every answer must carry the instance header. */
async function call(method: string, path: string, init: RequestInit = {}, handler: RestHandler = h): Promise<Response> {
  const res = await handler.handle(new Request("http://test" + path, { ...init, method }))
  assert.ok(res.headers.has(instanceHeader), `${method} ${path}: no ${instanceHeader}`)
  return res
}
const get = (path: string): Promise<Response> => call("GET", path)
const patch = (path: string): Promise<Response> => call("PATCH", path)
const enc = encodeURIComponent
/** Lists any object as a queue inspector (tests add pause, job, cancelJob members). */
const reg = (id: string, o: object): void => void queueRegistry.set(id, o as QueueInspector)

async function json<T = any>(res: Response): Promise<T> {
  return JSON.parse(await res.text()) as T
}

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })))

/** A handler that reports the job id it started, then waits for the cancel. */
const blockOnCancel = (started: Deferred<string>) => async (j: { id: string; signal: AbortSignal }): Promise<void> => {
  started.resolve(j.id)
  await aborted(j.signal)
}

const inspectorOf = (q: { inspector: { queueId(): string } | null }): string => {
  assert.ok(q.inspector)
  return q.inspector.queueId()
}

/** A persistent mock queue that also serves QueueInspector. */
class InspectedQueue extends MockPersistentQueue {
  err: Error | null = null
  gotState = ""
  gotPage: [number, number] = [0, 0]
  constructor(readonly id: string) {
    super()
  }
  queueId(): string {
    return this.id
  }
  async queueStats(): Promise<QueueStats> {
    if (this.err) throw this.err
    return { counts: { pending: 2, processing: 0, completed: 0, failed: 1 }, totals: { submitted: 5, completed: 0, failed: 1 }, paused: false }
  }
  async jobs(state: string, offset: number, limit: number): Promise<JobRecord[]> {
    this.gotState = state
    this.gotPage = [offset, limit]
    if (this.err) throw this.err
    if (state === "processing") return [] // storage with nothing to list
    return [
      { id: "j1", state: state as JobRecord["state"], payload: { n: 1 }, finishedAt: 7, attempts: 1, errors: [{ attempt: 1, at: 7, error: "boom" }] },
    ]
  }
}

/** A listed queue that cannot pause, read or cancel jobs. */
const plainInspector = (id = "custom:plain") => ({
  queueId: () => id,
  queueStats: async (): Promise<QueueStats> => ({ counts: { pending: 0, processing: 0, completed: 0, failed: 0 }, totals: { submitted: 0, completed: 0, failed: 0 }, paused: false }),
  jobs: async (): Promise<JobRecord[]> => [],
})

/** CancelStore listed under /queues, its records read from its outcomes. */
class InspectedCancelStore extends CancelStore {
  queueId(): string {
    return "shared:cancel"
  }
  async queueStats(): Promise<QueueStats> {
    return { counts: { pending: 0, processing: 0, completed: 0, failed: 0 }, totals: { submitted: 0, completed: 0, failed: 0 }, paused: false }
  }
  #record(o: { id: string; state: string; result?: string }): JobRecord {
    const r: JobRecord = { id: o.id, state: o.state as JobRecord["state"], payload: null, attempts: 1 }
    if (o.result !== undefined) r.result = JSON.parse(o.result)
    return r
  }
  async jobs(state: string): Promise<JobRecord[]> {
    return [...this.outcomes.values()].filter((o) => o.state === state).map((o) => this.#record(o))
  }
  async job(id: string): Promise<JobRecord> {
    const o = this.outcomes.get(id)
    if (!o) throw new JobNotFoundError()
    return this.#record(o)
  }
}

describe("routing (Go TestMuxHealthCheck, TestHandler, TestMuxInstanceHeader)", () => {
  test("health", async () => {
    const res = await get("/health")
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "application/json")
    assert.equal(await res.text(), '{"status":"ok"}\n')
  })

  test("a prefix is stripped; a path outside it is 404 with the instance header", async () => {
    setInstanceId("pod-7")
    const p = new RestHandler("/varmq")
    assert.equal((await call("GET", "/varmq/health", {}, p)).status, 200)
    for (const [method, path, code] of [
      ["GET", "/varmq/nope", 404],
      ["POST", "/varmq/workers", 405],
      ["GET", "/elsewhere", 404],
      ["GET", "/varmqx/health", 404],
      ["GET", "/health", 404],
    ] as const) {
      const res = await call(method, path, {}, p)
      assert.equal(res.status, code, `${method} ${path}`)
      assert.equal(res.headers.get(instanceHeader), "pod-7", `${method} ${path}`)
    }
    assert.equal((await call("GET", "/varmq/health", {}, new RestHandler("/varmq/"))).status, 200, "trailing slash on the prefix")
  })

  test("the router's own 404 and 405 are plain text (405 names the allowed methods)", async () => {
    const nf = await get("/nope")
    assert.equal(nf.status, 404)
    assert.match(nf.headers.get("content-type") ?? "", /^text\/plain/)
    const no = await call("POST", "/workers")
    assert.equal(no.status, 405)
    assert.match(no.headers.get("content-type") ?? "", /^text\/plain/)
    assert.equal(no.headers.get("allow"), "GET, HEAD")
    assert.equal((await call("GET", "/workers/x/actions/pause")).headers.get("allow"), "PATCH")
    assert.equal((await call("DELETE", "/health")).status, 405)
    assert.equal((await get("/health/")).status, 404, "a trailing slash is another path")
    assert.equal((await get("/workers//x")).status, 404, "empty segments match nothing")
  })

  test("HEAD answers a GET route with its headers and no body", async () => {
    const res = await call("HEAD", "/health")
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "application/json")
    assert.equal(await res.text(), "")
  })

  test("the instance id is read per response and sent on success, error and empty-body answers", async () => {
    setInstanceId("pod-7")
    own(new Worker<number>(() => {}, { name: "instance-header-worker" }))
    for (const [method, path] of [
      ["GET", "/health"],
      ["GET", "/workers"],
      ["GET", "/workers/nonexistent"],
      ["PATCH", "/workers/instance-header-worker/actions/unknown"],
      ["PATCH", "/workers/instance-header-worker/actions/start"],
      ["PATCH", "/workers/instance-header-worker/actions/pause"],
    ]) {
      const res = await call(method!, path!)
      assert.equal(res.headers.get(instanceHeader), "pod-7", `${method} ${path}`)
    }
    setInstanceId("pod-8")
    assert.equal((await get("/health")).headers.get(instanceHeader), "pod-8")
    const nf = await get("/workers/nonexistent")
    assert.deepEqual(await json(nf), { error: "worker not found" })
  })

  test("an instance id a header cannot hold still answers", async () => {
    setInstanceId("pod-é中")
    const res = await get("/health")
    assert.equal(res.status, 200)
    assert.ok(res.headers.get(instanceHeader)!.length > 0)
  })
})

describe("worker routes (Go TestMuxWorker*, TestMuxConcurrency*, TestMuxListWorkers, TestMuxGetWorker)", () => {
  test("not found: get, action, concurrency, a null entry and a non-worker entry", async () => {
    assert.equal((await get("/workers/nonexistent")).status, 404)
    assert.equal((await patch("/workers/nonexistent/actions/pause")).status, 404)
    assert.equal((await patch("/workers/nonexistent/config/concurrency/5")).status, 404)
    workerRegistry.set("null-worker", null as unknown as RegisteredWorker)
    workerRegistry.set("non-worker", "some string" as unknown as RegisteredWorker)
    assert.equal((await get("/workers/null-worker")).status, 404)
    assert.equal((await get("/workers/non-worker")).status, 404)
    assert.deepEqual(await json(await get("/workers/null-worker")), { error: "worker not found" })
  })

  test("unknown action 400; start on a running worker 409; stopped worker resume 500; restart 200", async () => {
    const w = own(new Worker<number>(() => {}, { name: "act-w", concurrency: 2 }))
    w.bindQueue()
    let res = await patch("/workers/act-w/actions/unknown")
    assert.equal(res.status, 400)
    assert.deepEqual(await json(res), { error: "unknown action" })
    res = await patch("/workers/act-w/actions/start")
    assert.equal(res.status, 409)
    assert.deepEqual(await json(res), { error: "worker is already running" })
    res = await patch("/workers/act-w/actions/restart")
    assert.equal(res.status, 200)
    assert.equal(await res.text(), "", "an empty body")
    assert.ok(w.isActive)

    const s = own(new Worker<number>(() => {}, { name: "stopped-w", stoppedRetentionMs: 0 }))
    await s.stopAndWait()
    res = await patch("/workers/stopped-w/actions/resume")
    assert.equal(res.status, 500)
    assert.deepEqual(await json(res), { error: "worker is stopped" })
  })

  test("restart of a worker that never ran is 409 worker is not running", async () => {
    const w = own(new Worker<number>(() => {}, { name: "never-ran", autoRun: false }))
    workerRegistry.set("never-ran", w)
    const res = await patch("/workers/never-ran/actions/restart")
    assert.equal(res.status, 409)
    assert.deepEqual(await json(res), { error: "worker is not running" })
  })

  test("pause, resume and stop act on the worker", async () => {
    const w = own(new Worker<number>(() => {}, { name: "action-worker", concurrency: 2 }))
    w.bindQueue()
    assert.equal((await patch("/workers/action-worker/actions/pause")).status, 200)
    assert.ok(w.isPaused)
    assert.equal((await patch("/workers/action-worker/actions/resume")).status, 200)
    assert.ok(w.isActive)
    assert.equal((await patch("/workers/action-worker/actions/stop")).status, 200)
    await eventually(() => w.isStopped)
    assert.equal((await patch("/workers/action-worker/actions/start")).status, 200)
    assert.ok(w.isActive)
  })

  test("a registry entry that cannot do the action is 500, not a throw", async () => {
    workerRegistry.set("inert", { name: "inert", status: "Idle", numConcurrency: 1, numProcessing: 0, numIdleWorkers: 1, metrics: { completed: 0, successful: 0, failed: 0 } })
    const res = await patch("/workers/inert/actions/pause")
    assert.equal(res.status, 500)
    assert.match((await json(res)).error, /pause/)
    assert.equal((await patch("/workers/inert/config/concurrency/2")).status, 500)
  })

  test("concurrency: strict integer, same value 409, change 200, below 1 is the CPU count, huge is clamped", async () => {
    const w = own(new Worker<number>(() => {}, { name: "scale-worker", concurrency: 2 }))
    w.bindQueue()
    for (const bad of ["invalid", "5.5", "1e3", "0x10", "%20", "99999999999999999999", "5x", "--1"]) {
      const res = await patch(`/workers/scale-worker/config/concurrency/${bad}`)
      assert.equal(res.status, 400, bad)
      assert.deepEqual(await json(res), { error: "invalid concurrency value" }, bad)
    }
    assert.equal((await patch("/workers/scale-worker/config/concurrency/2")).status, 409)
    assert.equal((await patch("/workers/scale-worker/config/concurrency/5")).status, 200)
    assert.equal(w.numConcurrency, 5)
    assert.equal((await patch("/workers/scale-worker/config/concurrency/+7")).status, 200, "Atoi takes a sign")
    assert.equal(w.numConcurrency, 7)
    assert.equal((await patch("/workers/scale-worker/config/concurrency/0")).status, 200)
    assert.ok(w.numConcurrency >= 1)
    assert.equal((await patch("/workers/scale-worker/config/concurrency/4294967296")).status, 200)
    assert.ok(w.numConcurrency >= 2 ** 31 - 1 || w.numConcurrency > 1_000_000, "clamped, not wrapped")
    const stopped = own(new Worker<number>(() => {}, { name: "tune-stopped", stoppedRetentionMs: 0 }))
    await stopped.stopAndWait()
    assert.equal((await patch("/workers/tune-stopped/config/concurrency/3")).status, 500)
  })

  test("list: summaries with queue_ids [] (not null), also for a registry entry that is not varmq's", async () => {
    const w1 = own(new Worker<number>(() => {}, { name: "test-worker-1", concurrency: 5 }))
    own(new Worker<string>(() => {}, { name: "test-worker-2", concurrency: 2 }))
    const res = await get("/workers")
    assert.equal(res.status, 200)
    const list = await json<Array<Record<string, unknown>>>(res)
    assert.equal(list.length, 2)
    assert.equal(list.find((w) => w.name === "test-worker-1")!.concurrency, 5)
    for (const w of list) {
      assert.deepEqual(w.queue_ids, [])
      assert.deepEqual(Object.keys(w).sort(), ["concurrency", "name", "num_idle_workers", "num_pending", "num_processing", "queue_ids", "status"])
    }
    workerRegistry.set("plain", { name: "plain", status: w1.status, numConcurrency: 1, numProcessing: 0, numIdleWorkers: 1, metrics: w1.metrics })
    const all = await json<Array<Record<string, unknown>>>(await get("/workers"))
    assert.equal(all.length, 3)
    for (const w of all) assert.deepEqual(w.queue_ids, [])
    const one = await json(await get("/workers/plain"))
    assert.deepEqual(one.queue_ids, [])
    assert.equal(one.num_pending, 0)
  })

  test("get: name, metrics, queue_ids naming its in-memory queues, sorted with shared storage", async () => {
    const w = own(new Worker<number>(() => {}, { name: "detail-worker", concurrency: 3 }))
    const q = w.bindQueue()
    const res = await get("/workers/detail-worker")
    assert.equal(res.status, 200)
    const body = await json(res)
    assert.equal(body.name, "detail-worker")
    assert.deepEqual(body.metrics, { completed: 0, successful: 0, failed: 0 })
    const id = inspectorOf(q)
    assert.deepEqual(body.queue_ids, [id])
    assert.ok(id.startsWith(`memory:${getInstanceId()}:fifo:`), id)
    assert.equal((await get(`/queues/${enc(id)}/jobs?state=pending`)).status, 200)

    const shared = new InspectedQueue("z:shared")
    w.withQueue(shared)
    const pid = inspectorOf(w.bindPriorityQueue())
    assert.ok(pid.startsWith(`memory:${getInstanceId()}:prio:`), pid)
    const list = await json<Array<{ queue_ids: string[] }>>(await get("/workers"))
    assert.deepEqual(list[0]!.queue_ids, [id, pid, "z:shared"].sort())
  })

  test("a worker's metrics count its jobs", async () => {
    const w = own(new ErrWorker<number>((j) => (j.data === 2 ? new Error("boom") : null), { name: "metrics-w" }))
    const q = w.bindQueue()
    q.add(1)
    q.add(2)
    q.add(3)
    await w.wait()
    assert.deepEqual((await json(await get("/workers/metrics-w"))).metrics, { completed: 3, successful: 2, failed: 1 })
  })
})

describe("GET /workers/{name} strategy and sources (Go TestMuxGetWorkerSources)", () => {
  const raw = async (name: string): Promise<Record<string, any>> => {
    const res = await get(`/workers/${name}`)
    assert.equal(res.status, 200)
    return json(res)
  }
  type Src = { queue_id: string; kind: string; priority?: number }
  /** name's sources; each non-empty queue_id is one of its queue_ids. */
  const sources = async (name: string): Promise<Src[]> => {
    const got = await raw(name)
    for (const s of got.sources as Src[]) if (s.queue_id !== "") assert.ok(got.queue_ids.includes(s.queue_id), "sources[].queue_id is in queue_ids")
    return got.sources
  }

  test("no source: the default strategy, empty (not null) sources", async () => {
    own(new Worker<number>(() => {}, { name: "src-none" }))
    const got = await raw("src-none")
    assert.equal(got.strategy, "priority")
    assert.deepEqual(got.sources, [])
  })

  test("one in-memory queue: default priority is omitted", async () => {
    const w = own(new Worker<number>(() => {}, { name: "src-one" }))
    const id = inspectorOf(w.bindQueue())
    assert.deepEqual(await sources("src-one"), [{ queue_id: id, kind: "queue" }])
    assert.equal(JSON.stringify((await raw("src-one")).sources), JSON.stringify([{ queue_id: id, kind: "queue" }]))
  })

  test("priorities come in priority order, not bind order; storage with no id has queue_id empty", async () => {
    const w = own(new Worker<number>(() => {}, { name: "src-prio", strategy: "priority" }))
    const low = inspectorOf(w.bindQueue({ priority: 5 }))
    w.withQueue(new InspectedQueue("z:src-prio"), { priority: 1 })
    w.withQueue(new MockPersistentQueue(), { priority: 3 }) // acks, no QueueInspector: no id
    assert.equal((await raw("src-prio")).strategy, "priority")
    assert.deepEqual(await sources("src-prio"), [
      { queue_id: "z:src-prio", kind: "queue", priority: 1 },
      { queue_id: "", kind: "queue", priority: 3 },
      { queue_id: low, kind: "queue", priority: 5 },
    ])
  })

  test("two handles on one storage: the smallest id of its handles, every time", async () => {
    const w = own(new Worker<number>(() => {}, { name: "src-twice" }))
    const storage = new MemoryQueue<JobCell>()
    const handleIds: string[] = []
    for (let i = 0; i < 7; i++) handleIds.push(inspectorOf(w.withQueue(storage)))
    const first = [...handleIds].sort()[0]!
    const other = inspectorOf(w.bindQueue())
    const want: Src[] = handleIds.map(() => ({ queue_id: first, kind: "queue" }))
    want.push({ queue_id: other, kind: "queue" })
    for (let i = 0; i < 5; i++) assert.deepEqual(await sources("src-twice"), want)
  })

  test("explicit priorities: -1, 0, then the lowest (omitted, as unset)", async () => {
    const w = own(new Worker<number>(() => {}, { name: "src-explicit" }))
    const maxId = inspectorOf(w.bindQueue({ priority: Number.MAX_SAFE_INTEGER }))
    const zero = inspectorOf(w.bindQueue({ priority: 0 }))
    const neg = inspectorOf(w.bindQueue({ priority: -1 }))
    assert.deepEqual(await sources("src-explicit"), [
      { queue_id: neg, kind: "queue", priority: -1 },
      { queue_id: zero, kind: "queue", priority: 0 },
      { queue_id: maxId, kind: "queue" },
    ])
  })

  test("priority queue", async () => {
    const w = own(new Worker<number>(() => {}, { name: "src-pq" }))
    const fifo = inspectorOf(w.bindQueue())
    const pq = inspectorOf(w.bindPriorityQueue({ priority: 2 }))
    assert.ok(pq.startsWith(`memory:${getInstanceId()}:prio:`), pq)
    assert.deepEqual(await sources("src-pq"), [
      { queue_id: pq, kind: "queue", priority: 2 },
      { queue_id: fifo, kind: "queue" },
    ])
  })

  test("topic subscription has no queue id; unsubscribed it leaves the list", async () => {
    const w = own(new Worker<number>(() => {}, { name: "src-topic", strategy: "round-robin" }))
    const id = inspectorOf(w.bindQueue({ priority: 2 }))
    const sub = w.withTopic(new Topic<number>(), { priority: 1 })
    assert.equal((await raw("src-topic")).strategy, "round_robin")
    assert.deepEqual(await sources("src-topic"), [
      { queue_id: "", kind: "topic", priority: 1 },
      { queue_id: id, kind: "queue", priority: 2 },
    ])
    sub.unsubscribe()
    assert.deepEqual(await sources("src-topic"), [{ queue_id: id, kind: "queue", priority: 2 }])
  })

  test("strategy names", async () => {
    for (const [s, want] of [
      ["round-robin", "round_robin"],
      ["max-len", "max_len"],
      ["min-len", "min_len"],
      ["priority", "priority"],
    ] as const) {
      own(new Worker<number>(() => {}, { name: `src-strategy-${s}`, strategy: s }))
      assert.equal((await raw(`src-strategy-${s}`)).strategy, want, s)
    }
  })

  test("the summary has neither strategy nor sources", async () => {
    const w = own(new Worker<number>(() => {}, { name: "src-summary" }))
    w.bindQueue()
    for (const one of await json<Array<Record<string, unknown>>>(await get("/workers"))) {
      assert.ok(!("strategy" in one))
      assert.ok(!("sources" in one))
    }
  })

  test("a registry entry that is not varmq's: no strategy, empty sources", async () => {
    workerRegistry.set("src-plain", { name: "src-plain", status: "Idle", numConcurrency: 1, numProcessing: 0, numIdleWorkers: 1, metrics: { completed: 0, successful: 0, failed: 0 } })
    const got = await raw("src-plain")
    assert.ok(!("strategy" in got), "unknown: omitted")
    assert.deepEqual(got.sources, [])
  })
})

describe("GET /queues, /queues/{id}/jobs and queue actions (Go TestMuxQueues, TestMuxQueueActions)", () => {
  test("list: sorted by id, a failing queue is {id,error}, a queue shared by two workers once, escaped ids page", async () => {
    const q = new InspectedQueue("redisq:ns:fifo:{a/b}")
    const broken = new InspectedQueue("broken")
    broken.err = new Error("down")
    for (const storage of [q, q, new MockPersistentQueue(), broken]) {
      const w = own(new Worker<string>(() => {}))
      w.withQueue(storage) // the plain mock is left out
    }

    const res = await get("/queues")
    assert.equal(res.status, 200)
    assert.deepEqual(await json(res), [
      { id: "broken", error: "down" },
      {
        id: "redisq:ns:fifo:{a/b}",
        counts: { pending: 2, processing: 0, completed: 0, failed: 1 },
        totals: { submitted: 5, completed: 0, failed: 1 },
        paused: false,
      },
    ])

    const jobs = await get(`/queues/${enc(q.id)}/jobs?state=failed&offset=3&limit=2`)
    assert.equal(jobs.status, 200, await jobs.clone().text())
    assert.equal(q.gotState, "failed")
    assert.deepEqual(q.gotPage, [3, 2])
    assert.deepEqual(await json(jobs), [{ id: "j1", state: "failed", payload: { n: 1 }, finished_at: 7, attempts: 1, errors: [{ attempt: 1, at: 7, error: "boom" }] }])

    await get(`/queues/${enc(q.id)}/jobs?state=pending`)
    assert.deepEqual(q.gotPage, [0, 50], "defaults")
    assert.equal(await (await get(`/queues/${enc(q.id)}/jobs?state=processing`)).text(), "[]\n", "nothing from storage is an empty array")
  })

  test("jobs errors: 404, bad state, offset or limit are 400, storage failure 500", async () => {
    const q = new InspectedQueue("redisq:ns:fifo:{a/b}")
    own(new Worker<string>(() => {})).withQueue(q)
    const broken = new InspectedQueue("broken")
    broken.err = new Error("down")
    own(new Worker<string>(() => {})).withQueue(broken)
    const esc = `/queues/${enc(q.id)}/jobs`
    const cases: Array<[string, number]> = [
      ["/queues/nope/jobs?state=pending", 404],
      [esc, 400],
      [esc + "?state=done", 400],
      [esc + "?state=waiting", 400],
      [esc + "?state=pending&offset=-1", 400],
      [esc + "?state=pending&limit=0", 400],
      [esc + "?state=pending&limit=1001", 400],
      [esc + "?state=pending&limit=x", 400],
      [esc + "?state=pending&offset=1.5", 400],
      [esc + "?state=pending&limit=9007199254740993", 400],
      ["/queues/broken/jobs?state=failed", 500],
    ]
    for (const [path, code] of cases) {
      const res = await get(path)
      assert.equal(res.status, code, path)
      assert.ok("error" in (await json(res)), path)
    }
    assert.equal((await get(esc + "?state=pending&limit=1000")).status, 200, "limit cap is inclusive")
    assert.equal((await get(esc + "?state=pending&offset=0&offset=-1")).status, 200, "the first value wins")
  })

  test("an unencodable record is 500 encode response (Go TestWriteJSONEncodeError)", async () => {
    const bad = { ...plainInspector("custom:bad"), jobs: async (): Promise<JobRecord[]> => [{ id: "x", state: "pending", payload: 10n, attempts: 0 }] }
    reg("custom:bad", bad)
    const res = await get("/queues/custom:bad/jobs?state=pending")
    assert.equal(res.status, 500)
    assert.deepEqual(await json(res), { error: "encode response" })
  })

  test("a custom inspector that throws a non-Error is 500, never a throw out of handle", async () => {
    reg("custom:weird", {
      ...plainInspector("custom:weird"),
      jobs: async () => {
        throw "plain string"
      },
      queueStats: async () => {
        throw undefined
      },
    })
    const res = await get("/queues/custom:weird/jobs?state=pending")
    assert.equal(res.status, 500)
    assert.deepEqual(await json(res), { error: "plain string" })
    const list = await json(await get("/queues"))
    assert.equal(list[0].id, "custom:weird")
    assert.equal(typeof list[0].error, "string")
  })

  test("a pending page of an in-memory queue lists jobs; hidePayloads is not a request header", async () => {
    const w = own(new Worker<{ a: number }>(() => {}, { name: "page-w" }))
    const q = w.bindQueue()
    w.pause()
    q.add({ a: 1 }, { jobId: "p1" })
    q.add({ a: 2 })
    const id = inspectorOf(q)
    const page = await json(await get(`/queues/${enc(id)}/jobs?state=pending`))
    assert.deepEqual(page, [
      { id: "p1", state: "pending", payload: { a: 1 }, attempts: 0 },
      { id: "", state: "pending", payload: { a: 2 }, attempts: 0 },
    ])
    const hidden = await h.handle(new Request(`http://test/queues/${enc(id)}/jobs?state=pending`, { headers: { "x-varmq-no-payloads": "1" } }), { noPayloads: true })
    assert.deepEqual(await json(hidden), [
      { id: "p1", state: "pending", payload: null, attempts: 0 },
      { id: "", state: "pending", payload: null, attempts: 0 },
    ])
    const open = await json(await h.handle(new Request(`http://test/queues/${enc(id)}/jobs?state=pending`, { headers: { "x-varmq-no-payloads": "1" } })))
    assert.equal(open[0].payload.a, 1, "only the option hides payloads, no header does")
  })

  test("queue actions: pause and resume return the entry, 400 unknown action, 404, 501 unsupported, 503 storage failure", async () => {
    const w = own(new Worker<number>(() => {}, { name: "pause-rest" }))
    const id = inspectorOf(w.bindQueue())
    reg("custom:plain", plainInspector())
    reg("custom:failing", {
      ...plainInspector("custom:failing"),
      pause: () => {
        throw new Error("redis down")
      },
      resume: async () => {
        throw new Error("redis down")
      },
      paused: () => false,
    })
    const act = (qid: string, action: string): Promise<Response> => patch(`/queues/${enc(qid)}/actions/${action}`)

    let res = await act(id, "pause")
    assert.equal(res.status, 200)
    let body = await json(res)
    assert.equal(body.paused, true)
    assert.ok(body.paused_at > 0)
    assert.equal(body.id, id)
    assert.ok("counts" in body && "totals" in body)

    res = await act(id, "resume")
    assert.equal(res.status, 200)
    body = await json(res)
    assert.equal(body.paused, false)
    assert.ok(!("paused_at" in body))

    assert.equal((await act(id, "stop")).status, 400)
    assert.equal((await act("nope", "pause")).status, 404)
    res = await act("custom:plain", "pause")
    assert.equal(res.status, 501)
    assert.deepEqual(await json(res), { error: "varmq: storage does not support pause" })
    res = await act("custom:failing", "resume")
    assert.equal(res.status, 503)
    assert.deepEqual(await json(res), { error: "redis down" })
  })
})

describe("job routes (Go TestMuxJob*)", () => {
  const jobPath = (q: string, job: string): string => `/queues/${enc(q)}/jobs/${enc(job)}`
  const getJob = (q: string, job: string): Promise<Response> => get(jobPath(q, job))
  const cancel = (q: string, job: string): Promise<Response> => patch(jobPath(q, job) + "/actions/cancel")

  test("in-memory: waiting and running read, cancel waiting (202, then 409), cancel running", async () => {
    const started = new Deferred<string>()
    const w = own(new Worker<number>(blockOnCancel(started), { name: "job-rest" }))
    const q = w.bindQueue()
    const id = inspectorOf(q)

    const run = q.add(7, { jobId: "run" })!
    assert.equal(await started.promise, "run")
    const wait = q.add(8, { jobId: "wait" })! // concurrency is 1 CPU-count; make sure it stays queued below

    let res = await getJob(id, "run")
    assert.equal(res.status, 200)
    assert.deepEqual(await json(res), { id: "run", state: "processing", payload: null, attempts: 1 })
    res = await getJob(id, "wait")
    if (w.numConcurrency === 1) {
      assert.deepEqual(await json(res), { id: "wait", state: "pending", payload: 8, attempts: 0 })
    }
    assert.equal((await getJob(id, "nope")).status, 404)
    assert.equal((await getJob("nope", "run")).status, 404)
    assert.equal((await cancel(id, "nope")).status, 404)
    assert.equal((await cancel("nope", "run")).status, 404)
    assert.equal((await patch(jobPath(id, "run") + "/actions/stop")).status, 400)

    if (w.numConcurrency === 1) {
      res = await cancel(id, "wait")
      assert.equal(res.status, 202)
      assert.equal(await res.text(), "")
      assert.equal(wait.status, "Closed")
      res = await cancel(id, "wait")
      assert.equal(res.status, 409)
      assert.deepEqual(await json(res), { error: "varmq: job already ended" })
      assert.equal((await getJob(id, "wait")).status, 404, "ended jobs are not kept")
    }

    assert.equal((await cancel(id, "run")).status, 202)
    await run.wait()
    await w.wait()
    assert.equal((await getJob(id, "run")).status, 404, "ended jobs are not kept")
    assert.equal((await cancel(id, "run")).status, 404)
    const page = await get(`/queues/${enc(id)}/jobs?state=cancelled`)
    assert.equal(page.status, 200)
    assert.equal(await page.text(), "[]\n", "in-memory queues keep no cancelled jobs")
  })

  test("a job waiting in a batch is in neither the queue nor the run index until its turn (Go TestMuxJobInBatch)", async () => {
    const started: string[] = []
    const w = own(
      new Worker<number>(
        async (j) => {
          started.push(j.id)
          await aborted(j.signal)
        },
        { name: "job-rest-batch", concurrency: 1 },
      ),
    )
    const q = w.bindQueue()
    const id = inspectorOf(q)

    w.pause()
    const a = q.add(1, { jobId: "a" })!
    const b = q.add(2, { jobId: "b" })!
    w.resume() // one batch: a runs, b waits behind it
    await eventually(() => started.length === 1)
    assert.deepEqual(started, ["a"])

    assert.equal((await getJob(id, "b")).status, 404)
    assert.equal((await cancel(id, "b")).status, 404)
    assert.equal(b.status, "Queued")

    assert.equal((await cancel(id, "a")).status, 202)
    await a.wait()
    await eventually(() => started.length === 2)
    assert.deepEqual(started, ["a", "b"], "b still runs")
    assert.equal((await getJob(id, "b")).status, 200)
    assert.equal((await cancel(id, "b")).status, 202)
    await b.wait()
  })

  for (const halt of ["pause", "stop"] as const) {
    test(`a job parked by a worker ${halt} is in neither the queue nor the run index, and still runs (Go TestMuxJobParkedByPause)`, async () => {
      const started: string[] = []
      const w = own(
        new Worker<number>(
          async (j) => {
            started.push(j.id)
            await aborted(j.signal)
          },
          { name: `job-rest-parked-${halt}`, concurrency: 1, stoppedRetentionMs: 3_600_000 },
        ),
      )
      const q = w.bindQueue()
      const id = inspectorOf(q)

      w.pause()
      const a = q.add(1, { jobId: "a" })!
      const b = q.add(2, { jobId: "b" })!
      w.resume() // one batch: a runs, b waits behind it
      await eventually(() => started.length === 1)
      if (halt === "pause") w.pause()
      else w.stop()
      await a.cancel()
      await a.wait()
      await (halt === "pause" ? w.waitUntilPaused() : w.waitUntilStopped())

      for (const res of [await getJob(id, "b"), await cancel(id, "b")]) {
        assert.equal(res.status, 404)
        assert.deepEqual(await json(res), { error: "job not found" }, "the queue stays listed")
      }
      assert.equal(b.status, "Queued")

      if (halt === "pause") w.resume()
      else w.start()
      await eventually(() => started.length === 2)
      assert.deepEqual(started, ["a", "b"], "b still runs")
      assert.equal((await getJob(id, "b")).status, 200)
      assert.equal((await cancel(id, "b")).status, 202)
      await b.wait()
    })
  }

  test("shared storage: result read, list with result_size only, cancel 409 ended / 202 unknown / cancelled outcome", async () => {
    const s = new InspectedCancelStore()
    const started = new Deferred<void>()
    const w = own(
      new ResultWorker<number, number>(async (j) => {
        if (j.data === 0) {
          started.resolve()
          await aborted(j.signal)
          throw j.signal.reason
        }
        return j.data * 2
      }),
    )
    const q = w.withQueue(s) // lists s under /queues
    const done = (await q.add(21, { jobId: "done" }))!
    await done.result()

    let res = await getJob(s.queueId(), "done")
    assert.equal(res.status, 200)
    assert.deepEqual(await json(res), { id: "done", state: "completed", payload: null, attempts: 1, result: 42 })
    res = await get(`/queues/${s.queueId()}/jobs?state=completed`)
    assert.deepEqual(await json(res), [{ id: "done", state: "completed", payload: null, attempts: 1, result_size: 2 }], "listed with its result size, not its bytes")
    assert.equal((await cancel(s.queueId(), "done")).status, 409, "ended")
    assert.equal((await getJob(s.queueId(), "nope")).status, 404)
    assert.equal((await cancel(s.queueId(), "nope")).status, 202, "storage can't tell waiting from unknown")

    const long = (await q.add(0, { jobId: "long" }))!
    await started.promise
    assert.equal((await cancel(s.queueId(), "long")).status, 202)
    await assert.rejects(long.result())
    res = await getJob(s.queueId(), "long")
    assert.equal(res.status, 200)
    assert.equal((await json(res)).state, "cancelled")
    res = await get(`/queues/${s.queueId()}/jobs?state=cancelled`)
    assert.deepEqual(await json(res), [{ id: "long", state: "cancelled", payload: null, attempts: 1 }])
  })

  test("unsupported (501), failing (500 read, 503 cancel), result_size dropped on a one-job read, 409 with the storage's error, size kept on a page", async () => {
    reg("custom:plain", plainInspector())
    reg("custom:broken-jobs", {
      ...plainInspector("custom:broken-jobs"),
      job: async () => {
        throw new Error("redis down")
      },
      cancelJob: async () => {
        throw new Error("redis down")
      },
    })
    reg("custom:sized", {
      ...plainInspector("custom:sized"),
      job: async (): Promise<JobRecord> => ({ id: "x", state: "completed", payload: null, attempts: 0, result: 1, resultSize: 1 }),
    })
    assert.equal((await getJob("custom:plain", "x")).status, 501)
    assert.deepEqual(await json(await getJob("custom:plain", "x")), { error: "storage can't read a job by id" })
    const unsupported = await cancel("custom:plain", "x")
    assert.equal(unsupported.status, 501)
    assert.deepEqual(await json(unsupported), { error: "varmq: storage can't cancel jobs" })
    assert.equal((await getJob("custom:broken-jobs", "x")).status, 500)
    const down = await cancel("custom:broken-jobs", "x")
    assert.equal(down.status, 503)
    assert.deepEqual(await json(down), { error: "redis down" })

    const sized = await getJob("custom:sized", "x")
    assert.equal(sized.status, 200)
    assert.ok(!(await sized.text()).includes("result_size"))

    const wrapped = new Error("store: wrapped", { cause: new JobEndedError() })
    for (const err of [new JobAlreadyClosedError(), new JobEndedError(), wrapped]) {
      reg("custom:ended", {
        ...plainInspector("custom:ended"),
        cancelJob: async () => {
          throw err
        },
        jobs: async (): Promise<JobRecord[]> => [{ id: "x", state: "completed", payload: null, attempts: 0, resultSize: 7 }],
      })
      const res = await cancel("custom:ended", "x")
      assert.equal(res.status, 409)
      assert.deepEqual(await json(res), { error: err.message })
    }
    reg("custom:missing", {
      ...plainInspector("custom:missing"),
      cancelJob: async () => {
        throw new Error("outer", { cause: new JobNotFoundError() })
      },
    })
    assert.equal((await cancel("custom:missing", "x")).status, 404)

    // a storage-filled result_size without the result stays on the page
    const page = await get("/queues/custom:ended/jobs?state=completed")
    assert.deepEqual(await json(page), [{ id: "x", state: "completed", payload: null, attempts: 0, result_size: 7 }])
  })

  test("job ids with path characters, escaped as one segment, reach the routes under a prefix", async () => {
    const w = own(new Worker<number>(() => {}, { name: "job-rest-ids" }))
    const q = w.bindQueue()
    const id = inspectorOf(q)
    w.pause()
    const p = new RestHandler("/admin")
    const base = `/admin/queues/${enc(id)}/jobs/`
    for (const jid of ["a/b", "a%b", "a b", "w:x:y", "a//b", "a/../b", "a/./b", "/a", "a/", "a?b#c", "é中", "\u0000x"]) {
      const j = q.add(1, { jobId: jid })
      assert.ok(j, jid)
      const res = await call("GET", base + enc(jid), {}, p)
      assert.equal(res.status, 200, jid)
      assert.equal((await json<JobRecord>(res)).id, jid)
      assert.equal((await call("PATCH", base + enc(jid) + "/actions/cancel", {}, p)).status, 202, jid)
      assert.ok(j.isClosed)
    }
  })

  test("a job run by another worker on the same storage is still read and cancelled by id", async () => {
    const shared = new MemoryQueue<JobCell>()
    const started = new Deferred<string>()
    const runner = own(new Worker<number>(blockOnCancel(started))) // unnamed: lists nothing
    runner.withQueue(shared)
    const owner = own(new Worker<number>(() => {}, { name: "job-rest-owner" }))
    const q = owner.withQueue(shared)
    const id = inspectorOf(q)
    owner.pause() // only runner takes jobs
    runner.pause()

    const j = q.add(5, { jobId: "x" })!
    runner.resume() // an add wakes only its own handle's worker
    assert.equal(await started.promise, "x")
    const res = await getJob(id, "x")
    assert.equal(res.status, 200)
    assert.deepEqual(await json(res), { id: "x", state: "processing", payload: null, attempts: 1 })
    assert.equal((await cancel(id, "x")).status, 202)
    await j.wait()
    assert.equal((await getJob(id, "x")).status, 404)
  })

  test("a running job's data is never read", async () => {
    const started = new Deferred<void>()
    let reads = 0
    const data = {
      get a(): number {
        reads++
        return 1
      },
    }
    const w = own(
      new Worker<typeof data>(async (j) => {
        started.resolve()
        await aborted(j.signal)
      }, { name: "job-rest-map" }),
    )
    const q = w.bindQueue()
    const id = inspectorOf(q)
    const j = q.add(data, { jobId: "m" })!
    await started.promise
    const before = reads
    for (let i = 0; i < 20; i++) assert.deepEqual(await json(await getJob(id, "m")), { id: "m", state: "processing", payload: null, attempts: 1 })
    assert.equal(reads, before, "the handler's data is not touched")
    assert.equal((await cancel(id, "m")).status, 202)
    await j.wait()
  })

  test("a job added through another handle on the same storage is not this queue's", async () => {
    const shared = new MemoryQueue<JobCell>()
    const w1 = own(new Worker<number>(() => {}, { name: "job-rest-h1" }))
    const w2 = own(new Worker<number>(() => {}, { name: "job-rest-h2" }))
    const q1 = w1.withQueue(shared)
    const q2 = w2.withQueue(shared)
    const [id1, id2] = [inspectorOf(q1), inspectorOf(q2)]
    w1.pause()
    w2.pause()
    const j2 = q2.add(1, { jobId: "only2" })!
    assert.equal((await getJob(id1, "only2")).status, 404)
    assert.equal((await getJob(id2, "only2")).status, 200)
    assert.equal((await cancel(id1, "only2")).status, 404)
    assert.equal(j2.status, "Queued")
    const pending = async (id: string): Promise<unknown[]> => json(await get(`/queues/${enc(id)}/jobs?state=pending`))
    assert.deepEqual(await pending(id1), [])
    assert.equal((await pending(id2)).length, 1)
  })

  test("state=cancelled falls back to an empty page for storage that rejects it; a down storage is 500; a failing pending page stays 500", async () => {
    reg("custom:no-cancelled", {
      ...plainInspector("custom:no-cancelled"),
      jobs: async (s: string): Promise<JobRecord[]> => {
        if (s === "cancelled") throw new Error('unknown job state "cancelled"')
        return []
      },
    })
    const down = new InspectedQueue("custom:down")
    down.err = new Error("down")
    reg("custom:down", down)
    reg("custom:fails-pending", {
      ...plainInspector("custom:fails-pending"),
      jobs: async (s: string): Promise<JobRecord[]> => {
        if (s === "pending") throw new Error("pending broken")
        return []
      },
    })
    let res = await get("/queues/custom:no-cancelled/jobs?state=cancelled")
    assert.equal(res.status, 200)
    assert.equal(await res.text(), "[]\n")
    res = await get("/queues/custom:down/jobs?state=cancelled")
    assert.equal(res.status, 500)
    assert.deepEqual(await json(res), { error: "down" })
    assert.equal((await get("/queues/custom:fails-pending/jobs?state=pending")).status, 500)
  })

  test("a job closed during its read is 404 on the one-job route and left off the pending page", async () => {
    const w = own(new Worker<unknown>(() => {}, { name: "job-rest-close-read" }))
    const q = w.bindQueue()
    const id = inspectorOf(q)
    w.pause()
    for (const path of [`/jobs/${"c"}`, "/jobs?state=pending"]) {
      let j: { cancel(): Promise<void>; isClosed: boolean } | null = null
      let closed = false
      const data = {
        toJSON(): unknown {
          if (!closed) {
            closed = true
            void j!.cancel()
          }
          return { a: 1 }
        },
      }
      j = q.add(data, { jobId: "c" })!
      const res = await get(`/queues/${enc(id)}${path}`)
      if (path === "/jobs/c") assert.equal(res.status, 404, await res.clone().text())
      else {
        assert.equal(res.status, 200)
        assert.equal(await res.text(), "[]\n", "closed during the read: not pending")
      }
      assert.ok(j.isClosed)
      q.purge() // drop the closed item: the id is free for the next round
    }
  })

  test("two jobs under one id: the waiting one closed mid-read is passed over, the running one answers", async () => {
    const started = new Deferred<void>()
    const w = own(
      new Worker<unknown>(async (j) => {
        started.resolve()
        await aborted(j.signal)
      }, { name: "job-rest-two-runs", concurrency: 1 }),
    )
    const q = w.bindQueue()
    const id = inspectorOf(q)
    const run = q.add({ r: 1 }, { jobId: "d" })!
    await started.promise
    let second: { cancel(): Promise<void>; isClosed: boolean } | null = null
    let closed = false
    const data = {
      toJSON(): unknown {
        if (!closed) {
          closed = true
          void second!.cancel()
        }
        return { w: 1 }
      },
    }
    second = q.add(data, { jobId: "d" })! // the first left the queue: allowed
    const res = await getJob(id, "d")
    assert.equal(res.status, 200)
    assert.deepEqual(await json(res), { id: "d", state: "processing", payload: null, attempts: 1 })
    assert.ok(second.isClosed)
    assert.equal((await cancel(id, "d")).status, 202)
    await run.wait()
  })

  test("WithEndedJobs over REST: an ended result job reads with its result, pages carry result_size only, cancel is 409", async () => {
    const w = own(
      new ResultWorker<number, string>((j) => {
        if (j.data < 0) throw new Error("boom")
        return "done"
      }, { name: "job-rest-ended" }),
    )
    const q = w.bindQueue({ endedJobs: 2 })
    const off = w.bindQueue()
    const id = inspectorOf(q)
    const offId = inspectorOf(off)
    const page = async (qid: string, state: string): Promise<Response> => {
      const res = await get(`/queues/${enc(qid)}/jobs?state=${state}`)
      assert.equal(res.status, 200)
      return res
    }
    for (const handle of [q, off]) {
      const ok = handle.add(1, { jobId: "ok" })!
      await ok.result()
      const bad = handle.add(-1, { jobId: "bad" })!
      await assert.rejects(bad.result())
    }

    const rec = await json(await getJob(id, "ok"))
    assert.equal(rec.result, "done")
    assert.ok(!("result_size" in rec), "one-job read: result, no size")
    assert.equal((await cancel(id, "ok")).status, 409)
    assert.equal((await cancel(id, "bad")).status, 409)

    const completed = await json(await page(id, "completed"))
    assert.equal(completed.length, 1)
    assert.equal(completed[0].result_size, '"done"'.length)
    assert.ok(!("result" in completed[0]), "pages: size only")
    const failed = await json(await page(id, "failed"))
    assert.equal(failed.length, 1)
    assert.equal(failed[0].id, "bad")
    assert.equal(failed[0].errors[0].error, "boom")

    for (const st of ["completed", "failed", "cancelled"]) assert.equal(await (await page(offId, st)).text(), "[]\n", `off by default: ${st}`)
    assert.equal((await getJob(offId, "ok")).status, 404)
    assert.equal((await cancel(offId, "ok")).status, 404)
  })
})

/** A second registered store with fixed records (Go fakeWorkflowStore). */
class FakeWorkflowStore implements WorkflowStore {
  err: Error | null = null
  cancelErr: Error | null = null
  cancelled: string[] = []
  constructor(
    readonly scope: string,
    public recs: WorkflowRecord[] = [],
  ) {}
  scopeId(): string {
    return this.scope
  }
  async submit(_plan: WorkflowPlan): Promise<void> {}
  async cancel(_id: string, undo?: boolean): Promise<void> {
    this.cancelled.push(String(undo))
    if (this.cancelErr) throw this.cancelErr
  }
  async runnable(): Promise<boolean> {
    return true
  }
  async depResult(): Promise<string> {
    return ""
  }
  async record(id: string): Promise<WorkflowRecord> {
    if (this.err) throw this.err
    const r = this.recs.find((x) => x.id === id)
    if (!r) throw new WorkflowNotFoundError(id)
    return r
  }
  async finishTask(_q: string, _a: string, _e: TaskEnd): Promise<{ pushed: string[]; ok: boolean }> {
    return { pushed: [], ok: true }
  }
  async workflows(state: WorkflowState | "", _offset: number, limit: number): Promise<WorkflowRecord[]> {
    if (this.err) throw this.err
    return this.recs.filter((r) => state === "" || r.state === state).slice(0, limit)
  }
}

const wfRec = (id: string, state: WorkflowState, createdAt: number): WorkflowRecord => ({ id, state, createdAt, undoOnCancel: true, tasks: [] })

/** A store that cannot list: hides workflows. */
class PlainWorkflowStore implements WorkflowStore {
  constructor(private readonly f: FakeWorkflowStore) {}
  scopeId = (): string => "plain"
  submit = (p: WorkflowPlan): Promise<void> => this.f.submit(p)
  cancel = (id: string, undo?: boolean): Promise<void> => this.f.cancel(id, undo)
  runnable = (): Promise<boolean> => this.f.runnable()
  depResult = (): Promise<string> => this.f.depResult()
  record = (id: string): Promise<WorkflowRecord> => this.f.record(id)
  finishTask = (q: string, a: string, e: TaskEnd): Promise<{ pushed: string[]; ok: boolean }> => this.f.finishTask(q, a, e)
}

describe("GET /workflows, /workflows/{id}, PATCH cancel (Go TestMuxWorkflows*)", () => {
  async function setup(): Promise<{ mem: MemoryWorkflowStore; fake: FakeWorkflowStore; clock: Clock }> {
    const clock = new Clock()
    const mem = new MemoryWorkflowStore({ now: clock.now })
    const w = own(new Worker<number>(() => {}, { autoRun: false }))
    const q = w.bindQueue()
    for (const id of ["m-old", "m-new"]) {
      const wf = new Workflow(mem, { id, pollMs: 1 })
      const a = wf.add("a", q, 1)
      wf.add("b", q, 2).after(a)
      await wf.submit()
      clock.advance(2000) // m-old 1_000_000, m-new 1_002_000
    }
    const fake = new FakeWorkflowStore("fake:1", [wfRec("f-new", "failed", 1_003_000), wfRec("f-mid", "running", 1_001_000), wfRec("f-old", "running", 999_000)])
    registerWorkflowStore(fake)
    keep.push(mem)
    return { mem, fake, clock }
  }
  const keep: unknown[] = [] // the registry holds in-memory stores weakly
  afterEach(() => void keep.splice(0))

  const ids = async (res: Response): Promise<string[]> => {
    assert.equal(res.status, 200, await res.clone().text())
    return (await json<Array<{ id: string }>>(res)).map((r) => r.id)
  }

  test("list merges newest first, pages, filters by state, 400s", async () => {
    await setup()
    assert.deepEqual(await ids(await get("/workflows")), ["f-new", "m-new", "f-mid", "m-old", "f-old"])
    assert.equal((await get("/workflows")).headers.get("content-type"), "application/json")
    assert.deepEqual(await ids(await get("/workflows?offset=1&limit=2")), ["m-new", "f-mid"])
    assert.deepEqual(await ids(await get("/workflows?offset=4")), ["f-old"])
    const past = await get("/workflows?offset=99")
    assert.equal(await past.text(), "[]\n")
    assert.deepEqual(await ids(await get("/workflows?offset=10000&limit=1000")), [], "cap is inclusive")
    assert.deepEqual(await ids(await get("/workflows?state=running")), ["m-new", "f-mid", "m-old", "f-old"])
    assert.deepEqual(await ids(await get("/workflows?state=failed")), ["f-new"])
    assert.deepEqual(await ids(await get("/workflows?state=cancelled")), [])
    for (const target of [
      "/workflows?state=bogus",
      "/workflows?offset=-1",
      "/workflows?offset=x",
      "/workflows?offset=10001",
      "/workflows?offset=9223372036854775807",
      "/workflows?limit=0",
      "/workflows?limit=1001",
      "/workflows?limit=x",
    ]) {
      assert.equal((await get(target)).status, 400, target)
    }
  })

  test("get reads either store (snake_case record), 404 for an unknown id", async () => {
    await setup()
    const res = await get("/workflows/m-new")
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.ok(text.includes('"created_at":1002000'), text)
    const rec = JSON.parse(text)
    assert.equal(rec.id, "m-new")
    assert.equal(rec.tasks.length, 2)
    assert.equal(rec.tasks[0].queue_id.startsWith("memory:"), true)
    assert.ok(!("finished_at" in rec), "absent while running")
    assert.deepEqual(rec.tasks[1].deps, ["a"])
    assert.ok(!("always" in rec.tasks[0]) && !("reason" in rec.tasks[0]) && !("result_size" in rec.tasks[0]) && !("deps" in rec.tasks[0]), "omitempty")
    assert.equal((await json(await get("/workflows/f-mid"))).id, "f-mid", "second store")
    const nf = await get("/workflows/nope")
    assert.equal(nf.status, 404)
    assert.deepEqual(await json(nf), { error: "workflow not found" })
  })

  test("cancel: undo as submitted, undo=false narrows, undo=true is 400, 400/404/503", async () => {
    const { fake } = await setup()
    let res = await patch("/workflows/m-old/actions/cancel")
    assert.equal(res.status, 200)
    assert.equal((await json(res)).tasks[1].state, "cancelled", "waiting b is cancelled at once")
    assert.equal((await json(await get("/workflows/m-old"))).tasks[1].state, "cancelled")

    res = await patch("/workflows/f-mid/actions/cancel?undo=false")
    assert.equal((await json(res)).id, "f-mid")
    assert.deepEqual(fake.cancelled, ["false"])
    res = await patch("/workflows/f-old/actions/cancel?undo=true")
    assert.equal(res.status, 400)
    assert.deepEqual(await json(res), { error: "invalid undo" })
    await patch("/workflows/f-old/actions/cancel")
    assert.deepEqual(fake.cancelled, ["false", "undefined"], "absent: the workflow's own")

    assert.equal((await patch("/workflows/m-new/actions/pause")).status, 400)
    assert.equal((await patch("/workflows/m-new/actions/cancel?undo=maybe")).status, 400)
    assert.equal((await patch("/workflows/nope/actions/cancel")).status, 404)

    fake.cancelErr = new Error("redis down")
    res = await patch("/workflows/f-new/actions/cancel")
    assert.equal(res.status, 503)
    assert.ok((await json(res)).error.includes("redis down"))
    fake.cancelErr = new WorkflowNotFoundError("f-new") // lost the race with a purge
    assert.equal((await patch("/workflows/f-new/actions/cancel")).status, 404)
  })

  test("cancel wakes the local consumers of the undo queues in the returned record", async () => {
    const fake = new FakeWorkflowStore("fake:undo", [
      { id: "u1", state: "compensating", createdAt: 1, undoOnCancel: true, tasks: [{ name: "a", state: "completed", queueId: "q-a", jobId: "j", undo: { name: "a", state: "pending", queueId: "q-undo", jobId: "u" } }] },
    ])
    registerWorkflowStore(fake)
    let pokes = 0
    const poker = registerPoker("q-undo", () => pokes++)
    const other = registerPoker("q-a", () => assert.fail("not an undo queue"))
    try {
      assert.equal((await patch("/workflows/u1/actions/cancel")).status, 200)
      assert.equal(pokes, 1)
    } finally {
      unregisterPoker(poker)
      unregisterPoker(other)
    }
  })

  test("409 when two stores hold the id; no store cancelled", async () => {
    const { fake } = await setup()
    const twin = new FakeWorkflowStore("fake:2", [wfRec("f-mid", "running", 1)])
    registerWorkflowStore(twin)
    const n = fake.cancelled.length
    for (const method of ["GET", "PATCH"]) {
      const res = await call(method, "/workflows/f-mid" + (method === "PATCH" ? "/actions/cancel" : ""))
      assert.equal(res.status, 409, method)
      assert.deepEqual(await json(res), { error: "workflow id in several stores" }, method)
    }
    assert.equal(fake.cancelled.length, n)
    assert.deepEqual(twin.cancelled, [])
  })

  test("a failing store is skipped by the list; 503 for a get that misses; a hit wins; a bad id is 404 before any store is asked", async () => {
    const { fake } = await setup()
    fake.err = new Error("redis down")
    assert.deepEqual(await ids(await get("/workflows")), ["m-new", "m-old"])
    assert.equal((await get("/workflows/nope")).status, 503)
    assert.equal((await patch("/workflows/nope/actions/cancel")).status, 503)
    assert.equal((await get("/workflows/m-new")).status, 200, "a hit wins over a failing store")
    const n = fake.cancelled.length
    for (const id of ["index", "a%20b", "a:b", "x".repeat(129), "%FF"]) {
      assert.equal((await get("/workflows/" + id)).status, id === "%FF" ? 400 : 404, id)
      assert.equal((await patch(`/workflows/${id}/actions/cancel`)).status, id === "%FF" ? 400 : 404, id)
    }
    assert.equal(fake.cancelled.length, n, "no store cancelled")
  })

  test("503 only when every store's listing fails; no store is an empty list", async () => {
    assert.equal(await (await get("/workflows")).text(), "[]\n")
    const a = new FakeWorkflowStore("fake:a")
    const b = new FakeWorkflowStore("fake:b")
    a.err = b.err = new Error("redis down")
    registerWorkflowStore(a)
    registerWorkflowStore(b)
    const res = await get("/workflows")
    assert.equal(res.status, 503)
    assert.ok((await json(res)).error.includes("redis down"))
  })

  test("a store that cannot list still serves get and cancel; the list skips it", async () => {
    const fake = new FakeWorkflowStore("nolist", [wfRec("n1", "running", 1)])
    registerWorkflowStore(new PlainWorkflowStore(fake))
    assert.equal((await json(await get("/workflows/n1"))).id, "n1")
    assert.equal((await json(await patch("/workflows/n1/actions/cancel"))).id, "n1")
    assert.deepEqual(fake.cancelled, ["undefined"])
    assert.equal(await (await get("/workflows")).text(), "[]\n")
  })
})

/** Lists keys only; its records are read one by one (Go keyedWorkflowStore). */
class KeyedWorkflowStore extends FakeWorkflowStore {
  reads: string[] = []
  gone = "" // listed, but its record is not found
  stuck = false // gone stays listed (else its read sweeps it from the listing)
  swept = false
  reused = "" // its record is a newer workflow under the same id
  async workflowKeys(state: WorkflowState | "", offset: number, limit: number): Promise<Array<{ id: string; createdAt: number }>> {
    const recs = await super.workflows(state, offset, limit + 1)
    const keys: Array<{ id: string; createdAt: number }> = []
    for (const r of recs) if ((r.id !== this.gone || !this.swept) && keys.length < limit) keys.push({ id: r.id, createdAt: r.createdAt })
    return keys
  }
  override async record(id: string): Promise<WorkflowRecord> {
    this.reads.push(id)
    if (id === this.gone) {
      this.swept = !this.stuck
      throw new WorkflowNotFoundError(id)
    }
    const r = await super.record(id)
    return id === this.reused ? { ...r, createdAt: r.createdAt + 1000 } : r
  }
  override async workflows(): Promise<WorkflowRecord[]> {
    throw new Error("a key lister's records are not listed")
  }
}

class FailReadStore extends KeyedWorkflowStore {
  override async record(): Promise<WorkflowRecord> {
    throw new Error("redis down")
  }
}

describe("workflow listing over key listers (Go TestMuxWorkflowsReadsPageOnly, ReadFails, ReadFailsFills)", () => {
  const ids = async (path: string): Promise<string[]> => {
    const res = await get(path)
    assert.equal(res.status, 200, await res.clone().text())
    return (await json<Array<{ id: string }>>(res)).map((r) => r.id)
  }

  test("only the final page's records are read; swept and reused ids are skipped, relists at most twice", async () => {
    const k = new KeyedWorkflowStore("keyed", [wfRec("k5", "running", 5), wfRec("k4", "running", 4), wfRec("k3", "running", 3), wfRec("k2", "running", 2), wfRec("k1", "running", 1)])
    registerWorkflowStore(k)
    registerWorkflowStore(new FakeWorkflowStore("plain", [wfRec("p", "running", 4)]))

    assert.deepEqual(await ids("/workflows?offset=1&limit=2"), ["k4", "p"], "createdAt desc, then id")
    assert.deepEqual(k.reads, ["k4"], "only the page's records are read")

    // swept between listing and read: k listed a full page, so its next key is unknown; it lists again and k4 (ties p, smaller id) takes the slot
    k.gone = "k5"
    assert.deepEqual(await ids("/workflows?limit=1"), ["k4"])

    // still listed after two relists: the page stops at k's last listed entry, short but in order
    k.swept = false
    k.stuck = true
    assert.deepEqual(await ids("/workflows?limit=1"), [])

    // an id reused between listing and read is not that key's workflow
    k.gone = ""
    k.stuck = false
    k.swept = false
    k.reused = "k5"
    assert.ok(!(await ids("/workflows?limit=100")).includes("k5"))
    k.reused = ""
    k.gone = "k5"
    k.stuck = true

    // a store that listed less than a full page holds no more: its swept entry is just skipped
    const got = await ids("/workflows?limit=100")
    assert.ok(got.length > 0 && !got.includes("k5"))
  })

  test("a read that fails after the listing counts as its store failing: skipped, 503 only when all failed", async () => {
    registerWorkflowStore(new FailReadStore("keyed", [wfRec("k2", "running", 2), wfRec("k1", "running", 1)]))
    const res = await get("/workflows")
    assert.equal(res.status, 503)
    assert.ok((await json(res)).error.includes("redis down"))
    registerWorkflowStore(new FakeWorkflowStore("plain", [wfRec("p", "running", 3)]))
    assert.deepEqual(await ids("/workflows"), ["p"])
  })

  test("a store whose read fails leaves no short page: the other stores' entries fill it, past offset too", async () => {
    registerWorkflowStore(new FailReadStore("keyed", [wfRec("k4", "running", 4), wfRec("k3", "running", 3)]))
    registerWorkflowStore(new FakeWorkflowStore("plain", [wfRec("p2", "running", 2), wfRec("p1", "running", 1)]))
    assert.deepEqual(await ids("/workflows?limit=1"), ["p2"])
    assert.deepEqual(await ids("/workflows?limit=2"), ["p2", "p1"])
    assert.deepEqual(await ids("/workflows?offset=1&limit=1"), ["p1"])
  })
})

/** Counts its workflows per state too (Go countingWorkflowStore). */
class CountingWorkflowStore extends FakeWorkflowStore {
  by: Record<string, number> = {}
  async workflowCounts(): Promise<Record<string, number>> {
    if (this.err) throw this.err
    return this.by
  }
}

/** A file on this host (Go localWorkflowStore). */
class LocalWorkflowStore extends FakeWorkflowStore {
  hostLocal(): void {}
}

describe("GET /workflow-counts (Go TestMuxWorkflowCounts)", () => {
  const states = ["running", "completed", "failed", "compensating", "compensated", "compensation_failed", "cancelled"]
  const zero = (): Record<string, number> => Object.fromEntries(states.map((s) => [s, 0]))
  const hash = (scope: string): string => createHash("sha256").update(scope).digest("hex").slice(0, 12)

  test("one entry per durable store under a hashed scope, the in-memory stores summed in one, 503 when none counted", async () => {
    assert.equal(await (await get("/workflow-counts")).text(), "[]\n", "no store")

    const w = own(new Worker<number>(() => {}, { autoRun: false }))
    const q = w.bindQueue()
    const mems: MemoryWorkflowStore[] = []
    for (const id of ["m1", "m2"]) {
      const mem = new MemoryWorkflowStore() // two in-memory stores: one entry
      mems.push(mem)
      const wf = new Workflow(mem, { id })
      wf.add("a", q, 1)
      await wf.submit()
    }
    const counting = new CountingWorkflowStore("redis://10.0.0.5:6379/0")
    counting.by = { failed: 3, bogus: 9 }
    registerWorkflowStore(counting)
    registerWorkflowStore(new LocalWorkflowStore("fake:old")) // lists, cannot count

    let res = await get("/workflow-counts")
    assert.equal(res.status, 200)
    const text = await res.text()
    for (const part of ["10.0.0.5", "6379", "redis://"]) assert.ok(!text.includes(part), "the scope id is hashed")
    const got = JSON.parse(text) as Array<{ store?: string; shared: boolean; counts?: Record<string, number> }>
    assert.equal(got.length, 3)
    assert.deepEqual(got[0], { shared: false, counts: { ...zero(), running: 2 } }, "in-memory: summed, no store id")
    let counted = 0
    let old = 0
    for (const e of got.slice(1)) {
      assert.equal(e.shared, true)
      assert.match(e.store!, /^[0-9a-f]{12}$/)
      if (e.counts === undefined) old++
      else {
        counted++
        assert.deepEqual(e.counts, { ...zero(), failed: 3 }, "unknown states dropped")
      }
    }
    assert.deepEqual([counted, old], [1, 1])
    assert.ok(got.some((e) => e.store === hash(counting.scope)), "same scope, same id on every instance")
    assert.ok(got.some((e) => e.store === hash(hostname() + "\x00fake:old")), "host-local: the host is part of the id")
    const stores = got.slice(1).map((e) => e.store!)
    assert.deepEqual(stores, [...stores].sort(), "sorted by store")

    counting.err = new Error("redis down")
    res = await get("/workflow-counts")
    assert.equal(res.status, 200)
    const failedText = await res.text()
    const failed = (JSON.parse(failedText) as typeof got).find((e) => e.store === hash(counting.scope))
    assert.ok(failed)
    assert.equal(failed.shared, true)
    assert.ok(!("counts" in failed), "failed store: entry without counts")
    assert.ok(!failedText.includes("redis down"))

    resetWorkflowStores()
    registerWorkflowStore(counting)
    res = await get("/workflow-counts")
    assert.equal(res.status, 503)
    assert.deepEqual(await json(res), { error: "workflow counts unavailable" }, "store error text stays out")
    keep.push(mems)
  })
  const keep: unknown[] = []
  afterEach(() => void keep.splice(0))
})

describe("untrusted input never throws out of handle", () => {
  test("malformed percent escapes are 400 protocol errors", async () => {
    for (const path of ["/workers/%zz", "/workers/%", "/workers/%E0%A4%A/actions/pause", "/queues/%FF/jobs?state=pending", "/queues/x/jobs/%C0%AF", "/workflows/%"]) {
      const res = await get(path)
      assert.equal(res.status, 400, path)
      assert.deepEqual(await json(res), { error: "bad request" }, path)
    }
    assert.equal((await patch("/workers/%zz/actions/pause")).status, 400)
  })

  test("a malformed query string is 400, never a throw", async () => {
    reg("q", plainInspector("q"))
    for (const q of ["state=%FF", "state=pending&offset=%zz", "state=pending&limit=%", "%=%"]) {
      const res = await get("/queues/q/jobs?" + q)
      assert.ok(res.status === 400 || res.status === 200, `${q}: ${res.status}`)
      assert.ok(res.headers.has(instanceHeader))
    }
  })

  test("an oversize URL is 414", async () => {
    const res = await get("/workers/" + "a".repeat(maxUrlLength))
    assert.equal(res.status, 414)
    assert.deepEqual(await json(res), { error: "uri too long" })
  })

  test("an oversize declared body is 413 before any route runs; the body is never read", async () => {
    const w = own(new Worker<number>(() => {}, { name: "never-paused" }))
    for (const len of [maxBodyBytes + 1, 10 * 1024 * 1024, 2 ** 40]) {
      const big = await call("PATCH", "/workers/never-paused/actions/pause", { headers: { "content-length": String(len) } })
      assert.equal(big.status, 413, String(len))
      assert.deepEqual(await json(big), { error: "request body too large" })
    }
    assert.ok(w.isActive, "the 413 did not act")
    assert.equal((await call("PATCH", "/workers/never-paused/actions/pause", { headers: { "content-length": String(maxBodyBytes) } })).status, 200, "the limit is inclusive")
    assert.equal((await call("PATCH", "/workers/never-paused/actions/resume", { headers: { "content-length": "abc" } })).status, 400, "a garbled length is 400")
    assert.equal((await call("PATCH", "/workers/never-paused/actions/resume", { headers: { "content-length": "-1" } })).status, 400)
  })

  test("a request with a body that no route reads still works, and the body is left unread", async () => {
    const w = own(new Worker<number>(() => {}, { name: "body-w" }))
    const res = await call("PATCH", "/workers/body-w/actions/pause", { body: JSON.stringify({ ignored: true }), headers: { "content-type": "application/json" } })
    assert.equal(res.status, 200)
    assert.ok(w.isPaused)
  })

  test("a throwing registry entry is a 500 JSON error", async () => {
    const evil = {
      name: "evil",
      get status(): string {
        throw new Error("getter boom")
      },
    }
    workerRegistry.set("evil", evil as unknown as RegisteredWorker)
    const res = await get("/workers/evil")
    assert.equal(res.status, 500)
    assert.equal((await json(res)).error, "getter boom")
    const list = await get("/workers")
    assert.equal(list.status, 500)
  })

  test("odd methods, HEAD on a PATCH route and OPTIONS are 405, not throws", async () => {
    for (const method of ["OPTIONS", "PUT", "DELETE", "HEAD", "POST"]) {
      const res = await call(method, "/workers/x/actions/pause")
      assert.equal(res.status, 405, method)
      assert.equal(res.headers.get("allow"), "PATCH")
    }
  })

  test("noPayloads hides the payload and result of every job route, whatever the path spelling", async () => {
    const s = new InspectedCancelStore()
    const w = own(new ResultWorker<number, number>((j) => j.data * 2))
    const q = w.withQueue(s)
    await (await q.add(21, { jobId: "done" }))!.result()
    const hidden = (path: string): Promise<Response> => h.handle(new Request("http://test" + path), { noPayloads: true })
    reg("custom:payload", {
      ...plainInspector("custom:payload"),
      jobs: async (): Promise<JobRecord[]> => [{ id: "j", state: "completed", payload: { secret: 1 }, attempts: 1, result: { s: 1 } }],
      job: async (): Promise<JobRecord> => ({ id: "j", state: "completed", payload: { secret: 1 }, attempts: 1, result: { s: 1 } }),
    })
    assert.deepEqual(await json(await hidden("/queues/custom:payload/jobs/j")), { id: "j", state: "completed", payload: null, attempts: 1 })
    assert.deepEqual(await json(await hidden("/queues/custom:payload/jobs?state=completed")), [{ id: "j", state: "completed", payload: null, attempts: 1, result_size: 7 }], "a page keeps the size, as Go does")
    assert.deepEqual(await json(await hidden("/queues/custom%3Apayload/jobs/j")), { id: "j", state: "completed", payload: null, attempts: 1 })
    const shown = await json(await get("/queues/custom:payload/jobs/j"))
    assert.deepEqual(shown.payload, { secret: 1 })
    assert.deepEqual(shown.result, { s: 1 })
  })
})

interface Served {
  name: string
  port: number
  close(): Promise<void>
}

async function nodeServer(handler: RestHandler): Promise<Served> {
  const server = http.createServer(nodeListener(handler))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return {
    name: "node:http + nodeListener",
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

async function bunServer(handler: RestHandler): Promise<Served> {
  const Bun = (globalThis as unknown as { Bun: { serve(o: object): { port: number; stop(force?: boolean): Promise<void> } } }).Bun
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler.fetch })
  return { name: "Bun.serve", port: server.port, close: () => server.stop(true) }
}

interface Raw {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

/** A request with the path exactly as written (fetch would normalise it). */
function rawRequest(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (c: Buffer) => chunks.push(c))
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }))
      res.on("error", reject)
    })
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

const isBun = "Bun" in globalThis

describe("real HTTP servers (node:http adapter, and Bun.serve on Bun)", () => {
  const starters: Array<(h: RestHandler) => Promise<Served>> = isBun ? [nodeServer, bunServer] : [nodeServer]

  for (const start of starters) {
    describe(start === nodeServer ? "node:http + nodeListener" : "Bun.serve", () => {
      let server: Served
      let base: string
      beforeEach(async () => {
        server = await start(h)
        base = `http://127.0.0.1:${server.port}`
      })
      afterEach(async () => {
        await server.close()
      })

      test("GET health, workers and an escaped queue id round-trip over the socket", async () => {
        setInstanceId("pod-sock")
        const w = own(new Worker<number>(() => {}, { name: "sock-w" }))
        const q = w.bindQueue()
        const id = inspectorOf(q)

        let res = await fetch(base + "/health")
        assert.equal(res.status, 200)
        assert.equal(res.headers.get(instanceHeader), "pod-sock")
        assert.equal(res.headers.get("content-type"), "application/json")
        assert.deepEqual(await res.json(), { status: "ok" })

        res = await fetch(base + "/workers/sock-w")
        assert.equal(res.status, 200)
        assert.equal(((await res.json()) as { name: string }).name, "sock-w")

        res = await fetch(`${base}/queues/${enc(id)}/jobs?state=pending`)
        assert.equal(res.status, 200)
        assert.equal(await res.text(), "[]\n")

        res = await fetch(`${base}/queues/${enc(id)}/actions/pause`, { method: "PATCH" })
        assert.equal(res.status, 200)
        assert.equal(((await res.json()) as { paused: boolean }).paused, true)
        res = await fetch(`${base}/queues/${enc(id)}/actions/resume`, { method: "PATCH" })
        assert.equal(((await res.json()) as { paused: boolean }).paused, false)
      })

      test("PATCH worker actions answer with an empty body; 404 and 405 are plain text", async () => {
        const w = own(new Worker<number>(() => {}, { name: "sock-act" }))
        w.bindQueue()
        let res = await fetch(base + "/workers/sock-act/actions/pause", { method: "PATCH" })
        assert.equal(res.status, 200)
        assert.equal(await res.text(), "")
        assert.ok(w.isPaused)
        res = await fetch(base + "/nope")
        assert.equal(res.status, 404)
        assert.match(res.headers.get("content-type") ?? "", /^text\/plain/)
        await res.arrayBuffer()
        res = await fetch(base + "/workers", { method: "POST" })
        assert.equal(res.status, 405)
        assert.equal(res.headers.get("allow"), "GET, HEAD")
        await res.arrayBuffer()
        res = await fetch(base + "/workers", { method: "HEAD" })
        assert.equal(res.status, 200)
        assert.equal(await res.text(), "")
      })

      test("malformed raw paths are protocol errors over the wire, not dropped connections", async () => {
        for (const path of ["/workers/%zz", "/workers/%", "/queues/%FF/jobs?state=pending", "/workflows/%E0%A4%A"]) {
          const res = await rawRequest(server.port, "GET", path)
          assert.equal(res.status, 400, path)
          assert.deepEqual(JSON.parse(res.body), { error: "bad request" }, path)
          assert.ok(res.headers[instanceHeader.toLowerCase()] !== undefined, path)
        }
        const long = await rawRequest(server.port, "GET", "/workers/" + "a".repeat(maxUrlLength))
        assert.equal(long.status, 414)
        const dots = await rawRequest(server.port, "GET", "/health/../health")
        assert.ok(dots.status === 307 || dots.status === 200, "a dot path is a clean-path redirect (node adapter) or already normalised (Bun.serve), never a throw")
      })

      test("an oversize declared body is 413 over the wire and the server stays up", async () => {
        const w = own(new Worker<number>(() => {}, { name: "sock-413" }))
        const res = await rawRequest(server.port, "PATCH", "/workers/sock-413/actions/pause", { "content-length": String(maxBodyBytes + 1), connection: "close" }, "x")
          .catch((e: NodeJS.ErrnoException) => e)
        if (res instanceof Error) {
          // Node's node:http answers 413 before the socket closes: a reset there is a regression. Bun may reset after answering.
          assert.ok(isBun, `node must answer 413, got ${String(res)}`)
          assert.ok(["ECONNRESET", "EPIPE"].includes(String(res.code)), String(res))
        } else {
          assert.equal(res.status, 413)
          assert.deepEqual(JSON.parse(res.body), { error: "request body too large" })
        }
        assert.ok(w.isActive, "the 413 did not act")
        assert.equal((await fetch(base + "/health")).status, 200, "still serving")
      })

      test("a hostile Host header never supplies the routed path or query", async () => {
        const victim = own(new Worker<number>(() => {}, { name: "victim" }))
        const other = own(new Worker<number>(() => {}, { name: "other" }))
        for (const host of ["x/workers/victim/actions/stop?", "x/workers/victim/actions/stop#", "a@x/workers/victim/actions/stop?", "x\\workers\\victim\\actions\\stop?", "x/workers/victim/actions/stop?#@"]) {
          const res = await rawRequest(server.port, "PATCH", "/workers/other/actions/resume", { host })
          assert.ok(res.status === 200 || res.status === 400, `${host}: ${res.status}`)
          assert.ok(victim.isActive, `Host ${host} stopped the victim`)
        }
        const res = await rawRequest(server.port, "GET", "/health", { host: "x/workers/victim?" })
        assert.ok(res.status === 200 || res.status === 400)
        if (res.status === 200) assert.deepEqual(JSON.parse(res.body), { status: "ok" }, "routed on the request target")
        const p = await rawRequest(server.port, "PATCH", "/workers/other/actions/pause", { host: "x/workers/victim/actions/stop?" })
        if (p.status === 200) assert.ok(other.isPaused, "the target's own path ran")
        assert.ok(victim.isActive)
      })

      test("an absolute-form target routes on its path", async () => {
        let res = await rawRequest(server.port, "GET", "http://h.example/health")
        assert.equal(res.status, 200)
        assert.deepEqual(JSON.parse(res.body), { status: "ok" })
        res = await rawRequest(server.port, "GET", "http://h.example/workers?x=1", { host: "other.example" })
        assert.equal(res.status, 200)
        res = await rawRequest(server.port, "GET", "http://h.example/nope")
        assert.equal(res.status, 404)
      })

      test("a small body is accepted and ignored", async () => {
        const w = own(new Worker<number>(() => {}, { name: "sock-body" }))
        const res = await rawRequest(server.port, "PATCH", "/workers/sock-body/actions/pause", { "content-length": "2", "content-type": "application/json" }, "{}")
        assert.equal(res.status, 200)
        assert.ok(w.isPaused)
      })

      test("concurrent requests all answer, and a worker action is applied once", async () => {
        const w = own(new Worker<number>(() => {}, { name: "sock-many" }))
        w.bindQueue()
        const replies = await Promise.all(Array.from({ length: 40 }, (_, i) => fetch(base + (i % 2 ? "/health" : "/workers/sock-many"))))
        for (const r of replies) {
          assert.equal(r.status, 200)
          await r.arrayBuffer()
        }
        const [a, b] = await Promise.all([fetch(base + "/workers/sock-many/actions/pause", { method: "PATCH" }), fetch(base + "/workers/sock-many/actions/pause", { method: "PATCH" })])
        assert.equal(a.status, 200)
        assert.equal(b.status, 200, "pause is idempotent")
        await Promise.all([a.arrayBuffer(), b.arrayBuffer()])
      })

      test("a handler failure is a 500 JSON answer, not a dead connection", async () => {
        workerRegistry.set("evil", { name: "evil", get status(): string { throw new Error("boom") } } as unknown as RegisteredWorker)
        const res = await fetch(base + "/workers/evil")
        assert.equal(res.status, 500)
        assert.deepEqual(await res.json(), { error: "boom" })
      })

      test("workflow routes over the socket", async () => {
        registerWorkflowStore(new FakeWorkflowStore("sock:wf", [wfRec("w1", "running", 5)]))
        const res = await fetch(base + "/workflows")
        assert.equal(res.status, 200)
        assert.deepEqual(((await res.json()) as Array<{ id: string }>).map((r) => r.id), ["w1"])
        const c = await fetch(base + "/workflows/w1/actions/cancel?undo=false", { method: "PATCH" })
        assert.equal(c.status, 200)
        await c.arrayBuffer()
      })
    })
  }

  describe("raw request target under a prefix (node adapter; Bun.serve only sees a normalised url)", () => {
    let server: Served
    beforeEach(async () => {
      server = await nodeServer(new RestHandler("/varmq"))
    })
    afterEach(async () => {
      await server.close()
    })

    test("a backslash, dot segment or encoded dot segment never reaches the prefix", async () => {
      assert.equal((await rawRequest(server.port, "GET", "/varmq/health")).status, 200)
      for (const path of [
        "/varmq\\health",
        "/public/../varmq/health",
        "/public/%2e%2e/varmq/health",
        "/public/.%2E/varmq/health",
        "/public/%2E./varmq/health",
        "/public/..%5Cvarmq/health",
        "/public/..\\varmq/health",
        "/varmq%5Chealth",
        "/varmqx/health",
        "/./varmq/health",
      ]) {
        const res = await rawRequest(server.port, "GET", path)
        assert.equal(res.status, 404, path)
        assert.ok(res.headers[instanceHeader.toLowerCase()] !== undefined, path)
      }
    })

    test("PATCH /public/..\\varmq/workers/victim/actions/stop does not stop the worker", async () => {
      const victim = own(new Worker<number>(() => {}, { name: "victim" }))
      for (const path of [
        "/public/..\\varmq/workers/victim/actions/stop",
        "/public/../varmq/workers/victim/actions/stop",
        "/public/%2e%2e/varmq/workers/victim/actions/stop",
        "/public/..%5Cvarmq/workers/victim/actions/stop",
      ]) {
        const res = await rawRequest(server.port, "PATCH", path)
        assert.equal(res.status, 404, path)
        assert.ok(victim.isActive, path)
      }
      assert.equal((await rawRequest(server.port, "PATCH", "/varmq/workers/victim/actions/stop")).status, 200, "the real path still works")
    })

    test("dot segments after the prefix are a 307 clean-path redirect without the prefix, as Go's ServeMux; %2E ids stay reachable", async () => {
      reg("q", {
        ...plainInspector("q"),
        job: async (id: string): Promise<JobRecord> => ({ id, state: "pending", payload: null, attempts: 0 }),
      })
      for (const [path, location] of [
        ["/varmq/queues/q/jobs/./x", "/queues/q/jobs/x"],
        ["/varmq/workers/../health", "/health"],
        ["/varmq/queues/q/jobs/..?state=pending", "/queues/q?state=pending"],
      ] as const) {
        const res = await rawRequest(server.port, "GET", path)
        assert.equal(res.status, 307, path)
        assert.equal(res.headers.location, location, path)
      }
      for (const id of [".", ".."]) {
        const res = await rawRequest(server.port, "GET", `/varmq/queues/q/jobs/${id === "." ? "%2E" : "%2E%2E"}`)
        assert.equal(res.status, 200, id)
        assert.equal(JSON.parse(res.body).id, id)
      }
    })

    test("handle(request, { rawTarget }) routes on the raw path, not the normalised url", async () => {
      const p = new RestHandler("/varmq")
      const req = (): Request => new Request("http://test/varmq/health")
      const raw = (rawTarget: string): { rawTarget: string } => ({ rawTarget })
      assert.equal((await p.handle(req(), raw("/public/../varmq/health"))).status, 404)
      assert.equal((await p.handle(req(), raw("/varmq/health"))).status, 200)
      assert.equal((await p.handle(req(), raw("/varmq\\health"))).status, 404)
      assert.equal((await p.handle(req(), raw("varmq/health"))).status, 400, "not an origin-form target")
    })

    test("the 307 Location is percent-encoded as Go's EscapedPath: a backslash never reads as a protocol-relative URL", async () => {
      const p = new RestHandler("/varmq")
      const loc = async (rawTarget: string): Promise<string | null> => {
        const res = await p.handle(new Request("http://test/varmq/health"), { rawTarget })
        assert.equal(res.status, 307, rawTarget)
        return res.headers.get("location")
      }
      assert.equal(await loc("/varmq/../\\evil.com"), "/%5Cevil.com")
      assert.equal(await loc("/varmq/../\\\\evil.com?x=1"), "/%5C%5Cevil.com?x=1")
      assert.equal(await loc("/varmq/a/../b c"), "/b%20c")
      assert.equal(await loc("/varmq/../é"), "/%C3%A9")
      assert.equal(await loc("/varmq/../a%2Fb"), "/a%2Fb", "a valid escape stays")
      assert.equal(await loc("/varmq/./workers/../health"), "/health")
      assert.ok(!(await loc("/varmq/../\\evil.com"))!.includes("\\"))
    })
  })

  test("closing the server leaves no open handle (a following test starts at once)", async () => {
    const s = await nodeServer(h)
    const res = await fetch(`http://127.0.0.1:${s.port}/health`)
    await res.arrayBuffer()
    await s.close()
    await sleep(1)
  })
})
