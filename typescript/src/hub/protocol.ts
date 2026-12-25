// Hub protocol 1 (spec/hub.md): limits, validators, frame parsing, line splitting.

export const hubProtocol = 1
export const hubMaxLine = 64 << 10 // bytes per stream line
export const hubMaxReply = 16 << 20 // bytes per reply body
export const hubMaxInFlight = 8 // requests run at once, across redials
export const hubQueued = 64 // frames waiting for a runner; the reader stops reading past it
export const hubMaxBadFrames = 16 // bad frames that end a stream
export const hubMaxInstanceId = 128 // InstanceID bytes
export const hubMaxFrameId = 64 // request id bytes
export const hubMinSession = 22
export const hubMaxSession = 64
export const hubSessionHeader = "X-Hub-Session"
export const hubDefaultBeatMs = 5000
export const hubMinBeatMs = 1000
export const hubMaxBeatMs = 60_000
export const hubFirstRetryMs = 1000
export const hubMaxRetryMs = 30_000
export const hubByeTimeoutMs = 2000
export const hubReplyTimeoutMs = 30_000

/** Why a hub error happened; stable, unlike the text. */
export type HubErrorKind =
  | "status" // unexpected hub status (HubStatusError)
  | "stale" // no line for 3 heartbeats
  | "busy" // request queue full for 3 heartbeats
  | "bad-frames" // 16 bad frames
  | "bad-line" // not a JSON object with a string type
  | "bad-frame" // wrong field types, bad request id
  | "no-stream" // beat: the hub has no stream with this session
  | "closed" // the hub ended the stream
  | "bad-hello" // hello without a valid session
  | "protocol" // hello of another protocol
  | "early-request" // request before hello
  | "line-too-long" // a stream line over 64 KiB
  | "timeout" // a reply or bye that ran out of time
  | "dial" // the stream request failed
  | "reply" // the reply post failed
  | "beat" // the beat post failed
  | "handler" // the REST handler threw
  | "bad-id" // InstanceID rejected
  | "config" // hub url, token or option rejected
  | "state" // connect called while connected

export class HubError extends Error {
  override name = "HubError"
  constructor(
    message: string,
    readonly kind: HubErrorKind,
    options?: { cause?: unknown },
  ) {
    super(message, options)
  }
}

const statusText: Record<number, string> = {
  307: "Temporary Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  413: "Request Entity Too Large",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
}

/** An unexpected hub reply status. */
export class HubStatusError extends HubError {
  override name = "HubStatusError"
  constructor(
    readonly op: string,
    readonly code: number,
  ) {
    super(`varmq: hub ${op}: ${code} ${statusText[code] ?? ""}`.trimEnd(), "status")
  }
}

export const errStale = (): HubError => new HubError("varmq: hub stream: no line for 3 heartbeats", "stale")
export const errBusy = (): HubError =>
  new HubError("varmq: hub stream: request queue full for 3 heartbeats (8 running, 64 waiting)", "busy")
export const errBadFrames = (): HubError => new HubError("varmq: hub stream: 16 bad frames", "bad-frames")
export const errBadLine = (): HubError => new HubError("varmq: hub frame: not a JSON object with a string type", "bad-line")
export const errNoStream = (): HubError => new HubError("varmq: hub beat: no stream with this session", "no-stream")
export const errClosed = (): HubError => new HubError("varmq: hub stream: closed by hub", "closed")
export const errBadHello = (): HubError => new HubError("varmq: hub hello: missing or invalid session", "bad-hello")
export const errEarlyRequest = (): HubError => new HubError("varmq: hub frame: request before hello, dropped", "early-request")
export const errLineTooLong = (): HubError => new HubError("varmq: hub stream: line over 64 KiB", "line-too-long")
export const errBadId = (): HubError =>
  new HubError(`varmq: InstanceID must be 1 to ${hubMaxInstanceId} bytes of UTF-8 with no control characters`, "bad-id")

/** The heartbeat for a hello's heartbeat_ms: the configured one when absent or 0, else clamped to [min, 60 s]. */
export function clampBeat(ms: number, configuredMs: number, minBeatMs: number): number {
  const d = ms !== 0 ? Math.min(Math.max(ms, 0), hubMaxBeatMs) : configuredMs
  return Math.min(Math.max(d, minBeatMs), hubMaxBeatMs)
}

/**
 * The backoff ceiling after one at d: the first retry, then doubling to the
 * cap; `capped` (401, 400) jumps to the cap. The sleep is random in [d/2, d].
 */
export function nextBackoff(d: number, capped: boolean, firstRetryMs: number, maxRetryMs: number): number {
  if (capped) return maxRetryMs
  if (d === 0) return firstRetryMs
  return Math.min(2 * d, maxRetryMs)
}

export function loopback(host: string): boolean {
  if (host === "localhost") return true
  const h = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (v4) return Number(v4[1]) === 127 && v4.slice(1).every((p) => Number(p) <= 255)
  if (h === "::1") return true
  const mapped = /^::ffff:(?:([0-9a-f]{1,4}):[0-9a-f]{1,4}|(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(h)
  if (!mapped) return false
  return mapped[1] !== undefined ? parseInt(mapped[1], 16) >> 8 === 127 : Number(mapped[2]) === 127
}

export function validChars(s: string, lo: number, hi: number): boolean {
  return s.length >= lo && s.length <= hi && /^[A-Za-z0-9_-]*$/.test(s)
}

export const validFrameId = (id: string): boolean => validChars(id, 1, hubMaxFrameId)

const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

export function validInstanceId(id: string): boolean {
  if (id === "" || id.length > hubMaxInstanceId || loneSurrogate.test(id) || /[\x00-\x1f\x7f]/.test(id)) return false
  return new TextEncoder().encode(id).length <= hubMaxInstanceId
}

export const validTarget = (path: string): boolean => path.startsWith("/") && !/[\x00-\x20\x7f#]/.test(path)

export interface HubFrame {
  type: string
  protocol: number
  heartbeatMs: number
  session: string // secret: never in a URL, log or error
  id: string
  method: string
  path: string
}

const empty = (type: string): HubFrame => ({ type, protocol: 0, heartbeatMs: 0, session: "", id: "", method: "", path: "" })

/**
 * Decodes one stream line. Only hello and request are decoded in full: any
 * other type is ignored whole, whatever its fields hold. On a bad hello or
 * request the frame still carries its type.
 */
export function parseFrame(line: string): { frame: HubFrame; err?: HubError } {
  let v: unknown
  try {
    v = JSON.parse(line)
  } catch {
    return { frame: empty(""), err: errBadLine() }
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { frame: empty(""), err: errBadLine() }
  const o = v as Record<string, unknown>
  const type = o["type"]
  if (type === undefined || type === null) return { frame: empty("") }
  if (typeof type !== "string") return { frame: empty(""), err: errBadLine() }
  if (type !== "hello" && type !== "request") return { frame: empty(type) }

  const bad = (): { frame: HubFrame; err: HubError } => ({
    frame: empty(type),
    err: new HubError(`varmq: hub frame: bad ${type} fields`, "bad-frame"),
  })
  const f = empty(type)
  for (const [key, field] of [
    ["protocol", "protocol"],
    ["heartbeat_ms", "heartbeatMs"],
  ] as const) {
    const x = o[key]
    if (x === undefined || x === null) continue
    if (typeof x !== "number" || !Number.isInteger(x)) return bad()
    f[field] = x
  }
  for (const key of ["session", "id", "method", "path"] as const) {
    const x = o[key]
    if (x === undefined || x === null) continue
    if (typeof x !== "string") return bad()
    f[key] = x
  }
  if (type === "request" && !validFrameId(f.id)) {
    return { frame: empty(type), err: new HubError(`varmq: hub frame: bad request id ${JSON.stringify(f.id.slice(0, 80))}`, "bad-frame") }
  }
  return { frame: f }
}

const decoder = new TextDecoder()

export class LineSplitter {
  private pending: Uint8Array[] = []
  private len = 0

  /** Feeds a chunk and returns the complete lines in it. Throws HubError "line-too-long". */
  push(chunk: Uint8Array): string[] {
    const out: string[] = []
    let start = 0
    for (;;) {
      const nl = chunk.indexOf(10, start)
      if (nl < 0) {
        this.len += chunk.length - start
        if (this.len > hubMaxLine) throw errLineTooLong()
        if (start < chunk.length) this.pending.push(chunk.subarray(start))
        return out
      }
      const part = chunk.subarray(start, nl)
      if (this.len + part.length > hubMaxLine) throw errLineTooLong()
      let bytes = part
      if (this.pending.length > 0) {
        bytes = new Uint8Array(this.len + part.length)
        let at = 0
        for (const p of this.pending) {
          bytes.set(p, at)
          at += p.length
        }
        bytes.set(part, at)
        this.pending = []
        this.len = 0
      }
      if (bytes.length > 0 && bytes[bytes.length - 1] === 13) bytes = bytes.subarray(0, bytes.length - 1) // CRLF
      out.push(decoder.decode(bytes))
      start = nl + 1
    }
  }
}

/** Reads a body of at most max bytes; null when it is longer (the rest is never read). */
export async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let n = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      n += value.length
      if (n > max) {
        await reader.cancel().catch(() => {})
        return null
      }
      parts.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (parts.length === 1) return parts[0]!
  const out = new Uint8Array(n)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** Bounds the reply and panic reports of one stream: the first goes at once, then at most one per interval, with a count of the rest. */
export class ReportLimiter {
  private next = 0
  private extra = 0
  private last: Error | undefined
  constructor(
    public everyMs: number,
    private readonly now: () => number,
  ) {}

  admit(err: Error): Error | undefined {
    const t = this.now()
    if (t < this.next) {
      this.extra++
      this.last = err
      return undefined
    }
    this.next = t + this.everyMs
    const n = this.extra
    this.extra = 0
    this.last = undefined
    return n > 0 ? withMore(err, n) : err
  }

  flush(): Error | undefined {
    const err = this.last
    const n = this.extra
    this.extra = 0
    this.last = undefined
    this.next = 0
    if (n === 0 || !err) return undefined
    return n > 1 ? withMore(err, n - 1) : err
  }
}

function withMore(err: Error, n: number): Error {
  const out = new HubError(`${err.message} (and ${n} more)`, (err as HubError).kind ?? "reply", { cause: err })
  if (err instanceof HubStatusError) return Object.assign(new HubStatusError(err.op, err.code), { message: out.message })
  return out
}
