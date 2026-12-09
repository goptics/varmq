# Workflows

A `Workflow` is a DAG of named tasks. Each task is a job bound for a queue. The workflow store keeps the state; queues run the jobs. Tasks run when their dependencies finish.

```ts
const store = new MemoryWorkflowStore()

const upload = new ResultWorker<string, string>((job) => {
  console.log("upload")
  return `file:${job.data}`
}).bindQueue()
const thumbs = new ResultWorker<number, number>((job) => {
  console.log(`thumb ${job.data}`)
  return job.data * 10
}).bindQueue()
const email = new ErrWorker<string>(async (job) => {
  // A task reads the results of its dependencies through TaskContext.
  const ctx = TaskContext.from(job)!
  const small = await ctx.result<number>("small")
  const large = await ctx.result<number>("large")
  console.log(`email ${small}+${large}`)
  return null
}).bindQueue()

const wf = new Workflow(store, { id: "release" })
const up = wf.add("upload", upload, "x")
const small = wf.add("small", thumbs, 64).after(up)
const large = wf.add("large", thumbs, 512).after(up)
wf.add("email", email, "to").after(small, large)

await wf.submit()
const record = await wf.wait()
console.log(`workflow: ${record.state}`)
```

## Builder

```text
new Workflow(store, { id?, failFast?, undoOnCancel?, pollMs? })
wf.add(name, queue, data)       -> WorkflowTask
task.after(...deps)             deps must be added earlier (no cycles by construction)
task.always()                   run even when a dependency failed or was cancelled
task.undo(queue, data)          compensation job, run when the workflow compensates
task.priority(n)                priority queue tasks only
await wf.submit()               validates, stores the plan, pushes the roots
await wf.wait()                 resolves with the final WorkflowRecord
await wf.status()  /  wf.cancel()  /  Workflow.open(store, id)
```

- Ids and task names match `[A-Za-z0-9_.-]` (workflow id up to 128 bytes and not `index`; task name up to 64). An empty `id` generates one.
- Builder misuse (bad name, unknown queue, dependency on a later task) is recorded and `submit` rejects with a `WorkflowPlanError` listing every problem. A failed submit leaves the workflow unsubmitted.
- `submit` repeats safely: same id and same plan shape succeeds; same id with another plan is `WorkflowExistsError`.
- Task job ids are `wf:<workflow>:<task>` (undo adds `:undo`). Plain adds with the `wf:` prefix are refused.
- `failFast` cancels waiting tasks at the first failure no `always()` task absorbs. `undoOnCancel` (default `true`) runs the undo of tasks that completed. `PATCH /workflows/{id}/actions/cancel?undo=false` can only narrow it.
- States: `running`, `completed`, `failed`, `compensating`, `compensated`, `compensation_failed`, `cancelled`.

## Results between tasks

A task handler reads its dependencies' results with `TaskContext.from(job)`: `await ctx.result<T>(dep)` and `await ctx.failed(dep)`. `TaskContext.from(job)` is `undefined` for a plain job. A result is stored as JSON. A result with no JSON form fails the task. The memory store refuses a result over its limit (`ResultTooLargeError`); durable stores apply 64 KiB (UTF-8 bytes of `JSON.stringify`; see [persistence](persistence.md#results)). Reading a failed dependency throws `DepFailedError`; reading one that left no result throws `NoResultError`.

## Stores and scopes

- `MemoryWorkflowStore`: in-process; use with in-memory queues. State is lost with the process.
- A durable store implements `WorkflowStore` (`submit`, `cancel`, `runnable`, `depResult`, `record`, `finishTask`, `scopeId`). The contract text on each method of the exported `WorkflowStore` type (in `dist/workflow/store.d.ts`) is normative: transitions are idempotent, `finishTask` settles, records and pushes atomically (or in a redelivery-safe way), and a re-finish changes nothing.
- A workflow's queues must all share the store's scope. A durable queue names its identity with `queueId()` and `scopeId()` (see [persistence](persistence.md#workflow-tasks-on-durable-storage)). A queue from another scope fails the plan with `ScopeMismatchError`.
- `registerWorkflowStore(store)` makes a store findable by scope: a worker that pops a task finds its store by the scope in the job tag. One store per scope; a second raises `ScopeRegisteredError`. Register the store in every consuming process.
- A worker checks `runnable` before a task runs. Not found: the task is cancelled unrun. Other store error: reported, the task runs.

### Missing store

A consumer that pops a workflow task whose scope has no registered store cannot run it. It reports a rate-limited error naming the scope, does not run the task, and leaves the job unacknowledged. When the adapter's `len()` counts pending (dequeued, unacked) items, this held task keeps `wait()` and `waitUntilIdle()` pending on that worker until the store is registered and the adapter redelivers, or the item is removed. Register stores before binding queues that may receive tasks.

## Crash recovery

The pre-run check and `finishTask` make redelivery safe: a re-finish never pushes twice, and a redelivered task that already ended is cancelled unrun. A local poker registry wakes workers in this process as soon as a finish pushes work to their queue; other processes wake through the adapter's notifications or the 100 ms resync.
