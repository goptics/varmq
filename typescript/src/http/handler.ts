import { setServed } from "../inspection/memory.ts"
import { errMessage, errorResponse, plainResponse, withoutBody } from "./json.ts"
import { routes, type Route } from "./routes.ts"

/** Largest request body accepted. No route reads a body: a larger or unannounced (chunked) body gets 413 before any route runs. */
export const maxBodyBytes = 64 * 1024

/** Longest request URL (path and query) served; longer is 414. */
export const maxUrlLength = 8192

/** Per-call options of {@link RestHandler.handle}. */
export interface HandleOptions {
  /** The job routes answer payload null and no result. An option, not a header or path form, so no request can switch it off. */
  noPayloads?: boolean
  /**
   * The request target exactly as the client sent it (origin-form, path and query). Routing and the
   * prefix check use its path instead of the normalised `request.url`, which rewrites `\`, `..` and
   * `%2e%2e` first. `nodeListener` passes it; without it the url's path is trusted.
   *
   * Security: take it from the real request line (or the hub frame's request target), never from a
   * client-settable header such as `X-Original-URL`: whoever controls it chooses the route and the prefix check.
   */
  rawTarget?: string
}

function match(route: Route, parts: string[]): Record<string, string> | undefined {
  if (route.segments.length !== parts.length) return undefined
  const params: Record<string, string> = {}
  for (let i = 0; i < parts.length; i++) {
    const seg = route.segments[i]!
    if (seg.startsWith(":")) params[seg.slice(1)] = parts[i]!
    else if (seg !== parts[i]) return undefined
  }
  return params
}

// Go's cleanPath, for the redirect target: dot and empty segments removed, a trailing slash kept.
function cleanPath(path: string): string {
  const out: string[] = []
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") out.pop()
    else out.push(seg)
  }
  const clean = "/" + out.join("/")
  return path.endsWith("/") && clean !== "/" ? clean + "/" : clean
}

// Bytes Go's URL.EscapedPath leaves bare when it re-escapes.
const pathSafe = /[A-Za-z0-9\-_.~$&+,/:;=@]/

// The cleaned path as Go writes it: kept when it holds only path characters and escapes, else decoded
// and re-escaped. A raw `\` becomes %5C, so a Location never reads as `//host`.
function escapedPath(path: string): string {
  if (/^[A-Za-z0-9\-_.~!$&'()*+,;=:@[\]%/]*$/.test(path) && !/%(?![0-9A-Fa-f]{2})/.test(path)) return path
  let decoded = path
  try {
    decoded = decodeURIComponent(path)
  } catch {
    // an invalid escape: escape the text as it is
  }
  let out = ""
  for (const b of new TextEncoder().encode(decoded)) {
    const c = String.fromCharCode(b)
    out += b < 0x80 && pathSafe.test(c) ? c : "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

const redirect = (location: string): Response => plainResponse(307, "Temporary Redirect", { Location: location })

const notFound = (): Response => plainResponse(404, "404 page not found")

/**
 * The varmq REST API as a standard Fetch handler. Serves the routes of spec/openapi.yaml under
 * `basePath`, sets `X-Varmq-Instance` on every response and never throws: bad requests get protocol errors.
 *
 * Security: the routes have no authentication, and the PATCH routes change state. Worker actions act
 * on this process; a queue pause on shared storage reaches every consumer process and outlives restarts;
 * a job cancel on shared storage marks the id for 24 h and answers 202 for any id with no ended record;
 * a workflow cancel reaches every process working on it. Mount behind your own authentication and
 * rate-limit untrusted callers.
 *
 * Routing sees the request target as sent only when the caller passes `rawTarget` (the node adapter
 * does). A plain Fetch `Request` has a normalised `url`, so a path-prefix rule in front of the app can
 * be bypassed (`/public/..\varmq/...` reaches `/varmq/...`). Bun.serve exposes only that url: behind
 * Bun, enforce access control inside the app, normalise at the proxy, or serve through `nodeListener`.
 *
 * Creating a handler turns on tracking of in-memory runs and ended records for the job routes. Jobs
 * already running stay untracked until they end.
 */
export class RestHandler {
  private readonly prefix: string

  /** @param basePath where the handler is mounted, for example "/varmq"; "" serves the root. */
  constructor(basePath = "") {
    const trimmed = basePath.replace(/\/+$/, "")
    this.prefix = trimmed === "" || trimmed.startsWith("/") ? trimmed : "/" + trimmed
    setServed(true)
  }

  /** `handle` as a plain function, the shape `Bun.serve({ fetch })` and Deno take. */
  readonly fetch = (request: Request): Promise<Response> => this.handle(request)

  /** Answers one request. Never rejects. */
  async handle(request: Request, options: HandleOptions = {}): Promise<Response> {
    try {
      const head = request.method === "HEAD"
      const res = await this.route(request, head ? "GET" : request.method, options)
      return head ? withoutBody(res) : res
    } catch (e) {
      return errorResponse(500, errMessage(e))
    }
  }

  private async route(request: Request, method: string, options: HandleOptions): Promise<Response> {
    const noPayloads = options.noPayloads === true
    if (request.url.length > maxUrlLength) return errorResponse(414, "uri too long")
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return errorResponse(400, "bad request")
    }

    const refused = bodyRefusal(request)
    if (refused) return refused

    // Strip the mount prefix off the raw path, then decode each segment: an escaped "/" stays inside its segment.
    let path = url.pathname
    if (options.rawTarget !== undefined) {
      if (!options.rawTarget.startsWith("/")) return errorResponse(400, "bad request")
      path = options.rawTarget.split(/[?#]/, 1)[0]!
    }
    if (this.prefix !== "") {
      if (path !== this.prefix && !path.startsWith(this.prefix + "/")) return notFound()
      path = path.slice(this.prefix.length)
    }
    const raw = path.split("/").slice(1)
    const parts: string[] = []
    try {
      for (const seg of raw) parts.push(decodeURIComponent(seg))
    } catch {
      return errorResponse(400, "bad request")
    }
    if (!path.startsWith("/")) return notFound()
    if (raw.some((seg) => seg === "." || seg === "..")) {
      // As Go's ServeMux: clean the path and redirect (307; the Location has no prefix). An encoded %2E is an id, not a dot segment.
      return redirect(escapedPath(cleanPath(path)) + (options.rawTarget !== undefined ? (/\?.*$/.exec(options.rawTarget)?.[0] ?? "") : url.search))
    }
    if (raw.some((seg) => seg === "")) return notFound()

    const allowed: string[] = []
    for (const r of routes) {
      const params = match(r, parts)
      if (!params) continue
      if (r.method === method) return r.handle({ request, url, params, noPayloads })
      allowed.push(r.method)
    }
    if (allowed.length === 0) return notFound()
    if (allowed.includes("GET")) allowed.push("HEAD")
    return plainResponse(405, "Method Not Allowed", { Allow: allowed.join(", ") })
  }
}

// 413 for a body over maxBodyBytes or of unknown size (chunked), 400 for a garbled Content-Length. Headers only.
function bodyRefusal(request: Request): Response | null {
  const length = request.headers.get("content-length")
  if (length !== null) {
    if (!/^\d+$/.test(length.trim())) return errorResponse(400, "bad request")
    return Number(length) > maxBodyBytes ? errorResponse(413, "request body too large") : null
  }
  return request.headers.has("transfer-encoding") ? errorResponse(413, "request body too large") : null
}
