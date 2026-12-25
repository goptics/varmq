# Migrating from 0.1.0 to the v1.11 API

This release tracks Go varmq v1.11.0, including its breaking storage and API changes. 0.1.0 made no compatibility promise where it conflicts with v1.11. Breaking changes first, then new surface.

## Package

| 0.1.0 | Now |
| --- | --- |
| name `varmq-ts` | `@goptics/varmq` |
| `main`, `module`, `types`, `exports` pointed at `./src/index.ts`: consumers compiled the source | compiled ESM `dist/index.js` and `dist/index.d.ts`; `exports` maps `.` to them |
| `example:*` scripts ran `bun run examples/*.ts`; the files did not exist | `examples/` exists and is tested. `npm run example -- examples/basic.ts` (Node >= 22.18, or Bun) |
| no `files` list | `dist`, `docs/*.md`, `examples`, `spec`; README and LICENSE added |
| `bun test` only | tests run on Node and Bun against built output |
| `engines.bun` only | `engines`: Node >= 22, Bun >= 1.1; ESM only; zero runtime dependencies |

Public types come from `dist/index.d.ts`. Members tagged `@internal` in the source are stripped from it (`stripInternal`); do not rely on them. None of the removed internal exports was in the 0.1.0 public API.

## Breaking changes

| Area | 0.1.0 | Now | Do |
| --- | --- | --- | --- |
| Durable `add` result | `Promise<boolean>` | `Promise<Job \| null>`: a handle, `null` when refused | Test the handle for `null`, not `true`/`false`. |
| Durable queue `len`, `numPending` | sync getters (hints) | `len(): Promise<number>`; no `numPending` | `await queue.len()`; `worker.numPending` (hint) or `await worker.numPendingExact()`. |
| In-memory queue `numPending` | getter | removed; `len` is storage only | Use `queue.len`, or `worker.numPending`. |
| `worker.metrics.submitted`, `incSubmitted` | counted submitted jobs | removed. Metrics are `completed`, `successful`, `failed` | Read `queue.submitted` per queue. |
| `IDedupQueue`, `IDedupPriorityQueue` | optional dedup interfaces | removed; `enqueueOnce` is required on `IQueue` and `IPriorityQueue` | Add `enqueueOnce` to custom in-memory storage. |
| `IPersistentQueue.reject(ackId, reason)` | absent; a failed job was acknowledged | required: a failed job is `reject`ed with the error text | Implement `reject` (settle as failed, never requeue). |
| Unknown or settled ack id | unspecified; `false` read as a failed ack | `acknowledge`, `reject`, `acknowledgeResult`, `acknowledgeCancelled` of an unknown or settled ack id resolve `true`; `false` only on refusal | Return `true` for an id you no longer hold; `false` only when storage refused and the item stays pending. |
| `enqueue(payload, id)` dedup id | the job id | the dedup id: empty unless the caller gave a `jobId` | Dedup only on non-empty ids. Generated ids are never offered for dedup. |
| `Source` interface | `len`, `next`, `nextAsync` | adds `exactLen(): Promise<number>` | Add `exactLen` to any custom `Source`. |
| Binding storage | `withPersistentQueue`, `withDistributedQueue`, ... | `withQueue` / `withPriorityQueue` detect capabilities. The old names are removed | Switch to `withQueue` / `withPriorityQueue`. |
| `DistributedQueue`, `DistributedPriorityQueue` | bound to a worker or not, `add` returned boolean | removed | Use `ProducerQueue`, `ProducerPriorityQueue`. |
| Handler argument | the internal `JobCell` cast to `Job<T>` | a `Job<T>` facade with `signal`, `cancel()`, `wait(options)` | Read `job.signal` for cancellation. |
| Waits | `wait()` etc. took no argument | accept `{ signal }`; reject with the signal's reason | Pass an `AbortSignal` to bound a wait. |
| `addAll` ids | generator called for every item | called only for items without an id; every member id is `g:`-prefixed | Do not rely on raw ids for group members. |
| `wait()` / `waitUntilIdle()` | trusted the cached length | read exact storage lengths | An adapter's `len()` must be honest (see [persistence](persistence.md#adapter-author-notes)). |
| Group `drain()` | closed the channel | only discards; the iteration ends when the group completes | Later member results are discarded, not delivered. |
| Priority `values()` | heap order | hand-out order | None. |
| Config docs on ids | generated ids described as dedup ids | only caller-given ids are offered for dedup | None; documentation fix. |

### `Source.exactLen`

The exported `Source` interface gained `exactLen(): Promise<number>`. A custom `Source` that implements the 0.1.0 shape fails to type-check. In-memory sources return their synchronous length (`Promise.resolve(this.len)`). A source over remote storage returns `Math.max(0, await storage.len())`. If it rejects, the worker reports the error and the wait falls back to the cached hint. Waits call `exactLen`, so keep it honest: under-reporting ends a wait early.

## New surface

| Feature | Entry point | Doc |
| --- | --- | --- |
| Producers (no worker) | `ProducerQueue`, `ProducerErrQueue`, `ProducerResultQueue`, priority variants | [persistence](persistence.md#producers-handles-and-remote-jobs) |
| Remote outcomes | `openJob`, `openErrJob`, `openResultJob`, `RemoteJob` | [persistence](persistence.md#producers-handles-and-remote-jobs) |
| Cancellation | `job.cancel()`, `JobCanceller`, `CancelNotifier`, `CancelAcknowledgeable` | [persistence](persistence.md#cancellation) |
| Durable queue pause | `queue.pause()`, `QueuePauser`, `PauseNotifier` | [persistence](persistence.md#queue-pause) |
| Result storage | `ResultAcknowledgeable` | [persistence](persistence.md#results) |
| Batch pop | `IBatchAcknowledgeable` (credit dispatch) | [persistence](persistence.md#batch-pop-credit-dispatch) |
| Workflows | `Workflow`, `MemoryWorkflowStore`, `TaskContext`, `WorkflowStore` | [workflows](workflows.md) |
| Inspection | `QueueInspector`, `queue.inspector`, `registerQueue`, `workerRegistry` | [operations](operations.md) |
| REST | `RestHandler`, `nodeListener` | [operations](operations.md#rest-api) |
| Instances | `reportInstances`, `InstanceRegistry`, `setInstanceId` | [operations](operations.md#instances) |
| Hub | `HubClient` | [operations](operations.md#hub-vartop) |
| Defaults | `setDefaultErrorHandler`, `setDefaultSignal`, `setDefaultStoppedRetention` | [workers and queues](workers-and-queues.md) |
| Worker info | `numPendingExact()`, `numIdleWorkers` | [workers and queues](workers-and-queues.md#pending-counts-hint-and-exact) |

## Adapters written for 0.1.0

1. Add `reject(ackId, reason)`.
2. Treat the `enqueue` id as a dedup id only when non-empty.
3. Add `enqueueOnce` to in-memory storages that replaced the dedup interfaces.
4. If workflows run on the adapter, add `queueId()` and `scopeId()`.
5. Optional but recommended: `acknowledgeResult`, `watchOutcome`/`subscribeOutcome`, `cancelJob`/`onCancel`/`acknowledgeCancelled`, `pause`/`resume`/`paused`/`onPauseChange`, `dequeueBatchWithAckIds`.
6. Make `len()` honest and decide whether it counts pending items.

## Differences from Go

| Item | Go v1.11 | TypeScript |
| --- | --- | --- |
| Adapter `enqueue` failure | `Enqueue` returns `bool` | rejection propagates out of `add()` |
| `Func`/`ErrFunc`/`ResultFunc` with no function | `errNilFunction` ("provided function is nil") | no check: the payload type forbids `null`; a `null` payload fails with the runtime `TypeError` |
| Result with a throwing `toJSON` | the run fails (panic) | no result |
| Result size limit | 64 KiB of `json.Marshal`, which escapes `<`, `>`, `&`, U+2028/2029 | 64 KiB UTF-8 bytes of `JSON.stringify`, no such escaping |
| Refused cancelled finish | restores the ack | job stays closed, no ack restored |
| `numIdleWorkers` | goroutines idle in the pool | free concurrency slots |
| Goroutine pool options (idle ratio, expiry) | present | not applicable |
| `Bun.serve` raw request target | not applicable | normalised by Bun; see [operations](operations.md#security) |
| CPU-bound handlers | run on their own goroutine | block the event loop; see [operations](operations.md#runtime-limits) |
| Dry ack-source resync | every 1 s, batch-acknowledgeable sources only | every 100 ms, every dry ack source (`persistentResyncMs`) |
| Credit dispatch on a wall of unrunnable items | no cap | a wake goes dry after 64 passes in a row that start nothing; the resync retries |
| Workflow plan hash | Go struct field order and float format | field order and number format differ; `-0` and integers above 2^53 do not round-trip. A cross-runtime resubmit of one workflow id can raise `WorkflowExistsError` |
| REST edge statuses | 307 for `//` and `%zz/..` paths | 404 or 400; also 413 (body or any `Transfer-Encoding`), 414 (URL too long), 400 for `.` and `..` job ids and for `OPTIONS *` |
| Hub `connect()` on abort | returns after bye | resolves after bye (best effort); a target with a space or `#` gets 400; error text is truncated in UTF-16 units; a handler whose body stream errors gets no 500 |
| Ack and reject failures | `ErrAcknowledgeJob`, `ErrFailedToCastJob`, `ErrFailedToDequeue` | plain `Error` with the same messages; no classes to match on |
| `Subscription.numPending` | removed; use `Len` | removed; use `len` |
| Type declarations | self-contained | `dist/http/node.d.ts` imports `node:http`: type-checking a consumer needs `@types/node` (Node) or `bun-types` (Bun), else TS2307 |
| Hub config | token and `HubTiming` are not validated further | a token with code points above 0xFF, and a `HubTiming` value that is `<= 0` or not finite, are config errors |
| `stoppedRetentionMs` ceiling | any duration | NaN and `Infinity` mean the 60 s default; 2^31 ms or more overflows `setTimeout` and removes the worker at once (use 0 to keep it) |
| Throughput on Bun | not applicable | 3 to 9 % slower than Node on cheap jobs at concurrency above 1 |
