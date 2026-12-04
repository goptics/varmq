import { Worker } from "@goptics/varmq"

// autoRun: false keeps the worker idle until start(), so all three jobs are
// queued before the first one is picked. Lower number = served first.
const worker = new Worker<string>((job) => {
  console.log(job.data)
}, { autoRun: false })
const queue = worker.bindPriorityQueue()

queue.add("background", 10)
queue.add("urgent", 0)
queue.add("normal", 5)

worker.start()
await worker.wait()
