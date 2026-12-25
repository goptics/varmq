import { Worker } from "@goptics/varmq"

let processed = 0
const worker = new Worker<number>(() => void processed++)
const queue = worker.bindQueue()

// pause() lets running jobs finish, then holds the rest in the queue.
queue.add(1)
worker.pause()
await worker.waitUntilPaused()
console.log(`paused: ${worker.status}`)
queue.add(2)
console.log(`pending while paused: ${worker.numPending}`)

worker.resume()
await worker.wait()
console.log(`after resume: ${processed} processed`)

// The pool size can change while the worker runs.
worker.tunePool(4)
console.log(`concurrency: ${worker.numConcurrency}`)

// A queue pauses on its own, apart from the worker.
await queue.pause()
console.log(`queue paused: ${queue.isPaused}`)
await queue.resume()

// Waits take an AbortSignal; stopAndWait finishes running jobs first.
await worker.stopAndWait({ signal: AbortSignal.timeout(1000) })
console.log(`stopped: ${worker.status}`)
