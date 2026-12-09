/** Every example's exact stdout, one entry per line. Examples are run from the repo and from a packed install. */
export const expected: Record<string, string[]> = {
  "basic.ts": ["processed ada", "processed grace", "failed: bad input", "doubled: 42", "completed: 2"],
  "priority.ts": ["urgent", "normal", "background"],
  "groups.ts": ["results: 2,4,6", "errors: odd 1,odd 3"],
  "topic.ts": ["mail: a,b", "audit: a,b"],
  "multi-queue.ts": ["order: a1,b1,a2,b2"],
  "lifecycle.ts": [
    "paused: Paused",
    "pending while paused: 1",
    "after resume: 2 processed",
    "concurrency: 4",
    "queue paused: true",
    "stopped: Stopped",
  ],
  "persistent.ts": ["done a", "done b", "pending exact: 0", "stored: 0"],
  "remote-job.ts": ["result: 42", "reopened: 42"],
  "cancel.ts": ["memory: JobCancelledError", "durable: JobCancelledError"],
  "workflow.ts": ["upload", "thumb 64", "thumb 512", "email 640+5120", "workflow: completed"],
  "rest.ts": ["health: ok", "workers: emails", "paused: Paused"],
  "instances.ts": ["reported: pod-1 with emails"],
  "hub.ts": ["hub got: emails"],
}

/** Files in examples/ that are helpers, not runnable examples. */
export const helpers = ["fake-store.ts"]
