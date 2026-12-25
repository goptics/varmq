import { Worker } from "@goptics/varmq"
import { FakeStore } from "./fake-store.ts"

// Durable queues take any IPersistentQueue adapter. Their add() and len()
// are async: the adapter does I/O.
const store = new FakeStore()
const worker = new Worker<string>((job) => {
  console.log(`done ${job.data}`)
})
const queue = worker.withQueue(store)

await queue.add("a")
await queue.add("b")
await worker.wait()

// numPending is a synchronous hint; numPendingExact reads the storage.
console.log(`pending exact: ${await worker.numPendingExact()}`)
console.log(`stored: ${await queue.len()}`)
await worker.stopAndWait()
