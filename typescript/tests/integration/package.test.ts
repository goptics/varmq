import { after, before, describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { expected } from "../examples-expected.ts"
import { projectRoot } from "../helpers.ts"

const root = projectRoot()
const slow = { timeout: 240_000 }
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Record<string, any>

let work = ""
let project = ""
let files: string[] = []

const env = (): NodeJS.ProcessEnv => ({
  ...process.env,
  npm_config_cache: path.join(work, "npm-cache"),
  npm_config_update_notifier: "false",
  npm_config_audit: "false",
  npm_config_fund: "false",
})

function run(cmd: string, args: string[], cwd: string): { status: number | null; out: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: env(), timeout: 180_000 })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}

const hasBun = spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0
const runtimes: Array<[string, string[]]> = [["node", ["--experimental-strip-types", "--no-warnings"]]]
if (hasBun) runtimes.push(["bun", []])

before(() => {
  work = mkdtempSync(path.join(tmpdir(), "varmq-pack-"))
  const packed = run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", work], root)
  assert.equal(packed.status, 0, packed.out)
  // npm 12 prints an object keyed by package name; older npm prints an array.
  type PackInfo = { filename: string; files: Array<{ path: string }> }
  const parsed = JSON.parse(packed.out.slice(packed.out.search(/^[{[]/m))) as PackInfo[] | Record<string, PackInfo>
  const info = Array.isArray(parsed) ? parsed[0]! : Object.values(parsed)[0]!
  files = info.files.map((f) => f.path)
  project = path.join(work, "app")
  mkdirSync(path.join(project, "node_modules"), { recursive: true })
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "smoke", private: true, type: "module" }))
  const install = run(
    "npm",
    ["install", "--offline", "--ignore-scripts", "--no-package-lock", "--no-audit", "--no-fund", path.join(work, info.filename)],
    project,
  )
  assert.equal(install.status, 0, install.out)
})

after(() => {
  if (work) rmSync(work, { recursive: true, force: true })
})

describe("package metadata", () => {
  test("zero runtime dependencies, MIT, ESM exports to built files", () => {
    assert.equal(pkg.name, "@goptics/varmq")
    assert.equal(pkg.license, "MIT")
    assert.equal(pkg.type, "module")
    assert.deepEqual(pkg.dependencies ?? {}, {})
    assert.deepEqual(pkg.peerDependencies ?? {}, {})
    assert.deepEqual(pkg.exports, {
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./testing": { types: "./dist/testing.d.ts", default: "./dist/testing.js" },
    })
    assert.equal(pkg.types, "./dist/index.d.ts")
    assert.ok(pkg.engines?.node && pkg.engines?.bun)
    for (const f of [pkg.main, pkg.module, pkg.types]) assert.ok(existsSync(path.join(root, f)), `${f} missing; run npm run build`)
  })

  test("the root export never loads node:test; ./testing does", () => {
    // Follows relative static and dynamic imports through dist.
    const reaches = (entry: string, needle: string): boolean => {
      const seen = new Set<string>()
      const walk = (file: string): boolean => {
        if (seen.has(file)) return false
        seen.add(file)
        const src = readFileSync(file, "utf8")
        if (src.includes(`"${needle}"`)) return true
        for (const m of src.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g)) {
          if (walk(path.resolve(path.dirname(file), m[1]!))) return true
        }
        return false
      }
      return walk(path.join(root, entry))
    }
    assert.equal(reaches("dist/index.js", "node:test"), false)
    assert.equal(reaches("dist/testing.js", "node:test"), true, "positive control")
    assert.ok(reaches("dist/index.js", "node:os"), "the walk follows imports (instance.js uses node:os)")
  })

  test("every package script that names a file names one that exists", () => {
    for (const [name, cmd] of Object.entries<string>(pkg.scripts)) {
      for (const m of cmd.matchAll(/\b(?:examples|bench)\/[\w./-]+\.ts/g)) assert.ok(existsSync(path.join(root, m[0])), `script ${name}: ${m[0]}`)
    }
  })

  test("the tarball ships dist, docs, examples, spec, README and LICENSE only", () => {
    for (const f of ["package.json", "README.md", "LICENSE", "dist/index.js", "dist/index.d.ts", "docs/migration-v1-11.md", "examples/basic.ts"]) {
      assert.ok(files.includes(f), `tarball lacks ${f}`)
    }
    for (const f of files) {
      assert.match(f, /^(package\.json|README\.md|LICENSE|dist\/|docs\/[\w-]+\.md$|examples\/|spec\/)/, `unexpected file in tarball: ${f}`)
    }
    assert.ok(!files.some((f) => f.startsWith("docs/superpowers") || f.endsWith(".test.js")))
  })

  test("the packed package.json has no dependencies", () => {
    const packed = JSON.parse(readFileSync(path.join(project, "node_modules/@goptics/varmq/package.json"), "utf8")) as Record<string, any>
    assert.equal(packed.dependencies, undefined)
    assert.deepEqual(readdirSync(path.join(project, "node_modules")).filter((d) => d !== ".package-lock.json").sort(), ["@goptics"])
  })
})

describe("packed install imports on Node and Bun", () => {
  const smoke = `
    import * as v from "@goptics/varmq"
    const seen = []
    const w = new v.Worker((job) => { seen.push(job.data) })
    const q = w.bindQueue()
    q.add("a"); q.add("b")
    await w.wait()
    const r = new v.RestHandler()
    const res = await r.fetch(new Request("http://x/health"))
    console.log(JSON.stringify({ seen, health: res.status, worker: typeof v.Worker, workflow: typeof v.Workflow, hub: typeof v.HubClient }))
  `
  for (const [cmd, flags] of runtimes) {
    test(`${cmd}: built exports load and run`, slow, () => {
      writeFileSync(path.join(project, "smoke.mjs"), smoke)
      const r = run(cmd, [...flags, "smoke.mjs"], project)
      assert.equal(r.status, 0, r.out)
      assert.deepEqual(JSON.parse(r.out.trim()), { seen: ["a", "b"], health: 200, worker: "function", workflow: "function", hub: "function" })
    })
  }

  test("node: the testing subpath loads from the packed install", slow, () => {
    writeFileSync(
      path.join(project, "testing.mjs"),
      `import * as t from "@goptics/varmq/testing"; console.log(JSON.stringify(Object.keys(t)))`,
    )
    const r = run("node", ["testing.mjs"], project)
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(JSON.parse(r.out.trim()), ["persistentContract"])
  })

  test("the public root exports hide the workflow, inspection and scheduler internals", () => {
    writeFileSync(
      path.join(project, "keys.mjs"),
      `import * as v from "@goptics/varmq"; console.log(JSON.stringify(Object.keys(v)))`,
    )
    const keys = JSON.parse(run("node", ["keys.mjs"], project).out.trim()) as string[]
    for (const gone of ["planHash", "refusedPromotion", "queueRegistry", "clearMemWorkflowStores"]) {
      assert.ok(!keys.includes(gone), `${gone} is still exported`)
    }
    for (const kept of ["Worker", "ErrWorker", "ResultWorker", "Workflow", "MemoryWorkflowStore", "TaskContext", "RestHandler", "nodeListener", "HubClient", "workerRegistry", "registerQueue", "reportInstances", "encodeInstanceRecord", "decodeInstanceRecord", "ProducerQueue", "openJob", "WorkflowMachine", "validTaskName", "validWorkflowId", "jsonByteLength"]) {
      assert.ok(keys.includes(kept), `${kept} is no longer exported`)
    }
  })

  for (const [cmd, flags] of runtimes) {
    test(`${cmd}: every example runs against the packed install`, slow, () => {
      cpSync(path.join(project, "node_modules/@goptics/varmq/examples"), path.join(project, `examples-${cmd}`), { recursive: true })
      for (const [file, lines] of Object.entries(expected)) {
        const r = run(cmd, [...flags, path.join(`examples-${cmd}`, file)], project)
        assert.equal(r.status, 0, `${file}\n${r.out}`)
        assert.deepEqual(r.out.trimEnd().split("\n"), lines, file)
      }
    })
  }
})

describe("packed types", () => {
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc")
  const compile = (name: string, source: string, skipLibCheck: boolean): { status: number | null; out: string } => {
    writeFileSync(path.join(project, `${name}.ts`), source)
    writeFileSync(
      path.join(project, `tsconfig.${name}.json`),
      JSON.stringify({
        compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "ES2022", strict: true, noEmit: true, skipLibCheck },
        files: [`${name}.ts`],
      }),
    )
    const types = path.join(project, "node_modules", "@types")
    if (!existsSync(types)) symlinkSync(path.join(root, "node_modules", "@types"), types)
    return run("node", [tsc, "-p", `tsconfig.${name}.json`], project)
  }

  test("the public API type-checks from the packed d.ts", slow, () => {
    const r = compile(
      "good",
      `import { Worker, ResultWorker, Workflow, MemoryWorkflowStore, TaskContext, Topic, RestHandler, ProducerQueue, MemoryQueue, type IPersistentQueue, type Source } from "@goptics/varmq"
import { persistentContract, type PersistentContractHarness } from "@goptics/varmq/testing"
const harness: PersistentContractHarness | undefined = undefined
void [persistentContract, harness]
const w = new ResultWorker<number, number>((job) => job.data * 2)
const q = w.bindQueue()
const j = q.add(1)
const n: Promise<number> = j!.result()
const wf = new Workflow(new MemoryWorkflowStore(), { id: "x" })
wf.add("a", q, 1)
void [n, Worker, TaskContext, Topic, RestHandler, ProducerQueue, MemoryQueue]
declare const s: IPersistentQueue
declare const src: Source
void [s, src.exactLen()]
`,
      false,
    )
    assert.equal(r.status, 0, r.out)
  })

  test("internals are not in the packed d.ts", slow, () => {
    const r = compile(
      "bad",
      `import { planHash, refusedPromotion, queueRegistry, clearMemWorkflowStores } from "@goptics/varmq"
import { Workflow, MemoryWorkflowStore, Worker } from "@goptics/varmq"
const store = new MemoryWorkflowStore()
const wf = new Workflow(store, { opened: true })
wf.plan()
const w = new Worker<number>(() => {})
const q = w.bindQueue()
w.dropMemQueues()
w.seedJobNanos(1)
q.inspector!.added(1)
q.inspector!.taken(1)
q.inspector!.keep
q.inspector!.done
q.inspector!.failedRun
q.inspector!.markListed()
void [planHash, refusedPromotion, queueRegistry, clearMemWorkflowStores]
`,
      true,
    )
    assert.notEqual(r.status, 0, "internals still type-check")
    for (const name of ["planHash", "refusedPromotion", "queueRegistry", "clearMemWorkflowStores"]) {
      assert.match(r.out, new RegExp(`has no exported member '${name}'`), name)
    }
    for (const name of ["plan", "dropMemQueues", "seedJobNanos", "added", "taken", "keep", "done", "failedRun", "markListed"]) {
      assert.match(r.out, new RegExp(`Property '${name}' does not exist`), name)
    }
    assert.match(r.out, /'opened' does not exist in type/)
  })
})
