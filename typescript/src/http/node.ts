import type { IncomingMessage, ServerResponse } from "node:http"
import { maxBodyBytes, type RestHandler } from "./handler.ts"
import { plainResponse } from "./json.ts"

/**
 * A `node:http` request listener for a RestHandler: `http.createServer(nodeListener(h))`. The request
 * body is never passed on, only drained while under the body limit; an answer to an oversize request
 * closes the connection. Bun and Deno use `handler.fetch`.
 */
export function nodeListener(handler: RestHandler): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void serve(handler, req, res).catch(() => {
      // serve answers its own failures; this keeps a broken socket from becoming an unhandled rejection
      res.destroy()
    })
  }
}

async function serve(handler: RestHandler, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const abort = new AbortController()
  res.on("close", () => {
    if (!res.writableEnded) abort.abort()
  })

  let response: Response
  try {
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v)
    }
    const request = new Request(requestUrl(req.url), {
      method: req.method,
      headers,
      signal: abort.signal,
    })
    response = await handler.handle(request, { rawTarget: rawTarget(req.url) })
  } catch {
    // an unbuildable Request (an unsupported target form, a method fetch forbids): a protocol error, not a crash
    response = plainResponse(400, "Bad Request")
  }

  // Drain what the client sends, but never more than the body limit: a larger body gets the answer and a closed connection.
  let drained = 0
  const oversize = response.status === 413
  req.on("data", (chunk: Buffer) => {
    drained += chunk.length
    if (drained > maxBodyBytes) req.destroy()
  })
  req.resume()

  res.statusCode = response.status
  response.headers.forEach((value, name) => res.setHeader(name, value))
  if (oversize) res.setHeader("Connection", "close")
  if (req.method === "HEAD") {
    res.end()
    return
  }
  const body = Buffer.from(await response.arrayBuffer())
  res.setHeader("Content-Length", body.length)
  res.end(body)
}

// Path and query come only from the request target, never from Host (Node accepts "/", "?" and "#"
// in a Host value, so it could supply the path). An absolute-form target is routed on its path, as Go does.
function requestUrl(target: string | undefined): string {
  return "http://localhost" + originForm(target)
}

function originForm(target: string | undefined): string {
  const t = target ?? "/"
  if (t.startsWith("/")) return t
  if (/^https?:\/\//i.test(t)) {
    const rest = t.replace(/^https?:\/\/[^/?#]*/i, "").replace(/#.*$/, "")
    return rest.startsWith("/") ? rest : "/" + rest
  }
  throw new Error("unsupported request target")
}

function rawTarget(target: string | undefined): string {
  return originForm(target)
}
