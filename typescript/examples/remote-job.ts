import { openResultJob, ProducerResultQueue, ResultWorker } from "@goptics/varmq"
import { FakeStore } from "./fake-store.ts"

// One shared store. In production it is Redis or SQLite behind an adapter.
const store = new FakeStore()

// Consumer process: a result worker over the store.
const worker = new ResultWorker<number, number>((job) => job.data * 2)
worker.withQueue(store)

// Producer process: no worker, only a handle on the same store.
const producer = new ProducerResultQueue<number, number>(store)
const job = await producer.add(21, { jobId: "job-1" })
console.log(`result: ${await job!.result()}`)

// Any process can open a job by storage and id and read its outcome.
const reopened = openResultJob<number>(store, "job-1")
console.log(`reopened: ${await reopened.result()}`)
reopened.close()

await worker.stopAndWait()
