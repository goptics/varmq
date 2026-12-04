import { ErrWorker, ResultWorker, Worker } from "@goptics/varmq"

// Plain worker: the handler runs once per job; a throw fails the job.
const worker = new Worker<string>((job) => {
  console.log(`processed ${job.data}`)
})
const queue = worker.bindQueue()
queue.add("ada")
queue.add("grace")
await worker.wait()

// Error worker: return an Error to fail the job. The handle reports it.
const errWorker = new ErrWorker<string>((job) => (job.data === "bad" ? new Error("bad input") : null))
const errJob = errWorker.bindQueue().add("bad")
console.log(`failed: ${(await errJob!.err())?.message}`)

// Result worker: the handle resolves with the handler's return value.
const resultWorker = new ResultWorker<number, number>((job) => job.data * 2)
const resultJob = resultWorker.bindQueue().add(21)
console.log(`doubled: ${await resultJob!.result()}`)

console.log(`completed: ${worker.metrics.completed}`)
