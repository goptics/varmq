import { ErrWorker, JobCancelledError, ProducerErrQueue } from "@goptics/varmq"
import { FakeStore } from "./fake-store.ts"

// In memory: the handler watches job.signal; cancel() aborts it.
const worker = new ErrWorker<string>(async (job) => {
  await new Promise((_, reject) => job.signal.addEventListener("abort", () => reject(new JobCancelledError())))
  return null
})
const job = worker.bindQueue().add("work")!
await new Promise((resolve) => setTimeout(resolve, 10)) // let the handler start
await job.cancel()
console.log(`memory: ${((await job.err()) as Error).constructor.name}`)

// Durable: the producer cancels by id. The store marks the job, the worker
// that owns it aborts its signal, and the outcome is "cancelled".
const store = new FakeStore()
const durable = new ErrWorker<string>(async (job) => {
  await new Promise((_, reject) => job.signal.addEventListener("abort", () => reject(new JobCancelledError())))
  return null
})
durable.withQueue(store)
const remote = await new ProducerErrQueue<string>(store).add("work", { jobId: "j1" })
await new Promise((resolve) => setTimeout(resolve, 10))
await remote!.cancel()
console.log(`durable: ${((await remote!.err()) as Error).constructor.name}`)
