import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { projectRoot } from "./helpers.ts"

const root = projectRoot()

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
  name: string
  main: string
  types: string
  files: string[]
  exports: Record<string, unknown>
  scripts: Record<string, string>
}

describe("package/build smoke", () => {
  test("package exports name the built artifacts", () => {
    assert.strictEqual(pkg.name, "@goptics/varmq")
    assert.strictEqual(pkg.main, "./dist/index.js")
    assert.strictEqual(pkg.types, "./dist/index.d.ts")
    assert.deepStrictEqual(pkg.exports, {
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    })
  })

  test("pack and test scripts ship and build the artifacts", () => {
    assert.deepStrictEqual(pkg.files, ["dist", "docs/*.md", "examples", "spec"])
    assert.strictEqual(pkg.scripts.prepack, "npm run build")
    for (const name of ["test:node", "test:bun"]) {
      const script = pkg.scripts[name]
      assert.ok(
        script?.startsWith("npm run build && ") === true,
        `${name} must build dist before running tests`,
      )
    }
  })

  test("built artifacts exist", () => {
    assert.ok(existsSync(path.join(root, "dist", "index.js")), "run npm run build first")
    assert.ok(existsSync(path.join(root, "dist", "index.d.ts")), "declarations missing")
  })

  test("a compiled test imports dist/index.js successfully", async () => {
    const mod = (await import(pathToFileURL(path.join(root, "dist", "index.js")).href)) as Record<
      string,
      unknown
    >
    for (const name of [
      "Worker",
      "ErrWorker",
      "ResultWorker",
      "Queue",
      "PriorityQueue",
      "Topic",
      "WorkerCore",
      "ProducerQueue",
      "ProducerErrQueue",
      "ProducerResultQueue",
      "ProducerPriorityQueue",
      "ProducerErrPriorityQueue",
      "ProducerResultPriorityQueue",
      "PersistentQueue",
      "PersistentPriorityQueue",
      "PersistentErrQueue",
      "PersistentResultQueue",
      "DurableJob",
      "JobDetachedError",
      "DurableResultJob",
      "RemoteJob",
      "RemoteErrJob",
      "RemoteResultJob",
      "openJob",
      "openErrJob",
      "openResultJob",
      "PauseState",
      "JobCancelledError",
      "JobAlreadyClosedError",
      "CancelUnsupportedError",
      "JobEndedError",
      "DetachedError",
      "RemoteError",
      "NoResultError",
      "PauseUnsupportedError",
    ]) {
      assert.equal(typeof mod[name], "function", `dist/index.js should export ${name}`)
    }
    // The removed optional dedup contracts must not resurface.
    for (const name of ["IDedupQueue", "IDedupPriorityQueue"]) {
      assert.strictEqual(mod[name], undefined, `dist/index.js must not export ${name}`)
    }
  })
})
