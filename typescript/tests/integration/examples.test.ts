import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { expected, helpers } from "../examples-expected.ts"
// The package by name, like the example: one module instance of the error classes.
import { ErrWorker, JobAlreadyClosedError, ProducerErrQueue } from "@goptics/varmq"
import { FakeStore } from "../../examples/fake-store.ts"
import { projectRoot } from "../helpers.ts"

const root = projectRoot()
const examplesDir = path.join(root, "examples")
const docsDir = path.join(root, "docs")
const isBun = "Bun" in globalThis
const slow = { timeout: 120_000 }

const read = (...p: string[]): string => readFileSync(path.join(root, ...p), "utf8")
const norm = (s: string): string => s.replace(/\s+/g, " ").trim()
const docFiles = ["README.md", "docs/workers-and-queues.md", "docs/persistence.md", "docs/workflows.md", "docs/operations.md", "docs/migration-v1-11.md"]

describe("examples run", () => {
  test("dist is built (examples import the package by name)", () => {
    assert.ok(existsSync(path.join(root, "dist", "index.js")), "run npm run build first")
  })

  for (const [file, lines] of Object.entries(expected)) {
    test(`${file} prints its documented output`, slow, () => {
      const script = path.join(examplesDir, file)
      assert.ok(existsSync(script), `examples/${file} missing`)
      const args = isBun ? [script] : ["--experimental-strip-types", "--no-warnings", script]
      const r = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 60_000 })
      assert.equal(r.status, 0, `exit ${r.status}\n${r.stderr}`)
      assert.equal(r.stderr, "", "no stderr noise")
      assert.deepEqual(r.stdout.trimEnd().split("\n"), lines)
    })
  }

  test("every file in examples/ is a tested example or a listed helper", () => {
    const files = existsSync(examplesDir) ? readdirSync(examplesDir).filter((f) => f.endsWith(".ts")) : []
    assert.ok(files.length > 0, "examples/ is empty")
    for (const f of files) assert.ok(f in expected || helpers.includes(f), `untested example: ${f}`)
  })
})

describe("documentation", () => {
  test("every documentation file exists", () => {
    for (const f of [...docFiles, "LICENSE"]) assert.ok(existsSync(path.join(root, f)), `${f} missing`)
  })

  test("every ts code block in the docs is a verbatim piece of a runnable example", () => {
    const sources = existsSync(examplesDir)
      ? readdirSync(examplesDir).filter((f) => f.endsWith(".ts")).map((f) => norm(read("examples", f)))
      : []
    let blocks = 0
    for (const f of docFiles.filter((d) => existsSync(path.join(root, d)))) {
      for (const m of read(f).matchAll(/```ts\n([\s\S]*?)```/g)) {
        blocks++
        const code = norm(m[1]!)
        assert.ok(sources.some((s) => s.includes(code)), `${f}: ts block is not in any example:\n${m[1]}`)
      }
    }
    assert.ok(blocks >= 8, `expected the docs to quote examples, found ${blocks} blocks`)
  })

  test("relative links resolve", () => {
    for (const f of docFiles.filter((d) => existsSync(path.join(root, d)))) {
      for (const m of read(f).matchAll(/\]\((?!https?:|#)([^)#]+)(#[^)]*)?\)/g)) {
        const target = path.resolve(path.dirname(path.join(root, f)), m[1]!)
        assert.ok(existsSync(target), `${f}: broken link ${m[1]}`)
      }
    }
  })

  test("the carried documentation points are covered", () => {
    const all = docFiles.filter((d) => existsSync(path.join(root, d))).map((d) => read(d)).join("\n")
    const points: Array<[string, RegExp]> = [
      ["queueId()/scopeId() for workflow tasks", /queueId\(\)[\s\S]*scopeId\(\)|scopeId\(\)[\s\S]*queueId\(\)/],
      ["held missing-store task blocks wait()", /missing[- ]store[\s\S]{0,400}wait\(\)/i],
      ["Source.exactLen interface break", /Source\.exactLen/],
      ["exactLen failure falls back to the hint", /exactLen[\s\S]{0,600}(falls? back|fallback)[\s\S]{0,80}hint/i],
      ["honest adapter len()", /honest[\s\S]{0,60}len\(\)|len\(\)[\s\S]{0,120}honest/i],
      ["generated ids are not offered for dedup", /generated id[\s\S]{0,200}(never|not)[\s\S]{0,40}dedup/i],
      ["add() propagates an enqueue rejection", /enqueue[\s\S]{0,80}reject[\s\S]{0,200}add\(\)|add\(\)[\s\S]{0,200}rejects?[\s\S]{0,100}enqueue/i],
      ["throwing toJSON is no result", /toJSON[\s\S]{0,200}no result/i],
      ["64 KiB counts JSON.stringify UTF-8 bytes", /64 KiB[\s\S]{0,300}JSON\.stringify[\s\S]{0,300}U\+2028/],
      ["Bun.serve normalizes request.url", /Bun\.serve[\s\S]{0,300}normali[sz]/],
      ["nodeListener keeps the raw target", /nodeListener/],
      ["refused cancelled finish leaves the job closed without ack", /refused[\s\S]{0,60}cancel[\s\S]{0,300}(without|no) ack/i],
      ["synchronous CPU-bound handlers block the event loop", /CPU-bound[\s\S]{0,400}(REST|heartbeat)/i],
      ["sync memory facades vs async durable facades", /synchronous[\s\S]{0,300}durable[\s\S]{0,300}(async|Promise)/i],
      ["numPending hint vs numPendingExact", /numPending\b[\s\S]{0,300}numPendingExact\(\)/],
      ["job.signal for cancel, worker.signal for stop and restart", /`job\.signal`[^.]{0,40}\bcancel\b[^.]{0,60}`worker\.signal`[^.]{0,40}\bstop\b/],
      ["queue len is storage only", /len[\s\S]{0,120}storage only|storage only[\s\S]{0,120}len/i],
    ]
    for (const [what, re] of points) assert.match(all, re, `not documented: ${what}`)
  })

  test("the license is MIT, Fahim Faisaal", () => {
    const license = existsSync(path.join(root, "LICENSE")) ? read("LICENSE") : ""
    assert.match(license, /^MIT License/)
    assert.match(license, /Copyright \(c\) 2025 Fahim Faisaal/)
  })

  test("config docs do not call generated ids dedup ids", () => {
    const cfg = read("src", "config.ts")
    assert.doesNotMatch(cfg, /behaves like a given one/)
    assert.doesNotMatch(cfg, /deduplicates by id, so it must produce globally unique/)
    assert.match(cfg, /never offered for dedup/)
  })
})

describe("FakeStore follows the contracts it claims", () => {
  test("cancelling an ended job through a detached RemoteJob yields JobAlreadyClosedError", async () => {
    const store = new FakeStore()
    const job = (await new ProducerErrQueue<string>(store).add("x", { jobId: "j1" }))!
    // A handle that saw the outcome answers itself; a detached one asks the store.
    job.close()
    const worker = new ErrWorker<string>(() => null)
    worker.withQueue(store)
    await worker.wait()
    assert.equal(store.outcomes.get("j1")?.state, "completed")
    await assert.rejects(job.cancel(), JobAlreadyClosedError)
    await worker.stopAndWait()
  })

  test("docs do not claim more contracts than FakeStore implements", () => {
    assert.doesNotMatch(read("docs", "persistence.md"), /implements every contract/)
    assert.doesNotMatch(read("README.md"), /Contract-faithful/)
  })

  test("waits are documented as re-reading storage with the hint only as a len() error fallback", () => {
    const text = [read("docs", "workers-and-queues.md"), read("docs", "persistence.md"), read("docs", "operations.md")].join("\n")
    assert.doesNotMatch(text, /stale hint never ends a wait/)
    assert.match(text, /paused durable queue[\s\S]{0,120}count as 0/i)
    assert.doesNotMatch(read("docs", "operations.md"), /request body none/)
    assert.match(read("docs", "operations.md"), /maxBodyBytes/)
  })
})
