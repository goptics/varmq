import { getInstanceId } from "../inspection/instance.ts"
import { RestHandler } from "../http/handler.ts"
import { errorResponse, instanceHeader } from "../http/json.ts"
import {
  HubError,
  HubStatusError,
  LineSplitter,
  ReportLimiter,
  clampBeat,
  errBadFrames,
  errBadHello,
  errBadId,
  errBusy,
  errClosed,
  errEarlyRequest,
  errNoStream,
  errStale,
  hubByeTimeoutMs,
  hubDefaultBeatMs,
  hubFirstRetryMs,
  hubMaxBadFrames,
  hubMaxInFlight,
  hubMaxReply,
  hubMaxRetryMs,
  hubMaxSession,
  hubMinBeatMs,
  hubMinSession,
  hubProtocol,
  hubQueued,
  hubReplyTimeoutMs,
  hubSessionHeader,
  loopback,
  nextBackoff,
  parseFrame,
  readCapped,
  validChars,
  validInstanceId,
  validTarget,
} from "./protocol.ts"
import type { HubFrame } from "./protocol.ts"

export { HubError, HubStatusError }

/** Time source of a HubClient: inject a fake one to drive redial, watchdog and beat timing in tests. */
export interface HubClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** Protocol floors and limits; the defaults are the spec's. Lower them in tests only. */
export interface HubTiming {
  /** Lowest heartbeat (default 1000 ms). */
  minBeatMs?: number
  /** Ceiling of the first retry delay (default 1000 ms). */
  firstRetryMs?: number
  /** Backoff cap, also the 401/400 delay (default 30 000 ms). */
  maxRetryMs?: number
  /** Limit of one reply post (default 30 000 ms). */
  replyTimeoutMs?: number
  /** Limit of one bye post (default 2000 ms). */
  byeTimeoutMs?: number
}

/** What a HubClient asks of the REST handler: RestHandler, or a stand-in. */
export type HubHandler = Pick<RestHandler, "handle">

export interface HubOptions {
  /** Hub base URL, `http(s)://host[/path]`: no userinfo, query or fragment. */
  url: string
  /** Shared secret, sent as `Authorization: Bearer`. Never logged, never in a URL. */
  token: string
  /** Refuse every request but GET with 403. */
  readOnly?: boolean
  /** Answer the job routes with payload null and no result (result_size stays). */
  noPayloads?: boolean
  /** Allow plain `http://` to a host that is not loopback: the token then travels in clear text. */
  insecure?: boolean
  /**
   * The fetch used for every call, e.g. for custom TLS (undici `dispatcher`,
   * Bun `tls`) or a proxy. Redirects are never followed: each call passes
   * `redirect: "manual"`, so the token stays with the hub URL.
   */
  fetch?: typeof fetch
  /** Heartbeat when hello gives none (default 5000 ms, clamped to 1000–60 000). */
  heartbeatMs?: number
  /** Receives connection errors; the text from the hub is truncated. Calls stop when connect resolves. */
  onError?: (err: Error) => void
  /** Serves the relayed requests (default: a RestHandler at the root). */
  handler?: HubHandler
  /** Time source (default: real timers). */
  clock?: HubClock
  /** Backoff jitter source, [0, 1) (default Math.random). */
  random?: () => number
  timing?: HubTiming
}

export interface HubConnectOptions {
  /** Ends the connection: connect() says bye (best effort) and resolves. */
  signal?: AbortSignal
}

const realClock: HubClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

interface Config {
  base: string // hub origin and path, no trailing slash
  token: string
  id: string
  stream: string
  beat: string
  bye: string
  readOnly: boolean
  noPayloads: boolean
  heartbeatMs: number
  minBeatMs: number
  firstRetryMs: number
  maxRetryMs: number
  replyTimeoutMs: number
  byeTimeoutMs: number
  onError?: (err: Error) => void
  fetch?: typeof fetch
  handler: HubHandler
  clock: HubClock
  random: () => number
}

/** Checks the options. Its errors never repeat the URL, the token or the ID: they may be secret. */
function prepare(o: HubOptions): Config {
  const cfgErr = (msg: string): HubError => new HubError(msg, "config")
  let u: URL
  try {
    u = new URL(o.url)
  } catch {
    throw cfgErr("varmq: hub url: not a URL")
  }
  if (u.username !== "" || u.password !== "") throw cfgErr("varmq: hub url: userinfo not allowed; the token authenticates")
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.host === "" || o.url.includes("?") || o.url.includes("#")) {
    throw cfgErr("varmq: hub url: want http(s)://host[/path], no query or fragment")
  }
  if (u.protocol === "http:" && o.insecure !== true && !loopback(u.hostname)) {
    throw cfgErr(`varmq: hub url: plain http to ${u.host}, not loopback, sends the token in clear text (the insecure option allows it)`)
  }
  if (typeof o.token !== "string" || o.token === "" || /[\x00-\x1f\x7f]|[^\x00-\xff]/.test(o.token)) {
    throw cfgErr("varmq: hub token empty or not a header value")
  }
  const id = getInstanceId()
  if (!validInstanceId(id)) throw errBadId() // fixed: never echo control bytes

  const base = u.origin + u.pathname.replace(/\/+$/, "")
  const q = (extra: Array<[string, string]>): string => "?" + new URLSearchParams([["instance", id], ...extra]).toString()
  const t = o.timing ?? {}
  // Reject <= 0 and non-finite: a 0 ms timer spins, NaN fires at once. No seconds floor: tests use 10 ms.
  for (const [field, value] of Object.entries(t)) {
    if (value !== undefined && !(typeof value === "number" && Number.isFinite(value) && value > 0)) {
      throw cfgErr(`varmq: hub timing: ${field} must be a positive finite number of ms`)
    }
  }
  const hb = o.heartbeatMs
  return {
    base,
    token: o.token,
    id,
    stream: `${base}/hub/stream${q([["protocol", String(hubProtocol)]])}`,
    beat: `${base}/hub/beat${q([])}`,
    bye: `${base}/hub/beat${q([["bye", "1"]])}`,
    readOnly: o.readOnly === true,
    noPayloads: o.noPayloads === true,
    heartbeatMs: typeof hb === "number" && Number.isFinite(hb) && hb > 0 ? hb : hubDefaultBeatMs,
    minBeatMs: t.minBeatMs ?? hubMinBeatMs,
    firstRetryMs: t.firstRetryMs ?? hubFirstRetryMs,
    maxRetryMs: t.maxRetryMs ?? hubMaxRetryMs,
    replyTimeoutMs: t.replyTimeoutMs ?? hubReplyTimeoutMs,
    byeTimeoutMs: t.byeTimeoutMs ?? hubByeTimeoutMs,
    ...(o.onError ? { onError: o.onError } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    handler: o.handler ?? new RestHandler(""),
    clock: o.clock ?? realClock,
    random: o.random ?? Math.random,
  }
}

/**
 * Connects this process to a hub (vartop) and serves the REST API of
 * `RestHandler` through it: the hub reads and acts on the instance with no
 * inbound port (spec/hub.md).
 *
 * It dials out, keeps one stream open, redials with backoff when it drops,
 * and resolves once the signal aborts, after telling the hub (best effort).
 * `connect()` rejects at once on a bad config: hub URL not http(s), or with
 * userinfo, a query or a fragment; empty token; an instance id (see
 * `setInstanceId`) empty, over 128 bytes, not UTF-8 or with a control
 * character; plain http to a host that is not loopback without `insecure`.
 *
 * Each stream opens with a hello that carries a session secret. Beats and
 * replies carry it in a header, never in a URL or an error. A request that
 * comes before hello is dropped. When a stream that received hello ends, the
 * instance says bye for that session (2 s limit) before it redials.
 *
 * Trust: the token proves this instance to the hub; only TLS and the hub URL
 * prove the hub. Whoever answers at the hub URL gets everything the REST
 * handler allows: it reads job payloads and results, stops and resizes
 * workers, pauses queues and cancels jobs and workflows. On shared storage a
 * queue pause or a job cancel reaches every consumer process. See `readOnly`
 * and `noPayloads`. Set the instance id first when several processes share a
 * host; the hub refuses a duplicate.
 *
 * At most 8 requests run at once, across redials. A handler that ignores its
 * request signal keeps its slot until it returns, but delays neither a redial
 * nor the resolve of connect(): its reply is dropped.
 */
export class HubClient {
  private readonly options: HubOptions
  private running = false

  constructor(options: HubOptions) {
    this.options = { ...options }
  }

  async connect(opts: HubConnectOptions = {}): Promise<void> {
    if (this.running) throw new HubError("varmq: hub client already connected", "state")
    const cfg = prepare(this.options)
    this.running = true
    try {
      await new Hub(cfg).run(opts.signal)
    } finally {
      this.running = false
    }
  }
}

interface HubJob {
  signal: AbortSignal
  session: string
  frame: HubFrame
  lim: ReportLimiter
}

class Stream {
  private readonly ac = new AbortController()
  cause: Error | undefined
  get signal(): AbortSignal {
    return this.ac.signal
  }
  fail(err: Error | undefined): void {
    if (this.ac.signal.aborted) return
    this.cause = err
    this.ac.abort(err)
  }
}

const abortError = (): Error => Object.assign(new Error("aborted"), { name: "AbortError" })

// Races p against signal; a Response that arrives after the abort is cancelled, never leaked.
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      p.then((v) => cancelBody(v), () => {})
      reject(abortError())
      return
    }
    const onAbort = (): void => reject(abortError())
    signal.addEventListener("abort", onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort)
        if (signal.aborted) cancelBody(v)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener("abort", onAbort)
        reject(e)
      },
    )
  })
}

function cancelBody(v: unknown): void {
  if (v instanceof Response) v.body?.cancel().catch(() => {})
}

function describe(e: unknown): string {
  if (e instanceof HubError && e.kind === "timeout") return e.message
  const err = e as { message?: unknown; code?: unknown; cause?: { code?: unknown } } | null
  const code = err?.cause?.code ?? err?.code
  const msg = typeof err?.message === "string" ? err.message : String(e)
  return (code ? `${msg} (${String(code)})` : msg).slice(0, 200)
}

class Hub {
  private readonly cfg: Config
  private readonly clock: HubClock
  private life!: AbortSignal
  private closed = false // connect resolved: no more callbacks
  private readonly frames: HubJob[] = []
  private running = 0
  private readonly room: Array<() => void> = []

  constructor(cfg: Config) {
    this.cfg = cfg
    this.clock = cfg.clock
  }

  async run(signal: AbortSignal | undefined): Promise<void> {
    const life = new AbortController()
    this.life = life.signal
    const onAbort = (): void => life.abort()
    if (signal?.aborted) life.abort()
    else signal?.addEventListener("abort", onAbort, { once: true })
    try {
      let ceiling = 0 // current backoff ceiling, 0: none yet
      while (!life.signal.aborted) {
        const { sess, err } = await this.session()
        if (!life.signal.aborted) this.report(err)
        if (sess !== "") {
          ceiling = 0
          await this.sayBye(sess)
        }
        if (life.signal.aborted) break
        const capped = err instanceof HubStatusError && (err.code === 401 || err.code === 400)
        ceiling = nextBackoff(ceiling, capped, this.cfg.firstRetryMs, this.cfg.maxRetryMs)
        await this.sleep(ceiling / 2 + this.cfg.random() * (ceiling / 2), life.signal)
      }
    } finally {
      signal?.removeEventListener("abort", onAbort)
      life.abort()
      this.closed = true
      this.frames.length = 0
      for (const w of this.room.splice(0)) w()
    }
  }

  private report(err: Error | undefined): void {
    if (!err || this.closed || !this.cfg.onError) return
    try {
      const r: unknown = this.cfg.onError(err)
      if (r && typeof (r as Promise<unknown>).then === "function") (r as Promise<unknown>).then(undefined, () => {})
    } catch {
      // a throwing callback never ends the connection
    }
  }

  private reportLimited(lim: ReportLimiter, err: Error): void {
    this.report(lim.admit(err))
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal.aborted) return resolve()
      const done = (): void => {
        this.clock.clearTimeout(timer)
        signal.removeEventListener("abort", done)
        resolve()
      }
      const timer = this.clock.setTimeout(done, ms)
      signal.addEventListener("abort", done, { once: true })
    })
  }

  private async fetch(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
    const f = this.cfg.fetch ?? globalThis.fetch
    const p = (async () => f.call(globalThis, url, { ...init, signal, redirect: "manual" }))()
    return raceAbort(p, signal)
  }

  private async post(target: string, hdr: Record<string, string>, body: Uint8Array | undefined, signal: AbortSignal, timeoutMs?: number): Promise<number> {
    const ac = new AbortController()
    const onAbort = (): void => ac.abort()
    if (signal.aborted) ac.abort()
    else signal.addEventListener("abort", onAbort, { once: true })
    let timedOut = false
    const timer =
      timeoutMs === undefined
        ? undefined
        : this.clock.setTimeout(() => {
            timedOut = true
            ac.abort()
          }, timeoutMs)
    try {
      const res = await this.fetch(target, { method: "POST", headers: { ...hdr, Authorization: "Bearer " + this.cfg.token }, ...(body ? { body: body as RequestInit["body"] } : {}) }, ac.signal)
      res.body?.cancel().catch(() => {})
      return res.status
    } catch (e) {
      if (timedOut) throw new HubError(`timed out after ${timeoutMs}ms`, "timeout", { cause: e })
      throw e
    } finally {
      if (timer !== undefined) this.clock.clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
    }
  }

  // Best effort, within its own limit: the connection's signal may be over.
  private async sayBye(sess: string): Promise<void> {
    try {
      await this.post(this.cfg.bye, { [hubSessionHeader]: sess }, undefined, new AbortController().signal, this.cfg.byeTimeoutMs)
    } catch {
      // best effort
    }
  }

  // sess is the session of its hello, "" when none came.
  private async session(): Promise<{ sess: string; err: Error }> {
    const cfg = this.cfg
    const clock = this.clock
    const st = new Stream()
    const life = this.life
    const onLife = (): void => st.fail(undefined)
    life.addEventListener("abort", onLife, { once: true })
    let sess = ""
    let full = false // the reader waits for room in the queue
    let beat = clampBeat(0, cfg.heartbeatMs, cfg.minBeatMs)
    const lim = new ReportLimiter(beat, () => clock.now())
    const beats: Promise<void>[] = []
    let dog: unknown
    // the watchdog runs from the dial: a hub that never answers is dead too
    const arm = (): void => {
      clock.clearTimeout(dog)
      dog = clock.setTimeout(() => st.fail(full ? errBusy() : errStale()), 3 * beat)
    }
    arm()
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const onStreamAbort = (): void => void reader?.cancel().catch(() => {})
    st.signal.addEventListener("abort", onStreamAbort, { once: true })
    const causeOr = (e: unknown, what: string): Error =>
      st.cause ?? new HubError(`varmq: hub ${what}: ${describe(e)}`, what === "stream" ? "dial" : "beat", { cause: e })

    try {
      let res: Response
      try {
        res = await this.fetch(cfg.stream, { headers: { Authorization: "Bearer " + cfg.token, Accept: "application/x-ndjson" } }, st.signal)
      } catch (e) {
        return { sess: "", err: causeOr(e, "stream") }
      }
      if (res.status !== 200) {
        res.body?.cancel().catch(() => {})
        return { sess: "", err: new HubStatusError("stream", res.status) }
      }
      if (!res.body) return { sess: "", err: errClosed() }
      arm()

      reader = res.body.getReader()
      if (st.signal.aborted) onStreamAbort()
      const split = new LineSplitter()
      let bad = 0
      let readErr: unknown

      for (;;) {
        let chunk: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>
        try {
          chunk = await reader.read()
        } catch (e) {
          readErr = e
          break
        }
        if (chunk.done) break
        let lines: string[]
        try {
          lines = split.push(chunk.value)
        } catch (e) {
          return { sess, err: e as Error }
        }
        for (const line of lines) {
          if (st.signal.aborted) break
          arm()
          const { frame: f, err: perr } = parseFrame(line)
          let err = perr
          if (!err && f.type === "request" && sess === "") err = errEarlyRequest() // no session to reply with
          if (err) {
            if (f.type === "hello" && sess === "") return { sess: "", err } // a stream opens with a session or not at all
            this.report(err)
            if (++bad === hubMaxBadFrames) return { sess, err: errBadFrames() } // the redial backoff bounds the rate
            continue
          }
          if (f.type === "hello") {
            if (sess !== "") continue
            if (f.protocol !== hubProtocol) {
              return { sess: "", err: new HubError(`varmq: hub speaks protocol ${f.protocol}, want ${hubProtocol}`, "protocol") }
            }
            if (!validChars(f.session, hubMinSession, hubMaxSession)) return { sess: "", err: errBadHello() } // fixed: never echo the value
            sess = f.session
            beat = clampBeat(f.heartbeatMs, cfg.heartbeatMs, cfg.minBeatMs)
            arm()
            lim.everyMs = beat
            beats.push(this.beatLoop(st, beat, sess))
          } else if (f.type === "request") {
            const job: HubJob = { signal: st.signal, session: sess, frame: f, lim }
            // The reader stops once hubQueued frames wait; a hub that floods slow requests past 3 heartbeats gets a redial.
            if (!(await this.enqueue(job, st.signal, (v) => (full = v)))) break
          }
        }
        if (st.signal.aborted) break
      }
      if (st.cause) return { sess, err: st.cause }
      if (st.signal.aborted) return { sess, err: errClosed() } // the connection ended: the caller ignores this
      if (readErr !== undefined) return { sess, err: new HubError(`varmq: hub stream: ${describe(readErr)}`, "dial", { cause: readErr }) }
      return { sess, err: errClosed() }
    } finally {
      life.removeEventListener("abort", onLife)
      clock.clearTimeout(dog)
      st.fail(undefined)
      st.signal.removeEventListener("abort", onStreamAbort)
      void reader?.cancel().catch(() => {})
      await Promise.all(beats)
      this.report(lim.flush())
    }
  }

  // 404 and 401 end the stream.
  private async beatLoop(st: Stream, everyMs: number, sess: string): Promise<void> {
    const clock = this.clock
    for (;;) {
      const t0 = clock.now()
      let code = 0
      try {
        code = await this.post(this.cfg.beat, { [hubSessionHeader]: sess }, undefined, st.signal, everyMs)
      } catch (e) {
        if (!st.signal.aborted) this.report(new HubError(`varmq: hub beat: ${describe(e)}`, "beat", { cause: e }))
      }
      if (st.signal.aborted) return
      if (code === 404) return st.fail(errNoStream())
      if (code === 401) return st.fail(new HubStatusError("beat", 401))
      if (code !== 0 && code !== 204) this.report(new HubStatusError("beat", code))
      await this.sleep(Math.max(0, everyMs - (clock.now() - t0)), st.signal)
      if (st.signal.aborted) return
    }
  }

  // Waits while the queue is full; false when the stream ended meanwhile.
  private async enqueue(job: HubJob, signal: AbortSignal, setFull: (v: boolean) => void): Promise<boolean> {
    if (this.submit(job)) return true
    setFull(true)
    while (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          signal.removeEventListener("abort", wake)
          resolve()
        }
        this.room.push(wake)
        signal.addEventListener("abort", wake, { once: true })
      })
      if (!signal.aborted && this.submit(job)) {
        setFull(false)
        return true
      }
    }
    return false
  }

  private submit(job: HubJob): boolean {
    if (this.closed) return true
    if (this.frames.length >= hubQueued) return false
    this.frames.push(job)
    this.pump()
    return true
  }

  // The cap spans redials: a stuck handler keeps its slot.
  private pump(): void {
    while (!this.closed && this.running < hubMaxInFlight && this.frames.length > 0) {
      const j = this.frames.shift()!
      if (j.signal.aborted) continue // dead stream: the hub fails what waits
      this.running++
      void this.serve(j).finally(() => {
        this.running--
        this.pump()
      })
    }
    while (this.room.length > 0 && this.frames.length < hubQueued) this.room.shift()!()
  }

  private async serve(j: HubJob): Promise<void> {
    try {
      const { status, ctype, instance, body } = await this.answer(j)
      if (j.signal.aborted) return // the hub failed the request with its stream
      const hdr: Record<string, string> = { [hubSessionHeader]: j.session, "X-Hub-Status": String(status), [instanceHeader]: instance }
      if (ctype) hdr["Content-Type"] = ctype
      const target = `${this.cfg.base}/hub/reply/${j.frame.id}?${new URLSearchParams([["instance", this.cfg.id]]).toString()}`
      let code: number
      try {
        code = await this.post(target, hdr, body, j.signal, this.cfg.replyTimeoutMs)
      } catch (e) {
        if (!j.signal.aborted) this.reportLimited(j.lim, new HubError(`varmq: hub reply: ${describe(e)}`, "reply", { cause: e }))
        return
      }
      if (code !== 204 && code !== 404) this.reportLimited(j.lim, new HubStatusError("reply", code)) // 404: the hub gave up on it
    } catch {
      // never throws out of a runner
    }
  }

  // 400 for a bad frame, 403 for a write when read only, 500 on a handler failure, 502 over 16 MiB, else the handler's.
  private async answer(j: HubJob): Promise<{ status: number; ctype: string | null; instance: string; body: Uint8Array }> {
    const f = j.frame
    const fail = (code: number, msg: string): Promise<Response> => Promise.resolve(errorResponse(code, msg))
    const res = await this._run(j, f, fail)
    let body = await readCapped(res, hubMaxReply)
    let out = res
    if (body === null) {
      out = errorResponse(502, "reply over 16 MiB")
      body = (await readCapped(out, hubMaxReply))!
    }
    return { status: out.status, ctype: out.headers.get("content-type"), instance: out.headers.get(instanceHeader) ?? "", body }
  }

  private async _run(j: HubJob, f: HubFrame, fail: (code: number, msg: string) => Promise<Response>): Promise<Response> {
    if (f.method !== "GET" && f.method !== "PATCH") return fail(400, "hub frame: method must be GET or PATCH")
    if (!validTarget(f.path)) return fail(400, "hub frame: path must start with /")
    if (this.cfg.readOnly && f.method !== "GET") return fail(403, "read-only hub connection")
    let req: Request
    try {
      req = new Request("http://hub" + f.path, { method: f.method, signal: j.signal })
    } catch {
      return fail(400, "hub frame: path must start with /")
    }
    try {
      const res: unknown = await this.cfg.handler.handle(req, { rawTarget: f.path, noPayloads: this.cfg.noPayloads })
      if (!(res instanceof Response) || res.status < 200 || res.status > 599) throw new TypeError("handler returned no valid Response")
      return res
    } catch (e) {
      this.reportLimited(j.lim, new HubError(`varmq: hub: handler panicked on ${f.method} ${JSON.stringify(f.path.slice(0, 80))}: ${String(e instanceof Error ? e.message : e).slice(0, 80)}`, "handler", { cause: e }))
      return fail(500, "handler panicked")
    }
  }
}
