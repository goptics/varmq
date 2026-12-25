# Operations

## REST API

`RestHandler` serves the v1.11 routes of [`spec/openapi.yaml`](../spec/openapi.yaml) as a standard Fetch handler. It never throws. It sets `X-Varmq-Instance` on every response. Creating one turns on tracking of in-memory runs and ended job records for the job routes; jobs already running stay untracked until they end.

| Route | Does |
| --- | --- |
| `GET /health` | `{"status":"ok"}` |
| `GET /workers`, `GET /workers/{name}` | named workers and detail |
| `PATCH /workers/{name}/actions/{start\|stop\|pause\|resume\|restart}` | lifecycle |
| `PATCH /workers/{name}/config/concurrency/{n}` | tune the pool |
| `GET /queues`, `GET /queues/{id}/jobs`, `GET /queues/{id}/jobs/{jobId}` | queue stats and job records |
| `PATCH /queues/{id}/actions/{pause\|resume}` | queue pause |
| `PATCH /queues/{id}/jobs/{jobId}/actions/cancel` | cancel a job |
| `GET /workflows`, `GET /workflows/{id}`, `GET /workflow-counts` | workflow records |
| `PATCH /workflows/{id}/actions/cancel` | cancel a workflow (`?undo=false` narrows) |

Only named workers are listed (`name` option). In-memory queues of a registered worker are listed under `/queues`. An adapter that implements `QueueInspector` (`queueId`, `queueStats`, `jobs`, optionally `job`) is listed when bound; `registerQueue(q)` lists one by hand.

```ts
import http from "node:http"
import type { AddressInfo } from "node:net"
import { nodeListener, RestHandler, Worker } from "@goptics/varmq"

// Named workers are listed by the REST API.
const worker = new Worker<string>(() => {}, { name: "emails" })
worker.bindQueue()

// RestHandler speaks standard Request/Response; nodeListener adapts it to node:http.
const handler = new RestHandler()
const server = http.createServer(nodeListener(handler))
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

const health = (await (await fetch(`${base}/health`)).json()) as { status: string }
console.log(`health: ${health.status}`)

const workers = (await (await fetch(`${base}/workers`)).json()) as Array<{ name: string }>
console.log(`workers: ${workers.map((w) => w.name).join(",")}`)

await fetch(`${base}/workers/emails/actions/pause`, { method: "PATCH" })
await worker.waitUntilPaused()
console.log(`paused: ${worker.status}`)

await worker.stopAndWait()
server.close()
```

- `handler.fetch` is `(Request) => Promise<Response>`: pass it to `Bun.serve`, Deno or any Fetch router. `new RestHandler("/varmq")` mounts under a prefix.
- `nodeListener(handler)` adapts it to `node:http`. It passes the raw request target to the router.

### Security

The routes have no authentication, and the PATCH routes change state. A worker action acts on this process. A queue pause on shared storage reaches every process that consumes the queue and outlives restarts. A job cancel on shared storage marks the id for the adapter's window and answers 202 for any id with no ended record. A workflow cancel reaches every process that works on the workflow. Mount the handler behind your own authentication and rate-limit untrusted callers. The handler also exposes job payloads and results. A hub connection can run with `readOnly` and `noPayloads`.

Raw-target prefix protection:

- Routing sees the target as the client sent it only when the caller passes `rawTarget`. `nodeListener` does. A plain Fetch `Request` has a normalised `url`: `\`, `..` and `%2e%2e` are already rewritten, so a path-prefix rule in front of the app (`/public/..\varmq/...`) can reach `/varmq/...`.
- `Bun.serve` normalizes `request.url` before the handler sees it, and the raw target is not recoverable (checked on Bun 1.4). Behind `Bun.serve`, raw-target prefix protection is unavailable. Enforce access control inside the app, normalise at the proxy, or serve through `nodeListener` (`node:http` also runs on Bun).
- Limits: request body over 64 KiB (`maxBodyBytes`) or of unknown size (chunked) is answered 413 (the API has no bodies), URL 8192 chars (`maxUrlLength`), responses of a hub reply 16 MiB.

## Instances

Every process has an instance id (`getInstanceId()`, `setInstanceId(id)`: 1 to 128 bytes, no control characters). `reportInstances(registry, intervalMs, { signal })` writes this process's `InstanceRecord` (id, host, pid, version, workers) to an `InstanceRegistry` at once, every interval, and on every worker lifecycle change, until the signal aborts. Abort removes the record. A reader marks a record `lost` after 3 intervals without a beat. A registry that stores records as JSON uses `encodeInstanceRecord(r)` and `decodeInstanceRecord(json)`: the snake_case form Go writes (spec redis-storage.md 8.2), so Go and TypeScript processes read each other's records. `decodeInstanceRecord` throws on a record Go cannot decode (an integer field that is not an integer); skip that record, as Go's `Instances()` does.

```ts
// An InstanceRegistry is optional on shared storage: it keeps one record per
// process so a dashboard can list live instances. This one lives in memory.
const records = new Map<string, InstanceRecord>()
let reportedOnce = (): void => {}
const reported = new Promise<void>((resolve) => {
  reportedOnce = resolve
})
const registry: InstanceRegistry = {
  reportInstance: (r) => {
    records.set(r.id, r)
    reportedOnce()
    return Promise.resolve()
  },
  removeInstance: (id) => {
    records.delete(id)
    return Promise.resolve()
  },
  instances: () => Promise.resolve([...records.values()]),
}

setInstanceId("pod-1")
new Worker<string>(() => {}, { name: "emails" }).bindQueue()

// The first report goes out at once, then one per interval and one on every lifecycle change.
const stop = new AbortController()
const done = reportInstances(registry, 5000, { signal: stop.signal })
await reported
console.log(`reported: pod-1 with ${records.get("pod-1")?.workers.map((w) => w.name).join(",")}`)

stop.abort() // removes the record and ends the reporter
await done.catch(() => {})
```

## Hub (vartop)

`HubClient` serves the REST API through a hub connection ([`spec/hub.md`](../spec/hub.md)): the instance dials out, holds a stream open, runs the REST requests the hub sends down it and posts replies. It opens no inbound port.

```ts
// A minimal hub (spec/hub.md): it holds one stream open, sends one REST
// request down it and reads the reply. vartop is the real hub.
let gotReply = (_body: string): void => {}
const reply = new Promise<string>((resolve) => {
  gotReply = resolve
})
const hub = http.createServer((req, res) => {
  if (req.headers.authorization !== "Bearer s3cret") return void res.writeHead(401).end()
  const url = new URL(req.url ?? "/", "http://hub")
  if (url.pathname === "/hub/stream") {
    res.writeHead(200, { "content-type": "application/x-ndjson" })
    const session = randomBytes(16).toString("base64url")
    res.write(JSON.stringify({ type: "hello", protocol: 1, heartbeat_ms: 5000, session }) + "\n")
    res.write(JSON.stringify({ type: "request", id: "r1", method: "GET", path: "/workers" }) + "\n")
    return // the stream stays open
  }
  let body = ""
  req.on("data", (chunk: Buffer) => (body += chunk))
  req.on("end", () => {
    if (url.pathname === "/hub/reply/r1") gotReply(body)
    res.writeHead(204).end() // replies and beats are acknowledged with 204
  })
})
await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve))

new Worker<string>(() => {}, { name: "emails" }).bindQueue()

// The instance dials out; no inbound port is opened. connect() runs until aborted.
const stop = new AbortController()
const client = new HubClient({ url: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`, token: "s3cret" })
const connected = client.connect({ signal: stop.signal })

const workers = JSON.parse(await reply) as Array<{ name: string }>
console.log(`hub got: ${workers.map((w) => w.name).join(",")}`)

stop.abort()
await connected
hub.closeAllConnections()
hub.close()
```

- `connect({ signal })` runs until the signal aborts or a fatal configuration error; it redials with backoff.
- Options: `url`, `token`, `readOnly` (answers every PATCH with 403), `noPayloads` (nulls payloads and results), `insecure` (allows plain `http://` to a non-loopback host), `heartbeatMs`, `onError`, `handler`.
- A hub URL with userinfo is refused. Plain `http://` to a non-loopback host is refused without `insecure`: the token would travel in clear text. No redirect is followed.
- The hub gets everything the REST handler allows. Only TLS and the hub URL prove the hub to the instance. Use `readOnly`/`noPayloads` for hubs you trust less.
- At most 8 requests run at once; a handler that ignores its signal keeps its slot until it returns.

## Runtime limits

- JavaScript runs handlers on one thread. A synchronous CPU-bound handler blocks the event loop, so REST answers, instance reports and hub heartbeats stall until it returns, and a hub drops an instance after 3 missed heartbeats. Liveness guarantees apply to async handlers that yield. Run heavy work in `worker_threads` or a child process and `await` it. Built-in worker-thread execution is not part of this release.
- `Worker.signal` or `stop()` lets running jobs finish; it cannot interrupt a synchronous handler.
- Named workers are removed from the registry `stoppedRetentionMs` (default 60 s) after a stop. NaN and `Infinity` mean the default. A value of 2^31 ms or more overflows `setTimeout` and removes the worker at once (Go keeps it); use 0 to keep it forever.

## Production checklist

- Make handlers idempotent (at-least-once adapters).
- Watch `job.signal` for cancel and `worker.signal` for stop and restart in long handlers. `stop()` aborts `worker.signal`, not `job.signal`.
- Read `errs()` or set `errorHandler`: failures and adapter errors surface there only.
- Mount REST behind authentication. Prefer `nodeListener` behind prefix rules.
- Use `numPendingExact()` for exact backlog, not `numPending`. It re-reads storage; it falls back to the hint only when a `len()` errors, and counts a paused durable queue as 0.
