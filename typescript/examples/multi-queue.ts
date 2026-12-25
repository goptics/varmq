import { Worker } from "@goptics/varmq"

// One worker can read from several queues. With one slot and the
// round-robin strategy the sources take turns.
const order: string[] = []
const worker = new Worker<string>((job) => void order.push(job.data), {
  concurrency: 1,
  strategy: "round-robin",
  autoRun: false,
})
const a = worker.bindQueue()
const b = worker.bindQueue()
a.add("a1")
a.add("a2")
b.add("b1")
b.add("b2")

worker.start()
await worker.wait()
console.log(`order: ${order.join(",")}`)
