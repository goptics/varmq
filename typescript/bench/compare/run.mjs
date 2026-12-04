// varmq-ts vs in-process job queues: p-queue, p-limit, fastq, async.queue, bottleneck.
// Same jobs, same concurrency, same correctness check per library.
//   npm run bench        (node --expose-gc run.mjs)
//   npm run bench:bun    (bun run.mjs)
//   flags: --quick (fewer jobs, 5 rounds)  --only=varmq,p-queue   (partial runs do not write results/)
// Each library in its own process; inside it tinybench times R rounds per scenario
// (1 warm-up, GC before each round, result checked every round).
import PQueue from "p-queue"
import pLimit from "p-limit"
import fastq from "fastq"
import async from "async"
import Bottleneck from "bottleneck"
import { Bench } from "tinybench"
import { ResultWorker, Worker } from "@goptics/varmq"
import { writeFileSync, mkdirSync } from "node:fs"

const quick = process.argv.includes("--quick")
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",")
const R = quick ? 5 : 10
const N = quick ? 50_000 : 200_000
const C = 8
const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.versions.node}`
const gc = globalThis.gc ?? (typeof Bun !== "undefined" ? () => Bun.gc(true) : null)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const expectSum = (n) => (n * (n - 1)) / 2

// Each library: one function per scenario. Each returns a value the harness checks.
const libs = {
  varmq: {
    // fire-and-forget sync handler, wait for drain
    async sync(n) {
      let sum = 0
      const w = new Worker((j) => { sum += j.data }, C)
      const q = w.bindQueue()
      for (let i = 0; i < n; i++) q.add(i)
      await w.wait()
      w.stop()
      return sum
    },
    // all jobs added before the worker runs any, then drained
    async queued(n) {
      let sum = 0
      const w = new Worker((j) => { sum += j.data }, { concurrency: C, autoRun: false })
      const q = w.bindQueue()
      for (let i = 0; i < n; i++) q.add(i)
      w.start()
      await w.wait()
      w.stop()
      return sum
    },
    // async handler with one await, wait for drain
    async asyncJob(n) {
      let sum = 0
      const w = new Worker(async (j) => { await null; sum += j.data }, C)
      const q = w.bindQueue()
      for (let i = 0; i < n; i++) q.add(i)
      await w.wait()
      w.stop()
      return sum
    },
    // caller awaits each job's result
    async results(n) {
      const w = new ResultWorker((j) => j.data * 2, C)
      const q = w.bindQueue()
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = q.add(i).result()
      const out = await Promise.all(ps)
      w.stop()
      return out.reduce((a, b) => a + b, 0) / 2
    },
    // n jobs waiting behind one blocked job: returns release fn
    pending(n, gate) {
      const w = new Worker(async (j) => { if (j.data === -1) await gate }, 1)
      const q = w.bindQueue()
      q.add(-1)
      for (let i = 0; i < n; i++) q.add(i)
      return async () => { await w.wait(); w.stop() }
    },
    async io(n, conc, ms) {
      const w = new Worker(() => sleep(ms), conc)
      const q = w.bindQueue()
      for (let i = 0; i < n; i++) q.add(i)
      await w.wait()
      w.stop()
      return n
    },
  },

  // Same worker, but push(): no handle, no id; the job object is made at dispatch.
  "varmq (push)": {
    async sync(n) {
      let sum = 0
      const w = new Worker((j) => { sum += j.data }, C)
      const q = w.bindQueue()
      for (let i = 0; i < n; i++) q.push(i)
      await w.wait()
      w.stop()
      return sum
    },
    async queued(n) {
      let sum = 0
      const w = new Worker((j) => { sum += j.data }, { concurrency: C, autoRun: false })
      const q = w.bindQueue()
      for (let i = 0; i < n; i++) q.push(i)
      w.start()
      await w.wait()
      w.stop()
      return sum
    },
    async asyncJob(n) {
      let sum = 0
      const w = new Worker(async (j) => { await null; sum += j.data }, C)
      const q = w.bindQueue()
      for (let i = 0; i < n; i++) q.push(i)
      await w.wait()
      w.stop()
      return sum
    },
    pending(n, gate) {
      const w = new Worker(async (j) => { if (j.data === -1) await gate }, 1)
      const q = w.bindQueue()
      q.push(-1)
      for (let i = 0; i < n; i++) q.push(i)
      return async () => { await w.wait(); w.stop() }
    },
    async io(n, conc, ms) {
      const w = new Worker(() => sleep(ms), conc)
      const q = w.bindQueue()
      for (let i = 0; i < n; i++) q.push(i)
      await w.wait()
      w.stop()
      return n
    },
  },

  "p-queue": {
    async sync(n) {
      let sum = 0
      const q = new PQueue({ concurrency: C })
      for (let i = 0; i < n; i++) q.add(() => { sum += i })
      await q.onIdle()
      return sum
    },
    async queued(n) {
      let sum = 0
      const q = new PQueue({ concurrency: C, autoStart: false })
      for (let i = 0; i < n; i++) q.add(() => { sum += i })
      q.start()
      await q.onIdle()
      return sum
    },
    async asyncJob(n) {
      let sum = 0
      const q = new PQueue({ concurrency: C })
      for (let i = 0; i < n; i++) q.add(async () => { await null; sum += i })
      await q.onIdle()
      return sum
    },
    async results(n) {
      const q = new PQueue({ concurrency: C })
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = q.add(() => i * 2)
      return (await Promise.all(ps)).reduce((a, b) => a + b, 0) / 2
    },
    pending(n, gate) {
      const q = new PQueue({ concurrency: 1 })
      q.add(() => gate)
      for (let i = 0; i < n; i++) q.add(() => {})
      return () => q.onIdle()
    },
    async io(n, conc, ms) {
      const q = new PQueue({ concurrency: conc })
      for (let i = 0; i < n; i++) q.add(() => sleep(ms))
      await q.onIdle()
      return n
    },
  },

  "p-limit": {
    // p-limit has no drain: every call returns a promise the caller must keep.
    async sync(n) {
      let sum = 0
      const limit = pLimit(C)
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = limit(() => { sum += i })
      await Promise.all(ps)
      return sum
    },
    // no pause; every call is queued anyway (handlers run in later microtasks)
    async queued(n) {
      return this.sync(n)
    },
    async asyncJob(n) {
      let sum = 0
      const limit = pLimit(C)
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = limit(async () => { await null; sum += i })
      await Promise.all(ps)
      return sum
    },
    async results(n) {
      const limit = pLimit(C)
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = limit(() => i * 2)
      return (await Promise.all(ps)).reduce((a, b) => a + b, 0) / 2
    },
    pending(n, gate) {
      const limit = pLimit(1)
      const ps = [limit(() => gate)]
      for (let i = 0; i < n; i++) ps.push(limit(() => {}))
      return () => Promise.all(ps)
    },
    async io(n, conc, ms) {
      const limit = pLimit(conc)
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = limit(() => sleep(ms))
      await Promise.all(ps)
      return n
    },
  },

  fastq: {
    async sync(n) {
      let sum = 0
      const q = fastq((x, cb) => { sum += x; cb(null) }, C)
      for (let i = 0; i < n; i++) q.push(i) // a free slot runs the job inside push(): nothing queues
      // drain only after the loop: set before it, fastq calls it after every inline job
      if (!q.idle()) await new Promise((r) => (q.drain = r)) // callback API has no drained()
      return sum
    },
    // promise API: with the callback API a sync cb starts the next queued job in the same
    // stack, and a 50k backlog overflows it (RangeError)
    async queued(n) {
      let sum = 0
      const q = fastq.promise(async (x) => { sum += x }, C)
      q.pause()
      for (let i = 0; i < n; i++) q.push(i)
      q.resume()
      await q.drained()
      return sum
    },
    async asyncJob(n) {
      let sum = 0
      const q = fastq.promise(async (x) => { await null; sum += x }, C)
      for (let i = 0; i < n; i++) q.push(i)
      await q.drained()
      return sum
    },
    async results(n) {
      const q = fastq.promise(async (x) => x * 2, C)
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = q.push(i)
      return (await Promise.all(ps)).reduce((a, b) => a + b, 0) / 2
    },
    pending(n, gate) {
      const q = fastq.promise(async (x) => { if (x === -1) await gate }, 1)
      q.push(-1)
      for (let i = 0; i < n; i++) q.push(i)
      return () => q.drained()
    },
    async io(n, conc, ms) {
      const q = fastq.promise(() => sleep(ms), conc)
      for (let i = 0; i < n; i++) q.push(i)
      await q.drained()
      return n
    },
  },

  "async.queue": {
    async sync(n) {
      let sum = 0
      const q = async.queue((x, cb) => { sum += x; cb() }, C)
      for (let i = 0; i < n; i++) q.push(i)
      await q.drain()
      return sum
    },
    async queued(n) {
      let sum = 0
      const q = async.queue((x, cb) => { sum += x; cb() }, C)
      q.pause()
      for (let i = 0; i < n; i++) q.push(i)
      const done = q.drain()
      q.resume()
      await done
      return sum
    },
    async asyncJob(n) {
      let sum = 0
      const q = async.queue(async (x) => { await null; sum += x }, C)
      for (let i = 0; i < n; i++) q.push(i)
      await q.drain()
      return sum
    },
    async results(n) {
      const q = async.queue(async (x) => x * 2, C)
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = q.pushAsync(i)
      return (await Promise.all(ps)).reduce((a, b) => a + b, 0) / 2
    },
    pending(n, gate) {
      const q = async.queue(async (x) => { if (x === -1) await gate }, 1)
      q.push(-1)
      for (let i = 0; i < n; i++) q.push(i)
      return () => (q.idle() ? Promise.resolve() : q.drain())
    },
    async io(n, conc, ms) {
      const q = async.queue(async () => { await sleep(ms) }, conc) // must be an AsyncFunction, else async treats it as callback style
      for (let i = 0; i < n; i++) q.push(i)
      await q.drain()
      return n
    },
  },

  bottleneck: {
    // Rate limiter on timers: ~2 ms per job here, so CPU scenarios use fewer jobs and rounds; compare by throughput.
    maxN: 2_000,
    maxRounds: 5,
    async sync(n) {
      let sum = 0
      const l = new Bottleneck({ maxConcurrent: C })
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = l.schedule(() => { sum += i; return Promise.resolve() })
      await Promise.all(ps)
      return sum
    },
    // no pause; every job is scheduled on timers anyway
    async queued(n) {
      return this.sync(n)
    },
    async asyncJob(n) {
      let sum = 0
      const l = new Bottleneck({ maxConcurrent: C })
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = l.schedule(async () => { await null; sum += i })
      await Promise.all(ps)
      return sum
    },
    async results(n) {
      const l = new Bottleneck({ maxConcurrent: C })
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = l.schedule(() => Promise.resolve(i * 2))
      return (await Promise.all(ps)).reduce((a, b) => a + b, 0) / 2
    },
    pending(n, gate) {
      const l = new Bottleneck({ maxConcurrent: 1 })
      const ps = [l.schedule(() => gate)]
      for (let i = 0; i < n; i++) ps.push(l.schedule(() => Promise.resolve()))
      return () => Promise.all(ps)
    },
    async io(n, conc, ms) {
      const l = new Bottleneck({ maxConcurrent: conc })
      const ps = new Array(n)
      for (let i = 0; i < n; i++) ps[i] = l.schedule(() => sleep(ms))
      await Promise.all(ps)
      return n
    },
  },
}

const names = Object.keys(libs).filter((n) => !only || only.includes(n))
// Jobs a library runs in the CPU scenarios (bottleneck gets fewer).
const jobsFor = (name) => Math.min(N, libs[name].maxN ?? N)

const S = [
  ["sync", "sync jobs added in a loop, wait for drain (fastq runs each one inside push(): no queueing)", (l, n) => l.sync(n), expectSum],
  ["queued", "queued burst: all jobs added while paused, then drained (sync handler; p-limit and bottleneck have no pause and queue every job anyway)", (l, n) => l.queued(n), expectSum],
  ["asyncJob", "async jobs (one await each), wait for drain", (l, n) => l.asyncJob(n), expectSum],
  ["results", "caller awaits every job's result", (l, n) => l.results(n), expectSum],
  ["io", "2,000 jobs sleeping 1 ms, concurrency 100 (ideal ~20 ms)", (l, n) => l.io(n, 100, 1), (n) => n, 2000],
]

// Child: one library, its own process, so no other library's heap, GC or JIT state leaks in.
async function child(name) {
  const out = { jobs: {}, jobsPerSec: {}, rme: {}, p50PerSec: {}, rounds: {}, bytesPerJob: null }
  const rounds = Math.min(R, libs[name].maxRounds ?? R)
  for (const [key, , fn, want, fixedN] of S) {
    if (!libs[name][key]) continue // no such scenario for this library
    const n = fixedN ?? jobsFor(name)
    // one Bench per scenario: Bench.run() warms up every task before timing any of them
    const bench = new Bench({ iterations: rounds, time: 0, warmupIterations: 1, warmupTime: 0, throws: true })
    bench.add(key, async () => {
      const got = await fn(libs[name], n)
      if (got !== want(n)) throw new Error(`${name} ${key}: got ${got}, want ${want(n)}`)
    }, { async: true, beforeEach: () => gc?.() }) // hooks run outside the timed call
    await bench.run()
    const { latency } = bench.tasks[0].result // ms per round
    out.jobs[key] = n
    out.p50PerSec[key] = n / (latency.p50 / 1000)
    out.jobsPerSec[key] = n / (latency.mean / 1000)
    out.rme[key] = latency.rme // 95% CI half-width of the mean, % of the mean
    out.rounds[key] = latency.samplesCount
  }
  if (gc) {
    const n = jobsFor(name)
    let open
    const gate = new Promise((r) => (open = r))
    gc(); gc()
    const before = process.memoryUsage().heapUsed
    const finish = libs[name].pending(n, gate)
    gc(); gc()
    out.bytesPerJob = (process.memoryUsage().heapUsed - before) / n
    open()
    await finish()
  }
  return out
}

const childArg = process.argv.find((a) => a.startsWith("--child="))
if (childArg) {
  process.stdout.write(JSON.stringify(await child(childArg.slice(8))))
  process.exit(0)
}

const { execFileSync } = await import("node:child_process")
const { fileURLToPath } = await import("node:url")
const per = {}
for (const name of names) {
  const args = [...process.execArgv, fileURLToPath(import.meta.url), `--child=${name}`, ...(quick ? ["--quick"] : [])]
  process.stderr.write(`running ${name}...\n`)
  per[name] = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8", maxBuffer: 1 << 20 }))
}

const fmtRate = (r) => (r >= 1e6 ? `${(r / 1e6).toFixed(2)}M/s` : r >= 1e3 ? `${Math.round(r / 1e3)}K/s` : `${Math.round(r)}/s`)
const results = { runtime, jobs: N, concurrency: C, rounds: R, isolated: true, libraries: per }
console.log(`# varmq-ts vs job queues — ${runtime}, ${N.toLocaleString()} jobs, concurrency ${C}, tinybench ${R} rounds (bottleneck 5), one process per library`)
console.log(`\nmedian = jobs / median round time (ranks the table). mean ± = jobs / mean round time, 95% confidence interval. "within noise": mean intervals overlap with the fastest.`)

for (const [key, title] of S) {
  const rate = (n) => per[n].p50PerSec[key]
  const mean = (n) => per[n].jobsPerSec[key]
  const rme = (n) => per[n].rme[key]
  const has = names.filter((n) => rate(n) !== undefined)
  const top = has.reduce((a, b) => (rate(b) > rate(a) ? b : a))
  const vs = (name) => {
    if (name === top) return "fastest"
    const slower = `${(rate(top) / rate(name)).toFixed(2)}x slower`
    // ponytail: interval overlap, not a significance test; enough to flag a tie
    const overlap = mean(top) * (1 - rme(top) / 100) <= mean(name) * (1 + rme(name) / 100)
    return overlap ? `${slower}, within noise` : slower
  }
  console.log(`\n### ${title}\n\n| library | jobs | median | mean ± | vs fastest |\n| --- | --- | --- | --- | --- |`)
  for (const name of [...has].sort((a, b) => rate(b) - rate(a))) {
    console.log(`| ${name} | ${per[name].jobs[key].toLocaleString()} | ${fmtRate(rate(name))} | ${fmtRate(mean(name))} ± ${rme(name).toFixed(1)}% | ${vs(name)} |`)
  }
}

if (names.every((n) => per[n].bytesPerJob !== null)) {
  const bytes = (n) => per[n].bytesPerJob
  const best = Math.min(...names.map(bytes))
  console.log(`\n### Heap per waiting job (jobs queued behind one blocked job)\n\n| library | bytes/job | vs smallest |\n| --- | --- | --- |`)
  for (const name of [...names].sort((a, b) => bytes(a) - bytes(b))) {
    console.log(`| ${name} | ${bytes(name).toFixed(0)} | ${(bytes(name) / best).toFixed(2)}x |`)
  }
} else console.log("\n(memory skipped: run with --expose-gc)")

// only a full run replaces the published numbers
if (!quick && !only) {
  mkdirSync(new URL("./results/", import.meta.url), { recursive: true })
  const file = new URL(`./results/${runtime.split(" ")[0]}.json`, import.meta.url)
  writeFileSync(file, JSON.stringify(results, null, 2))
  console.log(`\nraw: ${file.pathname}`)
}
