import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { projectRoot } from "./helpers.ts"

const root = projectRoot()

describe("package/build smoke", () => {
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
