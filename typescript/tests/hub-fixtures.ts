import { afterEach, beforeEach } from "node:test"
import { randomBytes } from "node:crypto"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { HubClient } from "../src/hub/index.ts"
import type { HubClock, HubOptions } from "../src/hub/index.ts"
import { getInstanceId, setInstanceId, workerRegistry } from "../src/inspection/index.ts"
import { clearMemWorkflowStores, queueRegistry } from "../src/inspection/registry.ts"
import type { JobRecord, QueueInspector, QueueStats } from "../src/inspection/index.ts"
import { setServed } from "../src/inspection/memory.ts"
import { Deferred } from "./helpers.ts"

/** An unbounded async queue, the fake hub's stand-in for a Go channel. next() fails after ms. */
export class Chan<T> {
  readonly #items: T[] = []
  readonly #waiters: Array<(v: T) => void> = []
  constructor(private readonly cap = 4096) {}

  push(v: T): void {
    const w = this.#waiters.shift()
    if (w) w(v)
    else if (this.#items.length < this.cap) this.#items.push(v)
  }

  get length(): number {
    return this.#items.length
  }

  shift(): T | undefined {
    return this.#items.shift()
  }

  drain(): T[] {
    return this.#items.splice(0)
  }

  next(ms = 3000): Promise<T> {
    const v = this.#items.shift()
    if (v !== undefined) return Promise.resolve(v)
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.splice(this.#waiters.indexOf(w), 1)
        reject(new Error("timed out waiting on a channel"))
      }, ms)
      const w = (x: T): void => {
        clearTimeout(timer)
        resolve(x)
      }
      this.#waiters.push(w)
    })
  }
}

/** A hello whose session the fake hub fills in per stream. */
export const hubHello = (ms: number): string => `{"type":"hello","protocol":1,"heartbeat_ms":${ms},"session":"$SESSION"}`

/** A new session secret: 22 bytes of [A-Za-z0-9_-]. */
export const newSession = (): string => randomBytes(16).toString("base64url")

export class HubStream {
  closed = false
  constructor(
    readonly query: URLSearchParams,
    readonly session: string,
    private readonly res: http.ServerResponse,
  ) {}

  send(...lines: string[]): void {
    for (const l of lines) if (!this.res.writableEnded) this.res.write(l + "\n")
  }

  /** Writes text as it is: no newline added, so a test can split a line. */
  raw(text: string): void {
    if (!this.res.writableEnded) this.res.write(text)
  }

  /** A hello of heartbeat ms with this stream's session. */
  hello(ms: number): void {
    this.send(hubHello(ms).replace("$SESSION", this.session))
  }

  request(id: string, method: string, path: string): void {
    this.send(JSON.stringify({ type: "request", id, method, path }))
  }

  end(): void {
    if (!this.res.writableEnded) this.res.end()
  }
}

export interface HubReply {
  id: string
  instance: string | null
  status: string | undefined
  ctype: string | undefined
  varmqId: string | undefined
  session: string | undefined
  url: string
  body: string
  bytes: number
}

export interface HubBeat {
  query: URLSearchParams
  session: string | undefined
  url: string
}

export interface LoggedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
}

/** A hub (spec/hub.md) for tests: every stream, reply and beat it gets arrives on a channel. */
export class FakeHub {
  token = "s3cret"
  /** First stream line, "" for none; $SESSION is replaced per stream. */
  hello = hubHello(5000)
  streamStatus = 0
  beatStatus = 0
  replyStatus = 0
  replyHang = false
  readonly streams = new Chan<HubStream>(16)
  readonly replies = new Chan<HubReply>()
  readonly beats = new Chan<HubBeat>()
  readonly log: LoggedRequest[] = []
  readonly #server: http.Server
  readonly #open = new Set<http.ServerResponse>()

  private constructor() {
    this.#server = http.createServer((req, res) => void this.#serve(req, res))
  }

  static async start(): Promise<FakeHub> {
    const h = new FakeHub()
    await new Promise<void>((resolve) => h.#server.listen(0, "127.0.0.1", resolve))
    return h
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`
  }

  async close(): Promise<void> {
    for (const r of this.#open) r.end()
    this.#server.closeAllConnections()
    await new Promise<void>((resolve) => this.#server.close(() => resolve()))
  }

  async #serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const u = new URL(req.url ?? "/", "http://hub")
    this.log.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers })
    const body = await new Promise<Buffer>((resolve) => {
      const parts: Buffer[] = []
      req.on("data", (c: Buffer) => parts.push(c))
      req.on("end", () => resolve(Buffer.concat(parts)))
      req.on("error", () => resolve(Buffer.concat(parts)))
    })
    if (req.headers.authorization !== "Bearer " + this.token) {
      res.statusCode = 401
      res.end()
      return
    }
    if (req.method === "GET" && u.pathname === "/hub/stream") {
      if (this.streamStatus !== 0) {
        res.statusCode = this.streamStatus
        res.end()
        return
      }
      res.statusCode = 200
      res.setHeader("Content-Type", "application/x-ndjson")
      res.flushHeaders()
      const s = new HubStream(u.searchParams, newSession(), res)
      this.#open.add(res)
      res.on("close", () => {
        s.closed = true
        this.#open.delete(res)
      })
      if (this.hello !== "") res.write(this.hello.replaceAll("$SESSION", s.session) + "\n")
      this.streams.push(s)
    } else if (req.method === "POST" && u.pathname.startsWith("/hub/reply/")) {
      if (this.replyHang) return // never answered: the client gives up
      this.replies.push({
        id: decodeURIComponent(u.pathname.slice("/hub/reply/".length)),
        instance: u.searchParams.get("instance"),
        status: req.headers["x-hub-status"] as string | undefined,
        ctype: req.headers["content-type"],
        varmqId: req.headers["x-varmq-instance"] as string | undefined,
        session: req.headers["x-hub-session"] as string | undefined,
        url: req.url ?? "",
        body: body.length > 1 << 20 ? "" : body.toString("utf8"),
        bytes: body.length,
      })
      res.statusCode = this.replyStatus || 204
      res.end()
    } else if (req.method === "POST" && u.pathname === "/hub/beat") {
      this.beats.push({ query: u.searchParams, session: req.headers["x-hub-session"] as string | undefined, url: req.url ?? "" })
      res.statusCode = this.beatStatus || 204
      res.end()
    } else {
      res.statusCode = 404
      res.end()
    }
  }

  /** The next reply, which must be for id. */
  async reply(id: string): Promise<HubReply> {
    const r = await this.replies.next()
    if (r.id !== id) throw new Error(`reply for ${r.id}, want ${id}`)
    return r
  }
}

/** Waits until errs yields an error ok() accepts; others are skipped (redials keep errors coming). */
export async function errIs(errs: Chan<Error>, ok: (e: Error) => boolean, ms = 5000): Promise<Error> {
  const deadline = Date.now() + ms
  for (;;) {
    const left = deadline - Date.now()
    if (left <= 0) throw new Error("timed out waiting for a matching error")
    const e = await errs.next(left)
    if (ok(e)) return e
  }
}

export const statusIs =
  (op: string, code: number) =>
  (e: Error): boolean =>
    (e as { op?: string }).op === op && (e as { code?: number }).code === code

export interface RunningClient {
  client: HubClient
  errs: Chan<Error>
  stop(): Promise<void>
  done: Promise<void>
}

/** Per-test environment: instance id, registries, served flag, hubs and clients to clean up. */
export class Rig {
  hubs: FakeHub[] = []
  #stops: Array<() => Promise<void>> = []

  async hub(setup?: (h: FakeHub) => void): Promise<FakeHub> {
    const h = await FakeHub.start()
    setup?.(h)
    this.hubs.push(h)
    return h
  }

  /** Runs a HubClient against hub with millisecond timing, until stop() or the test ends. */
  connect(hub: FakeHub, opts: Partial<HubOptions> = {}): RunningClient {
    const errs = new Chan<Error>(256)
    const ac = new AbortController()
    const client = new HubClient({
      url: opts.url ?? hub.url,
      token: hub.token,
      timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 40 },
      onError: (e) => errs.push(e),
      ...opts,
    })
    const done = client.connect({ signal: ac.signal })
    done.catch(() => {}) // a failing connect is asserted by the test that expects it
    let stopped: Promise<void> | undefined
    const stop = (): Promise<void> => {
      ac.abort()
      return (stopped ??= done)
    }
    this.#stops.push(() => stop().catch(() => {}))
    return { client, errs, stop, done }
  }

  async cleanup(): Promise<void> {
    for (const s of this.#stops.splice(0)) await s()
    for (const h of this.hubs.splice(0)) await h.close()
  }
}

/** Registers the per-test hooks (call at the top of a test file) and returns the rig. */
export function hubEnv(): { rig: () => Rig } {
  let rig = new Rig()
  let wasServed = false
  const savedId = getInstanceId()
  beforeEach(() => {
    rig = new Rig()
    wasServed = setServed(false)
    workerRegistry.clear()
    queueRegistry.clear()
    clearMemWorkflowStores()
    setInstanceId("hub-test")
  })
  afterEach(async () => {
    await rig.cleanup()
    workerRegistry.clear()
    queueRegistry.clear()
    clearMemWorkflowStores()
    setInstanceId(savedId)
    setServed(wasServed)
  })
  return { rig: () => rig }
}

export const emptyStats = (): QueueStats => ({
  counts: { pending: 0, processing: 0, completed: 0, failed: 0 },
  totals: { submitted: 0, completed: 0, failed: 0 },
  paused: false,
})

/** Lists an inspector under /queues; jobs defaults to one completed job with a payload and a result. */
export function regQueue(id: string, o: Partial<QueueInspector> & { job?: (id: string) => Promise<JobRecord> } = {}): void {
  const rec = (): JobRecord => ({ id: "j", state: "completed", payload: { secret: 1 }, result: { secret: 2 }, attempts: 0 })
  queueRegistry.set(id, {
    queueId: () => id,
    queueStats: async () => emptyStats(),
    jobs: async () => [rec()],
    job: async () => rec(),
    ...o,
  } as QueueInspector)
}

/** An inspector whose jobs() waits on release (ignoring the signal) and counts entries and peak concurrency. */
export function blockingQueue(id: string, opts: { honourSignal?: boolean } = {}) {
  const release = new Deferred<void>()
  const entered = new Chan<void>(4096)
  const state = { now: 0, highest: 0, release, entered }
  regQueue(id, {
    jobs: async (_s, _o, _l, signal) => {
      state.now++
      state.highest = Math.max(state.highest, state.now)
      entered.push()
      try {
        if (opts.honourSignal && signal) {
          await Promise.race([release.promise, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))])
        } else await release.promise
      } finally {
        state.now--
      }
      return []
    },
  })
  return state
}

/** A deterministic clock: timers fire only when the test advances time. */
export class FakeClock implements HubClock {
  t = 0
  #next = 1
  timers = new Map<number, { at: number; ms: number; fn: () => void }>()
  /** Every delay ever asked for, in order. */
  delays: number[] = []

  now(): number {
    return this.t
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.#next++
    this.delays.push(ms)
    this.timers.set(id, { at: this.t + ms, ms, fn })
    return id
  }

  clearTimeout(h: unknown): void {
    this.timers.delete(h as number)
  }

  /** Fires the earliest timer whose delay matches pred (time moves to it); undefined when none. */
  fireWhere(pred: (ms: number) => boolean): number | undefined {
    let best: [number, { at: number; ms: number; fn: () => void }] | undefined
    for (const e of this.timers) if (pred(e[1].ms) && (!best || e[1].at < best[1].at)) best = e
    if (!best) return undefined
    this.timers.delete(best[0])
    this.t = Math.max(this.t, best[1].at)
    best[1].fn()
    return best[1].ms
  }

  /** Moves time to the earliest timer and fires it. Returns its delay. */
  fireNext(): number {
    let best: [number, { at: number; ms: number; fn: () => void }] | undefined
    for (const e of this.timers) if (!best || e[1].at < best[1].at) best = e
    if (!best) throw new Error("no timer pending")
    this.timers.delete(best[0])
    this.t = Math.max(this.t, best[1].at)
    best[1].fn()
    return best[1].ms
  }
}

export async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not met")
    await new Promise((r) => setTimeout(r, 1))
  }
}
