# Persistence and distribution

The package ships no real storage. You supply an adapter (Redis, SQLite, ...) that implements the interfaces below; `worker.withQueue(adapter)` binds it. `examples/fake-store.ts` is a single in-memory class that implements `IDistributedPriorityQueue` (queue, priority, `subscribe`), `ResultAcknowledgeable`, `OutcomeSubscriber`/`OutcomeWatcher`, `JobCanceller`, `CancelNotifier`, `CancelAcknowledgeable`, `QueuePauser` and `PauseNotifier`. It is a reference for those. It does not implement `IBatchAcknowledgeable`, `setCapacity`, `queueId()`/`scopeId()` or `InstanceRegistry`. The package's contract suite pins the same behaviour; it ships as `@goptics/varmq/testing` (below).

## Binding

```text
worker.withQueue(adapter)            // FIFO     -> PersistentQueue / PersistentErrQueue / PersistentResultQueue
worker.withPriorityQueue(adapter)    // priority -> PersistentPriorityQueue / ...
new ProducerQueue(adapter)           // no worker: add jobs only (also ProducerErrQueue, ProducerResultQueue, ProducerPriority*)
```

`withQueue` detects optional capabilities on the adapter by method name: batch pop, distributed notifications, outcomes, cancel, pause.

```ts
// Durable queues take any IPersistentQueue adapter. Their add() and len()
// are async: the adapter does I/O.
const store = new FakeStore()
const worker = new Worker<string>((job) => {
  console.log(`done ${job.data}`)
})
const queue = worker.withQueue(store)

await queue.add("a")
await queue.add("b")
await worker.wait()

// numPending is a synchronous hint; numPendingExact reads the storage.
console.log(`pending exact: ${await worker.numPendingExact()}`)
console.log(`stored: ${await queue.len()}`)
await worker.stopAndWait()
```

## Adapter contracts

| Interface | Methods | Required |
| --- | --- | --- |
| `IPersistentQueue` | `enqueue(payload, id)`, `dequeue()`, `acknowledge(ackId)`, `reject(ackId, reason)`, `len()`, `purge()`, `close()` | yes |
| `IPersistentPriorityQueue` | plus `enqueueWithPriority(payload, priority, id)` | for priority |
| `IDistributedQueue` | plus `subscribe(listener)` | for cross-process wake-ups |
| `IBatchAcknowledgeable` | `dequeueBatchWithAckIds(max)` | optional |
| `ResultAcknowledgeable` | `acknowledgeResult(ackId, resultJson)` | optional, needed to keep results |
| `OutcomeWatcher` / `OutcomeSubscriber` | `watchOutcome(id, fn)` / `subscribeOutcome(id, fn)` | optional, needed for remote job handles |
| `JobCanceller`, `CancelNotifier`, `CancelAcknowledgeable` | `cancelJob(id)`, `onCancel(fn)`, `acknowledgeCancelled(ackId, reason)` | optional, needed for durable cancel |
| `QueuePauser`, `PauseNotifier` | `pause()`, `resume()`, `paused()`, `onPauseChange(fn)` | optional, needed for queue pause |
| `setCapacity(n)` | applies `QueueOptions.capacity` | optional |
| `queueId()`, `scopeId()` | storage identity | required for workflow tasks |
| `InstanceRegistry` | `reportInstance`, `removeInstance`, `instances` | optional |

In-memory storages (`IQueue`, `IPriorityQueue`) must provide `enqueueOnce`; v1.11 folded the old dedup interfaces into them.

### Core semantics

- Payloads are the JSON strings the worker writes (an envelope with `id`, `status`, `data`, `enqueued_at`, and `wf`/`task`/`undo` for workflow tasks). `data` is always present: `undefined` data is written as `null`, so a handler on a durable queue gets `null` back.
- `enqueue(payload, id)`: `id` is the dedup check id. It is empty unless the caller gave the job an id; a generated id is never offered for dedup. Resolve `false` when closed, full, or the id is already held.
- `dequeue()`: move one item to pending, return it with an ack id, or `null` when empty.
- `acknowledge(ackId)` settles as completed; `reject(ackId, reason)` settles as failed for good and never requeues. Both (and `acknowledgeResult`, `acknowledgeCancelled`) resolve `true` for an unknown or already-settled ack id, with no effect: a late ack after a requeue is normal (spec 6.3 step 1). They resolve `false` only when the storage refused or could not record it. A job whose ack or reject returns `false` stays open and its slot is released; the item stays pending in the adapter.
- Redelivery is the adapter's job: requeue a pending item whose consumer died or whose visibility timeout lapsed, and announce it (see distributed below). Make handlers idempotent.
- A stored payload that does not parse is reported as a worker error (`JobParseError`).

### Distributed notifications

A distributed adapter calls the listener passed to `subscribe` with `"enqueued"` whenever items may have arrived: its own enqueues, other processes' enqueues, and requeues. The worker wakes on it. A dry source also re-checks the storage every 100 ms (`persistentResyncMs`), so a missed notification delays work, it does not lose it.

### Batch pop (credit dispatch)

An adapter that implements `dequeueBatchWithAckIds(max)` and is the worker's only source is served by credit dispatch: one storage call for all free slots (capped at 64), each job started at once, nothing buffered. `remaining` is the length left or a lower bound. As a distributed queue, the storage must announce items no enqueue produced (requeues).

### Results

With `acknowledgeResult(ackId, resultJson)` a result worker's job leaves its result on the storage; without it the job is acknowledged with no result. Details:

- The result is `JSON.stringify` of the handler's return value. A value with no JSON form (`undefined`, a function, BigInt, a cycle, or a throwing `toJSON`) is no result: the job is acknowledged without one. A throwing `toJSON` is no result here, where Go fails the run on a panicking `MarshalJSON`.
- The limit is 64 KiB. It counts the UTF-8 bytes of the `JSON.stringify` text. Go's `json.Marshal` escapes `<`, `>`, `&` and U+2028/U+2029 as `\u003c` style sequences, so a result with many of those is longer in Go than in TypeScript. Results near the limit can pass here and fail in Go, and the reverse. Over the limit is no result.
- `JobOutcome.result` is the decoded JSON value, parsed once by the adapter (on Redis the outcome message carries it raw, spec 6.13). `undefined` means no result; `null` is a real result. Every handle of that job in one process gets the same object, not a copy: do not mutate it.

## Producers, handles and remote jobs

A durable `add()` resolves a handle for the stored job, or `null` when the adapter refused it (full, closed, duplicate id).

- No id: the handle is detached. The job still runs; the handle never learns the outcome. `wait()` resolves at once, `err()` returns `DetachedError`, `result()` rejects with it.
- A given or generated id on storage with `watchOutcome`: the handle ends with the outcome (`err()`, `result()`). Without `watchOutcome` the handle is detached at once.
- `handle.close()` detaches the handle; it does not cancel the job.
- `openJob`, `openErrJob`, `openResultJob(storage, id)` open a handle on a job another process added.
- Add order for a given id on an `OutcomeSubscriber`: subscribe, enqueue, catch up. An enqueue clears the id's earlier outcome record, so a re-add never reports the old outcome.
- `purge()` and `close()` on a queue detach its live handles.

If `adapter.enqueue()` rejects (I/O error), `add()` rejects with the same error and nothing is counted. This is a TypeScript choice: Go `Enqueue` returns a bool only. A `false` return and a payload that cannot be serialized resolve `null`. In `addAll`, as in Go, a member whose `enqueue` rejects is a refused member: it is counted off, the other members still go in, and `addAll` resolves the group. The error goes to that member's slot in `errs()` or `results()`, and to the worker's error stream when the queue is bound. A void group from a producer has no outlet, so the error is dropped.

```ts
// One shared store. In production it is Redis or SQLite behind an adapter.
const store = new FakeStore()

// Consumer process: a result worker over the store.
const worker = new ResultWorker<number, number>((job) => job.data * 2)
worker.withQueue(store)

// Producer process: no worker, only a handle on the same store.
const producer = new ProducerResultQueue<number, number>(store)
const job = await producer.add(21, { jobId: "job-1" })
console.log(`result: ${await job!.result()}`)

// Any process can open a job by storage and id and read its outcome.
const reopened = openResultJob<number>(store, "job-1")
console.log(`reopened: ${await reopened.result()}`)
reopened.close()

await worker.stopAndWait()
```

## Cancellation

`job.cancel()`:

- In memory: see [workers and queues](workers-and-queues.md#jobs-and-ids).
- Durable: the handle calls `cancelJob(id)` on the adapter. The adapter marks the id so a waiting job is dropped at pop and settled `cancelled`, and tells consumers through `onCancel`; the owner of a running job aborts its `job.signal`. A job that ends after a cancel reaches it ends `cancelled`. Rejects with `JobAlreadyClosedError` once the job ended (an adapter's `JobEndedError` maps to it), and with `CancelUnsupportedError` for a job without an id or an adapter with no `JobCanceller`.
- The adapter settles a cancelled job through `acknowledgeCancelled(ackId, reason)`; without it the worker falls back to `reject(ackId, reason)`.
- A refused cancelled finish (`acknowledgeCancelled` returns `false`) makes `cancel()` reject and leaves the job closed without ack. Go restores the ack in that case. Adapter authors: the item stays pending in the adapter, so let its visibility timeout redeliver it, or settle it yourself.
- Cancel is cooperative for a running job: it stops only if the handler watches `job.signal`.

```ts
// In memory: the handler watches job.signal; cancel() aborts it.
const worker = new ErrWorker<string>(async (job) => {
  await new Promise((_, reject) => job.signal.addEventListener("abort", () => reject(new JobCancelledError())))
  return null
})
const job = worker.bindQueue().add("work")!
await new Promise((resolve) => setTimeout(resolve, 10)) // let the handler start
await job.cancel()
console.log(`memory: ${((await job.err()) as Error).constructor.name}`)

// Durable: the producer cancels by id. The store marks the job, the worker
// that owns it aborts its signal, and the outcome is "cancelled".
const store = new FakeStore()
const durable = new ErrWorker<string>(async (job) => {
  await new Promise((_, reject) => job.signal.addEventListener("abort", () => reject(new JobCancelledError())))
  return null
})
durable.withQueue(store)
const remote = await new ProducerErrQueue<string>(store).add("work", { jobId: "j1" })
await new Promise((resolve) => setTimeout(resolve, 10))
await remote!.cancel()
console.log(`durable: ${((await remote!.err()) as Error).constructor.name}`)
```

## Queue pause

`queue.pause()` on a durable facade pauses the queue for every worker in every process that reads the storage, through the adapter's `QueuePauser`. Adds still land; running jobs finish. It is not the worker's `pause()`. It rejects with `PauseUnsupportedError` when the adapter cannot pause. `onPauseChange` lets each process update at once; the adapter should also announce `"enqueued"` on resume.

## Workflow tasks on durable storage

A durable queue can take workflow tasks only if its adapter implements both `queueId()` (its identity, equal in every process) and `scopeId()` (shared with its workflow store). Without them `workflow.add(name, queue, data)` records a `ScopeMismatchError` and `submit` rejects with a `WorkflowPlanError` that holds it. Adapters written before v1.11 workflow support need these two methods. See [workflows](workflows.md).

## Adapter author notes

- `Source.exactLen()`: the exported `Source` interface gained `exactLen(): Promise<number>`. It is an interface break: a custom `Source` written against 0.1.0 must add it. In-memory sources return their synchronous length. An adapter-backed source reads `len()`.
- Honest `len()`: `len()` must report the storage's real item count. Waits (`wait()`, `waitUntilIdle()`) trust `exactLen` through `len()`. A `len()` that under-reports ends waits early; one that over-reports holds them open.
- exactLen failure direction: waits re-read storage through `len()`. Only when `len()` rejects does the worker report the error and fall back to the cached hint, so that wait decides from a possibly stale count (it can end on a zero hint or keep polling). A permanently failing `len()` never fails a wait. Items in a paused durable queue count as 0 for waits (the paused source's `exactLen()` returns 0).
- Pending items: you choose whether `len()` counts items that are dequeued but unacknowledged. If it does, `wait()` stays open until every pending item settles. A held item (a workflow task whose store is missing, a lost finish, a failed ack) keeps `wait()` and `waitUntilIdle()` pending for as long as the adapter holds it. Count only waiting items if you want waits to end while items stay pending.
- A failed `acknowledge` or `reject` leaves the job pending and its handle unclosed. `job.close()` on an acked job can reject asynchronously: await it.
- `enqueue` rejections propagate out of `add()` (above). Do not swallow I/O errors; return `false` only for refusals.
- `dequeue()` errors are reported through the worker's error stream and the dispatch pass ends; they never reject `add()`.
- Queue `len` of a facade is the adapter's `len()`; `worker.numPending` is a cached hint; `await worker.numPendingExact()` re-reads storage.
- Test an adapter with `persistentContract(name, make)` from `@goptics/varmq/testing`: ack and reject success, refusal and retry, unknown and settled ack ids, redelivery, malformed payloads. It checks pending items through `dequeue()` and `redeliver`, not `len()`, so either `len()` choice above passes. It registers `node:test` suites (runs under `node --test` and `bun test`). `make` returns a fresh `PersistentContractHarness`, or a promise of one: `queue`, `store`, `redeliver` (a visibility-timeout requeue), `refuseAcks`/`refuseRejects` hooks, optional `cleanup`. The root export never loads `node:test`. The repo's own tests also cover notifications, outcomes, cancel, pause and the workflow store; those are not exported.

## Guarantees at a glance

| Piece | Guarantee |
| --- | --- |
| Faithful adapter, handler returns | acknowledged once |
| Consumer dies, or ack is lost | redelivered: at least once |
| Handler fails | `reject`ed, not retried |
| `add` with a given id | stored once per id (adapter dedup) |
| Result | kept up to 64 KiB, else no result |
