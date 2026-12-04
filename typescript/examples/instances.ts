import { reportInstances, setInstanceId, Worker } from "@goptics/varmq"
import type { InstanceRecord, InstanceRegistry } from "@goptics/varmq"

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
