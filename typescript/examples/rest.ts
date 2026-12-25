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
