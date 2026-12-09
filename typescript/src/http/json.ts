import { getInstanceId } from "../inspection/instance.ts"
import type { JobRecord, QueueStats } from "../inspection/types.ts"
import type { TaskRecord, WorkflowRecord } from "../workflow/types.ts"

/** Response header that carries the answering process's instance id. */
export const instanceHeader = "X-Varmq-Instance"

function headerValue(v: string): string {
  let out = ""
  for (const c of v) {
    if (c >= " " && c <= "~") out += c
    else {
      try {
        out += encodeURIComponent(c)
      } catch {
        out += "?" // a lone surrogate
      }
    }
  }
  return out
}

function build(status: number, body: string | null, contentType: string | null, extra?: Record<string, string>): Response {
  const headers = new Headers(extra)
  headers.set(instanceHeader, headerValue(getInstanceId()))
  if (contentType) headers.set("Content-Type", contentType)
  return new Response(body, { status, headers })
}

// Encoded before the status is chosen: a value that cannot encode (a BigInt payload) becomes a 500.
export function jsonResponse(status: number, data: unknown): Response {
  let body: string
  try {
    body = JSON.stringify(data)
  } catch {
    status = 500
    body = '{"error":"encode response"}'
  }
  return build(status, body + "\n", "application/json")
}

export function errorResponse(status: number, message: string): Response {
  return jsonResponse(status, { error: message })
}

export function emptyResponse(status: number): Response {
  return build(status, null, null)
}

// The router's own replies (unknown path or method): plain text like Go's ServeMux.
export function plainResponse(status: number, text: string, extra?: Record<string, string>): Response {
  return build(status, text + "\n", "text/plain; charset=utf-8", { "X-Content-Type-Options": "nosniff", ...extra })
}

export function withoutBody(res: Response): Response {
  return new Response(null, { status: res.status, headers: res.headers })
}

export function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  if (e === undefined || e === null) return "unknown error"
  try {
    return String(e)
  } catch {
    return "unknown error"
  }
}

export function hasError(e: unknown, cls: abstract new (...args: never[]) => Error): boolean {
  for (let depth = 0; depth < 16 && e !== undefined && e !== null; depth++) {
    if (e instanceof cls) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}

export function findError<E extends Error>(e: unknown, cls: abstract new (...args: never[]) => E): E | undefined {
  for (let depth = 0; depth < 16 && e !== undefined && e !== null; depth++) {
    if (e instanceof cls) return e
    e = (e as { cause?: unknown }).cause
  }
  return undefined
}

function jsonBytes(v: unknown): number | undefined {
  try {
    const s = JSON.stringify(v)
    return s === undefined ? undefined : new TextEncoder().encode(s).length
  } catch {
    return undefined
  }
}

// `list` pages carry result_size and never the result (up to 1000 results of 64 KiB). The one-job
// route carries the result and never the size. `hide` sends payload null and no result.
export function jobWire(r: JobRecord, mode: "list" | "one", hide: boolean): Record<string, unknown> {
  const o: Record<string, unknown> = { id: r.id, state: r.state, payload: hide || r.payload === undefined ? null : r.payload }
  if (r.enqueuedAt) o.enqueued_at = r.enqueuedAt
  if (r.startedAt) o.started_at = r.startedAt
  if (r.finishedAt) o.finished_at = r.finishedAt
  o.attempts = r.attempts ?? 0
  if (r.errors && r.errors.length > 0) o.errors = r.errors.map((e) => ({ attempt: e.attempt, at: e.at, error: e.error }))
  if (mode === "list") {
    // a storage may fill the size without the result: it stays
    const size = r.result !== undefined ? (jsonBytes(r.result) ?? r.resultSize) : r.resultSize
    if (size) o.result_size = size
  } else if (!hide && r.result !== undefined) {
    o.result = r.result
  }
  return o
}

export function queueWire(id: string, stats: QueueStats | { error: string }): Record<string, unknown> {
  if ("error" in stats) return { id, error: stats.error }
  const o: Record<string, unknown> = {
    id,
    counts: {
      pending: stats.counts.pending,
      processing: stats.counts.processing,
      completed: stats.counts.completed,
      failed: stats.counts.failed,
    },
    totals: { submitted: stats.totals.submitted, completed: stats.totals.completed, failed: stats.totals.failed },
    paused: stats.paused === true,
  }
  if (stats.pausedAt) o.paused_at = stats.pausedAt
  return o
}

function taskWire(t: TaskRecord): Record<string, unknown> {
  const o: Record<string, unknown> = { name: t.name, state: t.state }
  if (t.deps && t.deps.length > 0) o.deps = [...t.deps]
  o.queue_id = t.queueId
  o.job_id = t.jobId
  if (t.always) o.always = true
  if (t.reason) o.reason = t.reason
  if (t.resultSize) o.result_size = t.resultSize
  if (t.enqueuedAt) o.enqueued_at = t.enqueuedAt
  if (t.startedAt) o.started_at = t.startedAt
  if (t.finishedAt) o.finished_at = t.finishedAt
  if (t.undo) o.undo = taskWire(t.undo)
  return o
}

export function workflowWire(r: WorkflowRecord): Record<string, unknown> {
  const o: Record<string, unknown> = { id: r.id, state: r.state, created_at: r.createdAt }
  if (r.finishedAt) o.finished_at = r.finishedAt
  o.undo_on_cancel = r.undoOnCancel === true
  o.tasks = (r.tasks ?? []).map(taskWire)
  return o
}
