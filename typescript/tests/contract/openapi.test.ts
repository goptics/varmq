import { afterEach, beforeEach, describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import path from "node:path"
import { ResultWorker } from "../../src/main.ts"
import type { WorkerCore } from "../../src/worker.ts"
import { MemoryWorkflowStore } from "../../src/workflow/memory-store.ts"
import { unregisterWorkflowStore, workflowStores } from "../../src/workflow/store.ts"
import { Workflow } from "../../src/workflow/workflow.ts"
import { setInstanceId, getInstanceId, workerRegistry } from "../../src/inspection/index.ts"
import { clearMemWorkflowStores, queueRegistry } from "../../src/inspection/registry.ts"
import { setServed } from "../../src/inspection/memory.ts"
import { RestHandler, instanceHeader } from "../../src/http/index.ts"
import { projectRoot } from "../helpers.ts"

interface Operation {
  method: string
  path: string
  operationId: string
  statuses: string[]
  /** The `action` path parameter's enum, when the route has one. */
  actions?: string[]
}

const specText = readFileSync(path.join(projectRoot(), "spec", "openapi.yaml"), "utf8")
const lines = specText.split("\n")

function parseOperations(): Operation[] {
  const ops: Operation[] = []
  let inPaths = false
  let curPath = ""
  let pathActions: string[] | undefined
  let cur: Operation | null = null
  let inResponses = false
  let wantEnum = false
  for (const line of lines) {
    if (/^paths:/.test(line)) {
      inPaths = true
      continue
    }
    if (/^\S/.test(line) && inPaths) break
    if (!inPaths) continue
    let m = /^ {2}(\/\S*):$/.exec(line)
    if (m) {
      curPath = m[1]!
      pathActions = undefined
      cur = null
      inResponses = false
      continue
    }
    if (/^ {8}- name: action$/.test(line) || /^ {6}- name: action$/.test(line)) wantEnum = true
    m = /^ +enum: \[(.*)\]$/.exec(line)
    if (m && wantEnum) {
      pathActions = m[1]!.split(",").map((s) => s.trim())
      wantEnum = false
      for (const o of ops) if (o.path === curPath) o.actions = pathActions
      if (cur) cur.actions = pathActions
    }
    m = /^ {4}(get|put|post|delete|patch):$/.exec(line)
    if (m) {
      cur = { method: m[1]!.toUpperCase(), path: curPath, operationId: "", statuses: [], actions: pathActions }
      ops.push(cur)
      inResponses = false
      continue
    }
    if (!cur) continue
    m = /^ {6}operationId: (\w+)/.exec(line)
    if (m) cur.operationId = m[1]!
    if (/^ {6}responses:/.test(line)) inResponses = true
    m = /^ {8}"(\d{3})":/.exec(line)
    if (m && inResponses) cur.statuses.push(m[1]!)
  }
  return ops
}

interface Schema {
  required: string[]
  properties: string[]
}

/** The top-level `required` and `properties` names of one schema under components.schemas (`indent`: where they sit; allOf members sit deeper). */
function schema(name: string, indent = 6): Schema {
  const start = lines.findIndex((l) => l === `    ${name}:`)
  assert.ok(start >= 0, `schema ${name} not in the spec`)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {4}\S/.test(lines[i]!) || /^ {0,3}\S/.test(lines[i]!)) {
      end = i
      break
    }
  }
  const out: Schema = { required: [], properties: [] }
  for (let i = start + 1; i < end; i++) {
    const line = lines[i]!
    const req = new RegExp(`^ {${indent}}required: \\[(.*)\\]$`).exec(line)
    if (req) out.required.push(...req[1]!.split(",").map((s) => s.trim()))
    if (line === `${" ".repeat(indent)}properties:`) {
      const at = indent + 2
      for (let j = i + 1; j < end; j++) {
        const l = lines[j]!
        const pm = new RegExp(`^ {${at}}(\\w+):`).exec(l)
        if (pm) out.properties.push(pm[1]!)
        else if (l.trim() !== "" && !new RegExp(`^ {${at + 1},}`).test(l)) break
      }
    }
  }
  return out
}

const ops = parseOperations()

const workers: WorkerCore[] = []
let h: RestHandler
let wasServed = false
const savedId = getInstanceId()
const keep: unknown[] = []

beforeEach(() => {
  wasServed = setServed(false)
  workerRegistry.clear()
  queueRegistry.clear()
  for (const s of workflowStores()) unregisterWorkflowStore(s)
  clearMemWorkflowStores()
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
  clearMemWorkflowStores()
  keep.splice(0)
  setInstanceId(savedId)
  setServed(wasServed)
})

async function call(method: string, p: string): Promise<Response> {
  return h.handle(new Request("http://test" + p, { method }))
}

const enc = encodeURIComponent

/** A worker, a queue with a waiting and an ended job, and a workflow: every route has something to answer. */
async function fixture(): Promise<{ queueId: string }> {
  const w = new ResultWorker<number, number>((j) => j.data, { name: "c-w" })
  workers.push(w)
  const q = w.bindQueue({ endedJobs: 5 })
  await q.add(1, { jobId: "ended" })!.result()
  w.pause()
  q.add(2, { jobId: "waiting" })
  q.add(3, { jobId: "cancel-me" })
  const mem = new MemoryWorkflowStore()
  keep.push(mem)
  const wf = new Workflow(mem, { id: "c-wf" })
  wf.add("a", q, 1)
  await wf.submit()
  return { queueId: q.inspector!.queueId() }
}

describe("openapi.yaml route table", () => {
  test("the spec lists the v1.11 surface (14 operations)", () => {
    assert.deepEqual(
      ops.map((o) => `${o.method} ${o.path}`).sort(),
      [
        "GET /health",
        "GET /queues",
        "GET /queues/{id}/jobs",
        "GET /queues/{id}/jobs/{jobId}",
        "GET /workers",
        "GET /workers/{name}",
        "GET /workflow-counts",
        "GET /workflows",
        "GET /workflows/{id}",
        "PATCH /queues/{id}/actions/{action}",
        "PATCH /queues/{id}/jobs/{jobId}/actions/{action}",
        "PATCH /workers/{name}/actions/{action}",
        "PATCH /workers/{name}/config/concurrency/{number}",
        "PATCH /workflows/{id}/actions/{action}",
      ],
    )
  })

  /** A concrete request per operation, and the one that must miss. */
  function concrete(op: Operation, f: { queueId: string }): { hit: string; miss: string } {
    const q = enc(f.queueId)
    switch (op.operationId) {
      case "getHealth":
        return { hit: "/health", miss: "/health" }
      case "listWorkers":
        return { hit: "/workers", miss: "/workers" }
      case "getWorker":
        return { hit: "/workers/c-w", miss: "/workers/none" }
      case "workerAction":
        return { hit: "/workers/c-w/actions/{action}", miss: "/workers/none/actions/pause" }
      case "setWorkerConcurrency":
        return { hit: "/workers/c-w/config/concurrency/3", miss: "/workers/none/config/concurrency/3" }
      case "listQueues":
        return { hit: "/queues", miss: "/queues" }
      case "queueAction":
        return { hit: `/queues/${q}/actions/{action}`, miss: "/queues/none/actions/pause" }
      case "listJobs":
        return { hit: `/queues/${q}/jobs?state=completed`, miss: "/queues/none/jobs?state=pending" }
      case "getJob":
        return { hit: `/queues/${q}/jobs/waiting`, miss: `/queues/${q}/jobs/none` }
      case "jobAction":
        return { hit: `/queues/${q}/jobs/cancel-me/actions/{action}`, miss: `/queues/${q}/jobs/none/actions/cancel` }
      case "listWorkflows":
        return { hit: "/workflows", miss: "/workflows?state=bogus" }
      case "countWorkflows":
        return { hit: "/workflow-counts", miss: "/workflow-counts" }
      case "getWorkflow":
        return { hit: "/workflows/c-wf", miss: "/workflows/none" }
      case "workflowAction":
        return { hit: "/workflows/c-wf/actions/{action}", miss: "/workflows/none/actions/cancel" }
      default:
        throw new Error(`no fixture for ${op.operationId}`)
    }
  }

  test("every operation answers with a declared status, JSON errors, and the instance header", async () => {
    const f = await fixture()
    setInstanceId("pod-contract")
    for (const op of ops) {
      const { hit, miss } = concrete(op, f)
      const actions = op.actions ?? [""]
      for (const action of actions) {
        const res = await call(op.method, hit.replace("{action}", action))
        assert.ok(op.statuses.includes(String(res.status)), `${op.method} ${hit} ${action}: ${res.status} not in [${op.statuses}]`)
        assert.equal(res.headers.get(instanceHeader), "pod-contract", `${op.operationId} header`)
        const text = await res.text()
        if (res.status >= 400) assert.ok("error" in JSON.parse(text), `${op.operationId} ${res.status} error body`)
        if (res.status === 200 && text !== "") assert.equal(res.headers.get("content-type"), "application/json")
        if (res.status === 202 || (res.status === 200 && op.operationId === "workerAction")) assert.equal(text, "")
        // a worker that was paused or stopped by a previous action must not hide the next one
        if (op.operationId === "workerAction") await call("PATCH", "/workers/c-w/actions/" + (action === "stop" ? "start" : "resume"))
      }
      const res = await call(op.method, miss)
      assert.ok(op.statuses.includes(String(res.status)), `${op.method} ${miss}: ${res.status} not in [${op.statuses}]`)
      assert.equal(res.headers.get(instanceHeader), "pod-contract")
      await res.arrayBuffer()
    }
  })

  test("an unknown action is the declared 400 on every action route; a known one is never", async () => {
    const f = await fixture()
    for (const op of ops.filter((o) => o.actions)) {
      const { hit } = concrete(op, f)
      const bad = await call(op.method, hit.replace("{action}", "bogus"))
      assert.equal(bad.status, 400, `${op.operationId}`)
      assert.ok(op.statuses.includes("400"))
      assert.deepEqual(await bad.json(), { error: "unknown action" })
    }
  })

  test("wrong methods are 405 and name exactly the spec's methods for the path (HEAD with GET)", async () => {
    const f = await fixture()
    const byPath = new Map<string, string[]>()
    for (const op of ops) byPath.set(op.path, [...(byPath.get(op.path) ?? []), op.method])
    for (const op of ops) {
      const { hit } = concrete(op, f)
      const url = hit.replace("{action}", op.actions?.[0] ?? "")
      const allowed = byPath.get(op.path)!
      const expected = [...allowed, ...(allowed.includes("GET") ? ["HEAD"] : [])].sort()
      for (const method of ["POST", "PUT", "DELETE"]) {
        const res = await call(method, url)
        assert.equal(res.status, 405, `${method} ${url}`)
        assert.deepEqual(res.headers.get("allow")!.split(", ").sort(), expected, `${method} ${url} Allow`)
        assert.match(res.headers.get("content-type") ?? "", /^text\/plain/)
        assert.ok(res.headers.has(instanceHeader))
        await res.arrayBuffer()
      }
    }
  })

  test("an unknown path is a plain-text 404 with the instance header", async () => {
    for (const p of ["/", "/nope", "/workers/a/b/c/d/e", "/queues/", "/workflows/x/y"]) {
      const res = await call("GET", p)
      assert.equal(res.status, 404, p)
      assert.match(res.headers.get("content-type") ?? "", /^text\/plain/, p)
      assert.ok(res.headers.has(instanceHeader), p)
      await res.arrayBuffer()
    }
  })
})

describe("openapi.yaml response schemas", () => {
  const keysOf = (v: unknown): string[] => Object.keys(v as object)
  const within = (got: unknown, s: Schema, label: string): void => {
    const keys = keysOf(got)
    for (const k of keys) assert.ok(s.properties.includes(k), `${label}: stray field ${k}`)
    for (const r of s.required) assert.ok(keys.includes(r), `${label}: missing required ${r}`)
  }

  test("the spec reader finds the schemas it checks against", () => {
    assert.deepEqual(schema("WorkerSummary").required, ["name", "status", "concurrency", "num_processing", "num_pending", "num_idle_workers"])
    assert.deepEqual(schema("Job").required, ["id", "state", "payload", "attempts"])
    assert.ok(schema("Job").properties.includes("result_size") && schema("Job").properties.includes("errors"))
    assert.deepEqual(schema("WorkerDetails", 10).required, ["metrics"])
    assert.ok(schema("WorkerDetails", 10).properties.includes("sources"))
    assert.deepEqual(schema("WorkflowRecord").required, ["id", "state", "created_at", "undo_on_cancel", "tasks"])
    assert.deepEqual(schema("TaskRecord").required, ["name", "state", "queue_id", "job_id"])
    assert.ok(schema("QueueSummary").properties.includes("paused_at"))
  })

  test("WorkerSummary and WorkerDetails", async () => {
    await fixture()
    const summary = schema("WorkerSummary")
    const list = (await (await call("GET", "/workers")).json()) as unknown[]
    assert.equal(list.length, 1)
    within(list[0], summary, "WorkerSummary")

    const details = schema("WorkerDetails", 10)
    const one = (await (await call("GET", "/workers/c-w")).json()) as Record<string, unknown>
    const allowed = new Set([...summary.properties, ...details.properties])
    for (const k of keysOf(one)) assert.ok(allowed.has(k), `WorkerDetails: stray field ${k}`)
    for (const r of [...summary.required, ...details.required]) assert.ok(r in one, `WorkerDetails: missing ${r}`)
    const metrics = one.metrics as Record<string, number>
    assert.deepEqual(keysOf(metrics).sort(), ["completed", "failed", "successful"])
    for (const s of one.sources as unknown[]) within(s, schema("WorkerSource"), "WorkerSource")
    assert.ok(["priority", "round_robin", "max_len", "min_len"].includes(one.strategy as string))
    const sources = (one.sources as Array<{ kind: string }>).map((s) => s.kind)
    assert.deepEqual(sources, ["queue"])
  })

  test("QueueSummary: counts and totals, or an error, never both", async () => {
    const f = await fixture()
    const sum = schema("QueueSummary")
    const list = (await (await call("GET", "/queues")).json()) as Array<Record<string, unknown>>
    assert.equal(list.length, 1)
    within(list[0], sum, "QueueSummary")
    assert.ok("counts" in list[0]! && "totals" in list[0]! && !("error" in list[0]!))
    assert.equal(list[0]!.id, f.queueId)
    const counts = schema("QueueSummary") // counts/totals members
    assert.ok(counts.properties.includes("paused_at"))
    queueRegistry.set("custom:err", {
      queueId: () => "custom:err",
      queueStats: async () => {
        throw new Error("down")
      },
      jobs: async () => [],
    })
    const withErr = (await (await call("GET", "/queues")).json()) as Array<Record<string, unknown>>
    const broken = withErr.find((e) => e.id === "custom:err")!
    assert.deepEqual(keysOf(broken).sort(), ["error", "id"])
  })

  test("Job on a list page and on the one-job route; JobError", async () => {
    const f = await fixture()
    const job = schema("Job")
    const page = (await (await call("GET", `/queues/${enc(f.queueId)}/jobs?state=pending`)).json()) as unknown[]
    assert.ok(page.length >= 2)
    for (const j of page) within(j, job, "Job (pending page)")
    const ended = (await (await call("GET", `/queues/${enc(f.queueId)}/jobs?state=completed`)).json()) as Array<Record<string, unknown>>
    assert.equal(ended.length, 1)
    within(ended[0], job, "Job (completed page)")
    assert.ok("result_size" in ended[0]! && !("result" in ended[0]!), "list pages: result_size, never result")
    const one = (await (await call("GET", `/queues/${enc(f.queueId)}/jobs/ended`)).json()) as Record<string, unknown>
    within(one, job, "Job (one)")
    assert.ok("result" in one && !("result_size" in one), "one-job read: result, never result_size")
    queueRegistry.set("custom:errs", {
      queueId: () => "custom:errs",
      queueStats: async () => ({ counts: { pending: 0, processing: 0, completed: 0, failed: 0 }, totals: { submitted: 0, completed: 0, failed: 0 }, paused: false }),
      jobs: async () => [{ id: "x", state: "failed", payload: null, attempts: 1, errors: [{ attempt: 1, at: 5, error: "boom" }] }],
    })
    const failed = (await (await call("GET", "/queues/custom:errs/jobs?state=failed")).json()) as Array<{ errors: unknown[] }>
    within(failed[0]!.errors[0], schema("JobError"), "JobError")
  })

  test("WorkflowRecord, TaskRecord, WorkflowStoreCounts", async () => {
    await fixture()
    const rec = (await (await call("GET", "/workflows/c-wf")).json()) as { tasks: unknown[] }
    within(rec, schema("WorkflowRecord"), "WorkflowRecord")
    for (const t of rec.tasks) within(t, schema("TaskRecord"), "TaskRecord")
    const list = (await (await call("GET", "/workflows")).json()) as unknown[]
    assert.equal(list.length, 1)
    within(list[0], schema("WorkflowRecord"), "WorkflowRecord (list)")
    const counts = (await (await call("GET", "/workflow-counts")).json()) as unknown[]
    assert.equal(counts.length, 1)
    within(counts[0], schema("WorkflowStoreCounts"), "WorkflowStoreCounts")
    const states = (counts[0] as { counts: Record<string, number> }).counts
    const stateEnum = /WorkflowState:[\s\S]*?enum: \[(.*)\]/.exec(specText)![1]!.split(",").map((s) => s.trim())
    assert.deepEqual(Object.keys(states).sort(), [...stateEnum].sort(), "every state of this version is present")
  })

  test("Error is {error: string} on every 4xx/5xx the routes can send", async () => {
    await fixture()
    const errSchema = schema("Error")
    for (const p of ["/workers/none", "/queues/none/jobs?state=pending", "/workflows/none", "/workflows?state=x", "/workers/%zz"]) {
      const res = await call("GET", p)
      assert.ok(res.status >= 400)
      const body = (await res.json()) as Record<string, unknown>
      within(body, errSchema, p)
      assert.equal(typeof body.error, "string")
    }
  })

  test("the job-state, query and enum limits the spec declares are the ones enforced", async () => {
    const f = await fixture()
    const states = /JobState:[\s\S]*?enum: \[(.*)\]/.exec(specText)![1]!.split(",").map((s) => s.trim())
    for (const s of states) assert.equal((await call("GET", `/queues/${enc(f.queueId)}/jobs?state=${s}`)).status, 200, s)
    assert.equal((await call("GET", `/queues/${enc(f.queueId)}/jobs?state=waiting`)).status, 400)
    assert.equal((await call("GET", `/queues/${enc(f.queueId)}/jobs?state=pending&limit=1000`)).status, 200)
    assert.equal((await call("GET", `/queues/${enc(f.queueId)}/jobs?state=pending&limit=1001`)).status, 400)
    assert.equal((await call("GET", "/workflows?offset=10000")).status, 200)
    assert.equal((await call("GET", "/workflows?offset=10001")).status, 400)
    assert.match(specText, /maximum: 1000/)
    assert.match(specText, /maximum: 10000/)
  })
})
