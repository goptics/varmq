// Dispatch throughput bench: plain timing loop, public API only.
//   node --experimental-transform-types bench/dispatch.bench.ts
//   bun bench/dispatch.bench.ts
// Compare runs on one machine only; not a claim about Go throughput.
import { Topic, Worker } from "../src/index.ts"
import type { IPersistentQueue, PendingItem } from "../src/index.ts"

const rounds = 5
const quick = process.argv.includes("--quick")

/** An in-memory acknowledgeable store; with `batch` it also pops many items per call. */
class Store implements IPersistentQueue {
  items: Array<{ payload: string; id: string }> = []
  pending = new Map<string, string>()
  #seq = 0
  pops = 0

  constructor(batch: boolean) {
    if (batch) {
      ;(this as unknown as { dequeueBatchWithAckIds: Store["popMany"] }).dequeueBatchWithAckIds = this.popMany.bind(this)
    }
  }

  popMany(max: number): Promise<{ items: PendingItem[]; remaining: number }> {
    this.pops++
    const out: PendingItem[] = []
    while (out.length < max && this.items.length > 0) {
      const item = this.items.shift()!
      const ackId = `a${this.#seq++}`
      this.pending.set(ackId, item.payload)
      out.push({ payload: item.payload, ackId })
    }
    return Promise.resolve({ items: out, remaining: this.items.length })
  }

  enqueue(payload: string, id: string): Promise<boolean> {
    this.items.push({ payload, id })
    return Promise.resolve(true)
  }
  async dequeue(): Promise<PendingItem | null> {
    this.pops++
    return (await this.popMany(1)).items[0] ?? null
  }
  // An unknown or settled ack id is success too: false only on refusal.
  acknowledge(ackId: string): Promise<boolean> {
    this.pending.delete(ackId)
    return Promise.resolve(true)
  }
  reject(ackId: string): Promise<boolean> {
    this.pending.delete(ackId)
    return Promise.resolve(true)
  }
  len(): Promise<number> {
    return Promise.resolve(this.items.length + this.pending.size)
  }
  purge(): Promise<void> {
    this.items = []
    return Promise.resolve()
  }
  close(): Promise<void> {
    return Promise.resolve()
  }
}

interface Scenario {
  name: string
  jobs: number
  run: (jobs: number) => Promise<void>
}

const n = quick ? 0.1 : 1
const scenarios: Scenario[] = [
  {
    name: "memory, sync handler, concurrency 1",
    jobs: 200_000 * n,
    run: async (jobs) => {
      let done = 0
      const w = new Worker<number>(() => void done++, { concurrency: 1, autoRun: false })
      const q = w.bindQueue()
      for (let i = 0; i < jobs; i++) q.add(i)
      w.start()
      await w.wait()
      w.stop()
      if (done !== jobs) throw new Error(`ran ${done}`)
    },
  },
  {
    name: "memory, sync handler, concurrency 24",
    jobs: 200_000 * n,
    run: async (jobs) => {
      let done = 0
      const w = new Worker<number>(() => void done++, { concurrency: 24, autoRun: false })
      const q = w.bindQueue()
      for (let i = 0; i < jobs; i++) q.add(i)
      w.start()
      await w.wait()
      w.stop()
      if (done !== jobs) throw new Error(`ran ${done}`)
    },
  },
  {
    name: "memory, async handler (1 microtask), concurrency 8",
    jobs: 100_000 * n,
    run: async (jobs) => {
      let done = 0
      const w = new Worker<number>(async () => {
        await Promise.resolve()
        done++
      }, { concurrency: 8, autoRun: false })
      const q = w.bindQueue()
      for (let i = 0; i < jobs; i++) q.add(i)
      w.start()
      await w.wait()
      w.stop()
      if (done !== jobs) throw new Error(`ran ${done}`)
    },
  },
  {
    name: "memory, add while running (autoRun), concurrency 4",
    jobs: 100_000 * n,
    run: async (jobs) => {
      let done = 0
      const w = new Worker<number>(() => void done++, 4)
      const q = w.bindQueue()
      for (let i = 0; i < jobs; i++) q.add(i)
      await w.wait()
      w.stop()
      if (done !== jobs) throw new Error(`ran ${done}`)
    },
  },
  {
    name: "memory, 1 ms timer handler, concurrency 64 (latency bound)",
    jobs: 2_000,
    run: async (jobs) => {
      let done = 0
      const w = new Worker<number>(
        () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              done++
              resolve()
            }, 1),
          ),
        { concurrency: 64, autoRun: false },
      )
      const q = w.bindQueue()
      for (let i = 0; i < jobs; i++) q.add(i)
      w.start()
      await w.wait()
      w.stop()
      if (done !== jobs) throw new Error(`ran ${done}`)
    },
  },
  {
    name: "topic fan-out, one subscriber, concurrency 4",
    jobs: 100_000 * n,
    run: async (jobs) => {
      let done = 0
      const w = new Worker<number>(() => void done++, { concurrency: 4, autoRun: false })
      const topic = new Topic<number>()
      w.withTopic(topic)
      for (let i = 0; i < jobs; i++) topic.publish(i)
      w.start()
      await w.wait()
      w.stop()
      if (done !== jobs) throw new Error(`ran ${done}`)
    },
  },
  ...[false, true].map((batch) => ({
    name: `persistent store, ${batch ? "batch-capable" : "single pop"}, concurrency 16`,
    jobs: 20_000 * n,
    run: async (jobs: number) => {
      let done = 0
      const store = new Store(batch)
      const w = new Worker<number>(() => void done++, { concurrency: 16, autoRun: false })
      const q = w.withQueue(store)
      for (let i = 0; i < jobs; i++) await q.add(i)
      w.start()
      await w.wait()
      w.stop()
      if (done !== jobs) throw new Error(`ran ${done}`)
    },
  })),
  {
    name: "pause and resume every 5000 jobs (tail parking), concurrency 1",
    jobs: 100_000 * n,
    run: async (jobs) => {
      let done = 0
      const w: Worker<number> = new Worker<number>(
        () => {
          if (++done % 5000 === 0) {
            w.pause()
            setImmediate(() => w.isPaused && w.resume())
          }
        },
        { concurrency: 1, autoRun: false },
      )
      const q = w.bindQueue()
      for (let i = 0; i < jobs; i++) q.add(i)
      w.start()
      while (done < jobs) await new Promise((r) => setImmediate(r))
      await w.wait()
      w.stop()
    },
  },
]

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]!
}

const runtime = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined" ? "bun" : "node"
console.log(`# runtime ${runtime} ${process.version}, ${rounds} rounds (median), jobs/s`)
const results: Record<string, number> = {}
for (const s of scenarios) {
  await s.run(Math.min(s.jobs, 2000))
  const rates: number[] = []
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now()
    await s.run(s.jobs)
    rates.push(s.jobs / ((performance.now() - t0) / 1000))
  }
  results[s.name] = Math.round(median(rates))
  console.log(`${s.name.padEnd(64)} ${String(results[s.name]).padStart(10)}`)
}
if (process.argv.includes("--json")) console.log(JSON.stringify({ runtime, results }))
