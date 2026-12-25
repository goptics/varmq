import { randomBytes } from "node:crypto"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { HubClient, Worker } from "@goptics/varmq"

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
