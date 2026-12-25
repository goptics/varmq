import { createHash } from "node:crypto"
import { hostname } from "node:os"
import {
  CancelUnsupportedError,
  JobAlreadyClosedError,
  JobEndedError,
  JobNotFoundError,
  PauseUnsupportedError,
  WorkerStateError,
  WorkflowNotFoundError,
} from "../errors.ts"
import { pauseQueue, resumeQueue } from "../queue-pause.ts"
import { queueRegistry, workerRegistry, listWorkflowStores } from "../inspection/registry.ts"
import type { RegisteredWorker } from "../inspection/registry.ts"
import type { JobReader, JobRecord, QueueInspector } from "../inspection/types.ts"
import type { JobCanceller } from "../storage/contract-types.ts"
import { MemoryWorkflowStore } from "../workflow/memory-store.ts"
import { pokeLocal } from "../workflow/registry.ts"
import type { HostLocal, WorkflowCounter, WorkflowInspector, WorkflowKey, WorkflowKeyLister, WorkflowStore } from "../workflow/store.ts"
import type { WorkflowRecord, WorkflowState } from "../workflow/types.ts"
import { validWorkflowId } from "../workflow/workflow.ts"
import {
  emptyResponse,
  errMessage,
  errorResponse,
  findError,
  hasError,
  jobWire,
  jsonResponse,
  queueWire,
  workflowWire,
} from "./json.ts"

/** Default and largest page size of GET /queues/{id}/jobs and /workflows. */
const defaultJobsLimit = 50
const maxJobsLimit = 1000
/** Caps GET /workflows' offset: every store pages offset+limit records. */
const maxWorkflowsOffset = 10000

export interface Ctx {
  request: Request
  url: URL
  params: Record<string, string>
  /** Job routes answer payload null and no result, whatever the path. */
  noPayloads: boolean
}

type Handler = (c: Ctx) => Promise<Response> | Response

export interface Route {
  method: "GET" | "PATCH"
  /** Path segments; ":x" is a parameter. */
  segments: string[]
  handle: Handler
}

const route = (method: Route["method"], path: string, handle: Handler): Route => ({
  method,
  segments: path.split("/").slice(1),
  handle,
})

// Like Go's strconv.Atoi: an optional sign and digits within int64; null otherwise.
function atoi(s: string): number | null {
  if (!/^[+-]?\d+$/.test(s)) return null
  const n = BigInt(s)
  if (n > 9223372036854775807n || n < -9223372036854775808n) return null
  return Number(n)
}

function queryInt(s: string | null, def: number): number | null {
  if (s === null || s === "") return def
  return atoi(s)
}

const jobStates = ["pending", "processing", "completed", "failed", "cancelled"]
const workflowStates: WorkflowState[] = ["running", "completed", "failed", "compensating", "compensated", "compensation_failed", "cancelled"]

function lookupWorker(name: string): RegisteredWorker | undefined {
  const w = workerRegistry.get(name) as unknown
  return typeof w === "object" && w !== null ? (w as RegisteredWorker) : undefined
}

function summarizeWorker(w: RegisteredWorker): Record<string, unknown> {
  return {
    name: w.name,
    status: w.status,
    concurrency: w.numConcurrency,
    num_processing: w.numProcessing,
    num_pending: w.numPending ?? 0,
    num_idle_workers: w.numIdleWorkers,
    queue_ids: w.listedQueueIds?.() ?? [],
  }
}

const workerNotFound = (): Response => errorResponse(404, "worker not found")

// Worker states that are the caller's conflict (409); every other failure is 500.
function actionError(e: unknown): Response {
  const state = findError(e, WorkerStateError)
  if (state && (state.code === "running" || state.code === "not-running" || state.code === "same-concurrency")) {
    return errorResponse(409, errMessage(e))
  }
  return errorResponse(500, errMessage(e))
}

function listWorkers(): Response {
  const out: Array<Record<string, unknown>> = []
  for (const w of [...workerRegistry.values()] as unknown[]) {
    if (typeof w === "object" && w !== null) out.push(summarizeWorker(w as RegisteredWorker))
  }
  return jsonResponse(200, out)
}

function getWorker(c: Ctx): Response {
  const w = lookupWorker(c.params.name!)
  if (!w) return workerNotFound()
  const details: Record<string, unknown> = summarizeWorker(w)
  if (typeof w.strategyName === "function" && typeof w.boundSources === "function") {
    details.strategy = w.strategyName()
    details.sources = w.boundSources().map((s) => {
      const o: Record<string, unknown> = { queue_id: s.queueId, kind: s.kind }
      if (s.priority !== undefined) o.priority = s.priority
      return o
    })
  } else {
    details.sources = []
  }
  details.metrics = { completed: w.metrics.completed, successful: w.metrics.successful, failed: w.metrics.failed }
  return jsonResponse(200, details)
}

const workerActions = ["pause", "restart", "resume", "start", "stop"] as const

async function workerAction(c: Ctx): Promise<Response> {
  const w = lookupWorker(c.params.name!)
  if (!w) return workerNotFound()
  const action = c.params.action!
  if (!(workerActions as readonly string[]).includes(action)) return errorResponse(400, "unknown action")
  const fn = w[action as (typeof workerActions)[number]]
  if (typeof fn !== "function") return errorResponse(500, `worker cannot ${action}`)
  try {
    await fn.call(w)
  } catch (e) {
    return actionError(e)
  }
  return emptyResponse(200)
}

async function workerConcurrency(c: Ctx): Promise<Response> {
  const w = lookupWorker(c.params.name!)
  if (!w) return workerNotFound()
  const n = atoi(c.params.number!)
  if (n === null) return errorResponse(400, "invalid concurrency value")
  if (typeof w.tunePool !== "function") return errorResponse(500, "worker cannot tune its concurrency")
  try {
    w.tunePool(n)
  } catch (e) {
    return actionError(e)
  }
  return emptyResponse(200)
}

async function summarize(id: string, qi: QueueInspector, signal: AbortSignal): Promise<Record<string, unknown>> {
  try {
    return queueWire(id, await qi.queueStats(signal))
  } catch (e) {
    return queueWire(id, { error: errMessage(e) })
  }
}

async function listQueues(c: Ctx): Promise<Response> {
  const ids = [...queueRegistry.keys()].sort()
  const queues: Array<Record<string, unknown>> = []
  for (const id of ids) {
    const qi = queueRegistry.get(id)
    if (qi) queues.push(await summarize(id, qi, c.request.signal))
  }
  return jsonResponse(200, queues)
}

const queueNotFound = (): Response => errorResponse(404, "queue not found")

async function queueAction(c: Ctx): Promise<Response> {
  const id = c.params.id!
  const qi = queueRegistry.get(id)
  if (!qi) return queueNotFound()
  const action = c.params.action
  if (action !== "pause" && action !== "resume") return errorResponse(400, "unknown action")
  try {
    await (action === "pause" ? pauseQueue(qi) : resumeQueue(qi))
  } catch (e) {
    return hasError(e, PauseUnsupportedError) ? errorResponse(501, errMessage(e)) : errorResponse(503, errMessage(e))
  }
  return jsonResponse(200, await summarize(id, qi, c.request.signal))
}

async function listJobs(c: Ctx): Promise<Response> {
  const qi = queueRegistry.get(c.params.id!)
  if (!qi) return queueNotFound()
  const q = c.url.searchParams
  const state = q.get("state") ?? ""
  if (!jobStates.includes(state)) return errorResponse(400, "state must be pending, processing, completed, failed or cancelled")
  const offset = queryInt(q.get("offset"), 0)
  if (offset === null || offset < 0) return errorResponse(400, "invalid offset")
  const limit = queryInt(q.get("limit"), defaultJobsLimit)
  if (limit === null || limit < 1 || limit > maxJobsLimit) return errorResponse(400, "invalid limit")

  const signal = c.request.signal
  let jobs: JobRecord[] | null | undefined
  try {
    jobs = await qi.jobs(state as JobRecord["state"], offset, limit, signal)
  } catch (e) {
    let older = false
    if (state === "cancelled") {
      // Storage older than openapi 1.4.0 rejects the state: an empty page, if it still answers a failed page.
      try {
        await qi.jobs("failed", 0, 1, signal)
        older = true
      } catch {
        // really down
      }
    }
    if (!older) return errorResponse(500, errMessage(e))
    jobs = null
  }
  return jsonResponse(200, (jobs ?? []).map((r) => jobWire(r, "list", c.noPayloads)))
}

async function getJob(c: Ctx): Promise<Response> {
  const qi = queueRegistry.get(c.params.id!)
  if (!qi) return queueNotFound()
  const jr = qi as Partial<JobReader>
  if (typeof jr.job !== "function") return errorResponse(501, "storage can't read a job by id")
  let rec: JobRecord
  try {
    rec = await jr.job(c.params.jobId!, c.request.signal)
  } catch (e) {
    return hasError(e, JobNotFoundError) ? errorResponse(404, "job not found") : errorResponse(500, errMessage(e))
  }
  return jsonResponse(200, jobWire(rec, "one", c.noPayloads))
}

async function jobAction(c: Ctx): Promise<Response> {
  const qi = queueRegistry.get(c.params.id!)
  if (!qi) return queueNotFound()
  if (c.params.action !== "cancel") return errorResponse(400, "unknown action")
  const jc = qi as Partial<JobCanceller>
  if (typeof jc.cancelJob !== "function") return errorResponse(501, new CancelUnsupportedError().message)
  try {
    await jc.cancelJob(c.params.jobId!)
  } catch (e) {
    if (hasError(e, JobNotFoundError)) return errorResponse(404, "job not found")
    if (hasError(e, JobEndedError) || hasError(e, JobAlreadyClosedError)) return errorResponse(409, errMessage(e))
    return errorResponse(503, errMessage(e))
  }
  return emptyResponse(202)
}

class WorkflowAmbiguousError extends Error {
  constructor() {
    super("workflow id in several stores")
  }
}

function workflowError(e: unknown): Response {
  if (hasError(e, WorkflowNotFoundError)) return errorResponse(404, "workflow not found")
  if (e instanceof WorkflowAmbiguousError) return errorResponse(409, e.message)
  return errorResponse(503, errMessage(e))
}

// Not found when no store holds `id` or `id` is no workflow id (no store is asked: that keeps
// "index" from reaching a store). Ambiguous when several do; else the store error when a store failed and none hit.
async function findWorkflow(id: string, signal: AbortSignal): Promise<{ store: WorkflowStore; rec: WorkflowRecord }> {
  if (!validWorkflowId(id)) throw new WorkflowNotFoundError()
  let found: { store: WorkflowStore; rec: WorkflowRecord } | undefined
  let miss: unknown = new WorkflowNotFoundError()
  for (const store of listWorkflowStores()) {
    let rec: WorkflowRecord
    try {
      rec = await store.record(id, signal)
    } catch (e) {
      if (!hasError(e, WorkflowNotFoundError)) miss = e
      continue
    }
    if (found) throw new WorkflowAmbiguousError()
    found = { store, rec }
  }
  if (!found) throw miss
  return found
}

interface Listed {
  key: WorkflowKey
  store: WorkflowStore
  si: number
  rec?: WorkflowRecord
}

const isInspector = (s: WorkflowStore): s is WorkflowStore & WorkflowInspector => typeof (s as Partial<WorkflowInspector>).workflows === "function"

async function listFrom(store: WorkflowStore & WorkflowInspector, si: number, state: WorkflowState | "", n: number): Promise<Listed[]> {
  const kl = store as Partial<WorkflowKeyLister>
  if (typeof kl.workflowKeys === "function") {
    return (await kl.workflowKeys(state, 0, n)).map((key) => ({ key, store, si }))
  }
  return (await store.workflows(state, 0, n)).map((rec) => ({ key: { id: rec.id, createdAt: rec.createdAt }, store, si, rec }))
}

const compareKeys = (a: Listed, b: Listed): number =>
  b.key.createdAt - a.key.createdAt || (a.key.id < b.key.id ? -1 : a.key.id > b.key.id ? 1 : 0)

async function listWorkflows(c: Ctx): Promise<Response> {
  const q = c.url.searchParams
  const state = (q.get("state") ?? "") as WorkflowState | ""
  if (state !== "" && !workflowStates.includes(state)) return errorResponse(400, "unknown state")
  const offset = queryInt(q.get("offset"), 0)
  if (offset === null || offset < 0 || offset > maxWorkflowsOffset) return errorResponse(400, "invalid offset")
  const limit = queryInt(q.get("limit"), defaultJobsLimit)
  if (limit === null || limit < 1 || limit > maxJobsLimit) return errorResponse(400, "invalid limit")
  const signal = c.request.signal

  // each store may hold the whole page, so every one gives offset+limit
  const want = offset + limit
  let page: WorkflowRecord[] = []
  for (let attempt = 0; ; attempt++) {
    let all: Listed[] = []
    let failed: unknown
    const down: boolean[] = [] // per store: its listing or a read failed
    const n: number[] = []
    let ndown = 0
    for (const store of listWorkflowStores()) {
      if (!isInspector(store)) continue
      const si = down.length
      down.push(false)
      let got: Listed[]
      try {
        got = await listFrom(store, si, state, want)
      } catch (e) {
        n.push(0)
        failed = e
        down[si] = true
        ndown++
        continue
      }
      n.push(got.length)
      all = all.concat(got)
    }
    if (ndown > 0 && ndown === down.length) return errorResponse(503, errMessage(failed))

    // O(stores x (offset+limit)) keys per call.
    all.sort(compareKeys)

    // Walk the whole merge, not all[offset:want]: a swept entry frees its slot for the next one, and a store
    // whose read fails restarts the walk without it, so the page is the other stores' merge. Read records
    // stay in `all`: a restart rereads only swept entries. A store that listed a full `want` may hold unlisted
    // entries that sort before the next one: a sweep there lists again (twice at most), then the page stops at
    // that store's last listed entry, short but in order.
    page = []
    let relist = false
    let stop = all.length
    for (let i = 0, skip = offset; i < stop && page.length < limit; i++) {
      const l = all[i]!
      if (down[l.si]) continue
      if (skip > 0) {
        skip--
        continue
      }
      if (!l.rec) {
        let rec: WorkflowRecord | undefined
        let err: unknown
        try {
          rec = await l.store.record(l.key.id, signal)
          if (rec.createdAt > l.key.createdAt) err = new WorkflowNotFoundError() // id reused since the listing: not this key's workflow
        } catch (e) {
          err = e
        }
        if (err !== undefined && hasError(err, WorkflowNotFoundError)) {
          // swept since the listing
          if (n[l.si]! < want) continue
          relist = attempt < 2
          if (relist) break
          for (let j = all.length - 1; j >= i; j--) {
            if (all[j]!.si === l.si) {
              stop = Math.min(stop, j + 1)
              break
            }
          }
          continue
        }
        if (err !== undefined) {
          // the store failed since the listing
          failed = err
          down[l.si] = true
          ndown++
          i = -1
          skip = offset
          page = []
          stop = all.length
          continue
        }
        l.rec = rec
      }
      page.push(l.rec!)
    }

    if (ndown > 0 && ndown === down.length) return errorResponse(503, errMessage(failed))
    if (!relist) break
  }
  return jsonResponse(200, page.map(workflowWire))
}

async function getWorkflow(c: Ctx): Promise<Response> {
  try {
    return jsonResponse(200, workflowWire((await findWorkflow(c.params.id!, c.request.signal)).rec))
  } catch (e) {
    return workflowError(e)
  }
}

function undoQueueIds(r: WorkflowRecord): string[] {
  const ids = new Set<string>()
  for (const t of r.tasks) if (t.undo) ids.add(t.undo.queueId)
  return [...ids]
}

async function workflowAction(c: Ctx): Promise<Response> {
  if (c.params.action !== "cancel") return errorResponse(400, "unknown action")
  // absent: the workflow's own undoOnCancel. REST may only narrow: undo=true would run undos the producer turned off.
  let undo: boolean | undefined
  switch (c.url.searchParams.get("undo") ?? "") {
    case "":
      break
    case "false":
      undo = false
      break
    default:
      return errorResponse(400, "invalid undo")
  }
  const id = c.params.id!
  const signal = c.request.signal
  try {
    const { store } = await findWorkflow(id, signal)
    await store.cancel(id, undo, signal)
    const rec = await store.record(id, signal)
    pokeLocal(undoQueueIds(rec)) // wake local undo consumers
    return jsonResponse(200, workflowWire(rec))
  } catch (e) {
    return workflowError(e)
  }
}

const hashOf = (scope: string): string => createHash("sha256").update(scope).digest("hex").slice(0, 12)

interface StoreCounts {
  store?: string
  shared: boolean
  counts?: Record<string, number>
}

// One entry per durable store and one for the process's in-memory stores together. A store whose
// count fails keeps its entry with no counts (a client shows none, not a low total); 503 only when
// no store counted and one failed.
async function workflowCounts(c: Ctx): Promise<Response> {
  const out: StoreCounts[] = []
  let mem: Record<string, number> | undefined
  let failed = false
  let ok = false
  const zero = (): Record<string, number> => Object.fromEntries(workflowStates.map((s) => [s, 0]))

  for (const ws of listWorkflowStores()) {
    if (!isInspector(ws)) continue
    const inMem = ws instanceof MemoryWorkflowStore
    let scope = ws.scopeId()
    if (typeof (ws as Partial<HostLocal>).hostLocal === "function") scope = hostname() + "\x00" + scope // same path on two hosts: two stores
    const e: StoreCounts = { store: hashOf(scope), shared: true }

    const wc = ws as Partial<WorkflowCounter>
    if (typeof wc.workflowCounts !== "function") {
      ok = true
      out.push(e)
      continue
    }
    let by: Partial<Record<WorkflowState, number>>
    try {
      by = await wc.workflowCounts()
    } catch {
      failed = true // error text dropped: may hold address, keys
      if (!inMem) out.push(e) // the memory store never errors, so it gets no entry
      continue
    }
    ok = true

    e.counts = zero()
    if (inMem) {
      mem ??= zero()
      e.counts = mem
    }
    for (const st of workflowStates) e.counts[st]! += by[st] ?? 0 // known states only
    if (!inMem) out.push(e)
  }

  if (failed && !ok) return errorResponse(503, "workflow counts unavailable")
  if (mem) out.push({ shared: false, counts: mem })
  out.sort((a, b) => ((a.store ?? "") < (b.store ?? "") ? -1 : (a.store ?? "") > (b.store ?? "") ? 1 : 0))
  return jsonResponse(200, out)
}

/** The route table of spec/openapi.yaml. */
export const routes: Route[] = [
  route("GET", "/health", () => jsonResponse(200, { status: "ok" })),
  route("GET", "/workers", listWorkers),
  route("GET", "/workers/:name", getWorker),
  route("PATCH", "/workers/:name/actions/:action", workerAction),
  route("PATCH", "/workers/:name/config/concurrency/:number", workerConcurrency),
  route("GET", "/queues", listQueues),
  route("GET", "/queues/:id/jobs", listJobs),
  route("GET", "/queues/:id/jobs/:jobId", getJob),
  route("PATCH", "/queues/:id/jobs/:jobId/actions/:action", jobAction),
  route("PATCH", "/queues/:id/actions/:action", queueAction),
  route("GET", "/workflows", listWorkflows),
  route("GET", "/workflows/:id", getWorkflow),
  route("GET", "/workflow-counts", workflowCounts),
  route("PATCH", "/workflows/:id/actions/:action", workflowAction),
]
