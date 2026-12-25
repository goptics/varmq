import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { projectRoot } from "../helpers.ts"

const root = projectRoot()
const specDir = path.join(root, "spec")
const goDir = process.env.VARMQ_GO_DIR ?? path.join(root, "..") // typescript/ lives inside the Go repo
const specFiles = ["hub.md", "openapi.yaml", "redis-storage.md"]

interface SpecVersion {
  source: string
  version: string
  commit: string
  files: string[]
}

function readVersion(): SpecVersion {
  const file = path.join(specDir, "version.json")
  assert.ok(
    existsSync(file),
    "spec/version.json missing: vendor the v1.11 specs and record their source versions (task 1)",
  )
  return JSON.parse(readFileSync(file, "utf8")) as SpecVersion
}

function git(cwd: string, ...args: Array<string>): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim()
}

/** Clear skip reason when the Go checkout is absent; false otherwise. */
const noCheckout = existsSync(path.join(goDir, "spec", "hub.md"))
  ? false
  : `Go varmq checkout not found at ${goDir} (set VARMQ_GO_DIR); drift check skipped`

describe("vendored spec drift", () => {
  test("the three v1.11 specs are vendored with recorded versions", () => {
    const version = readVersion()
    assert.strictEqual(version.source, "github.com/goptics/varmq")
    assert.match(version.version, /^v\d+\.\d+\.\d+$/)
    assert.match(version.commit, /^[0-9a-f]{7,40}$/)
    assert.deepStrictEqual(version.files, specFiles)
    for (const file of specFiles) {
      assert.ok(
        existsSync(path.join(specDir, file)),
        `spec/${file} missing: copy it from the Go checkout`,
      )
    }
  })

  test("vendored specs match the pinned Go checkout", { skip: noCheckout }, () => {
    const version = readVersion()
    assert.strictEqual(version.source, "github.com/goptics/varmq")

    // Read-only git queries: the pinned tag must still name the pinned commit, and the
    // vendored files must equal the files at that commit. Later Go commits are fine.
    let tagCommit: string
    const upstream = new Map<string, Buffer>()
    try {
      tagCommit = git(goDir, "rev-parse", `${version.version}^{commit}`)
      for (const file of specFiles) {
        upstream.set(file, execFileSync("git", ["-C", goDir, "show", `${version.commit}:spec/${file}`]))
      }
    } catch (error) {
      throw new Error(`cannot read git state of ${goDir}: ${String(error)}`)
    }
    assert.strictEqual(tagCommit, version.commit, "tag moved: re-vendor or update spec/version.json")

    for (const file of specFiles) {
      const vendored = readFileSync(path.join(specDir, file))
      assert.ok(
        vendored.equals(upstream.get(file)!),
        `spec/${file} differs from ${version.version}:spec/${file}: re-vendor the file or update spec/version.json`,
      )
    }
  })
})
