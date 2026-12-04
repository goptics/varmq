# Parity matrix: Go VarMQ v1.11.0 to TypeScript

Status: **I** implemented. **DD** divergent, documented in the [migration guide](migration-v1-11.md#differences-from-go). **N/A** not applicable to JavaScript. Test names are files under `tests/` in the source repository. "none" gives the reason. No row is missing.

Owner decisions still open (they do not change a row): package version, `repository`/`homepage`, `engines`, tsconfig `paths`, public-surface width (`AsyncChannel`, `Countdown`, `Heap`), refused cancelled finish. DD rows marked "owner" wait on one of these.

| Go v1.11 item | TypeScript | Test | Status |
| --- | --- | --- | --- |
| Go 1.27 generic `wf.Add` / `Task.Undo` | `Workflow.add<T>`, `WorkflowTask.undo<U>` | workflow-builder | N/A (language) |
| `Reject(ackID, reason)`; failure rejects, no retry | `IPersistentQueue.reject` | binder, persistent, persistent-contract | I |
| `EnqueueOnce` required | `enqueueOnce` on `IQueue`/`IPriorityQueue`; durable dedup via `enqueue(payload, dedupId)` | storage, binder | DD |
| One binder per kind, detects ack/subscribe | `withQueue`/`withPriorityQueue` overloads | binder | I |
| Removed `WithPersistent*`, `WithDistributed*`, handle types | removed | binder | done |
| Custom storage with `Acknowledge` binds durable; generated ids never dedupe | `isDurableStorage`, `push` | binder | I |
| `Metrics().Submitted()` removed | `Metrics` completed, successful, failed, reset; `queue.submitted` | binder, inspection | I |
| `IExternalBaseQueue.NumPending` removed | `len` | suite-gaps, batching | I |
| Queue `Pause`/`Resume`/`IsPaused`/`WorkflowItem` | `pause()`/`resume()`/`isPaused`/`workflowItem()` | queue-pause, workflow | I |
| `WaitContext(ctx)` | `wait({ signal })` | worker, dispatch-race | I |
| `EnqueuedJob.Cancel()`, `Job.Context()` | `cancel()`, `job.signal` | cancel | I |
| In-memory pending payloads over REST | `MemQueueInspector` | rest, inspection | I |
| Priority `Values()` hand-out order | `MemoryPriorityQueue.values` | storage | I |
| Purge/Close detach shared handles | `DurableQueueBase.purge/close` | producer, binder, remote-job | I |
| `EnqueueOnce` over 64 locks | none | none: one thread | N/A |
| Workflow builder and lifecycle | `Workflow`, `WorkflowTask` | workflow, workflow-builder, workflow-machine | I |
| `OpenWorkflow` | `Workflow.open` | workflow-builder, workflow | I |
| `TaskOf` result and failure | `TaskContext.from/result/failed` | workflow, workflow-recovery | I |
| `WithWorkflowID/FailFast/UndoOnCancel` | `{ id, failFast, undoOnCancel }` | workflow-builder | I |
| `NewWorkflowStore` options | `MemoryWorkflowStore({ resultLimit, retentionMs })` | workflow-store | I |
| Memory store plan check covers undo queues | `memPlanCheck` | workflow-store (TestMemPlanCheckUndo) | I |
| Store registry | `workflow/store.ts` | workflow-recovery, workflow-store | I |
| Durable task, no store: not run, error, unacked | `worker.ts`, `job.ts` | workflow-recovery | I |
| Workflow task in an in-memory batch | `runSlot` | batching | I |
| Durable task priority; priority on a FIFO queue is a plan error | `durableWorkflowItem`, `WorkflowTask.priority` | workflow | I |
| Capacity ignored by promotion | `MemoryTarget.push` | workflow | I |
| Plan identity hash | `planHash` | workflow-builder (Go goldens) | DD: field order, number format, `-0`, integers above 2^53 |
| Workflow REST routes, task times | `http/routes.ts`, `memory-store.ts` | rest, workflow-store | I |
| Remote outcome `Wait/Err/Result`, 64 KiB, `ErrNoResult` | `RemoteJob`, `RemoteResultJob` | remote-job | I; byte count DD |
| `OpenJob/OpenErrJob/OpenResultJob` | `openJob/openErrJob/openResultJob` | remote-job, cancel | I |
| No-id job detached; cancel unsupported | `push` empty-id path | remote-job | I |
| Watch order (`OutcomeWatcher`, `OutcomeSubscriber`) | `producer.ts` | remote-job | I |
| Producer queues (+Err, Result, Priority) | `Producer*Queue` | producer | I |
| Durable priority `AddAll`: member without priority uses 0 | `enqueueStored` calls `enqueueWithPriority(payload, priority ?? 0, id)` | parity-fixes (RB3) | I |
| Durable `Add` enqueue failure | rejection propagates (Go returns bool) | binder | DD |
| Durable `AddAll` member whose enqueue rejects is a refused member | counted off; error to the member's `errs()`/`results()` slot and `worker.reportError`; void producer group drops it | parity-fixes (FNC 4) | I |
| Job cancel, waiting and running | `JobCell.cancel` | cancel | I |
| `JobCanceller`, `CancelNotifier`, `CancelAcknowledgeable` | `RunRegistry.watch`, `settleCancelled` | cancel | I |
| Refused cancelled finish restores the ack | job stays closed, no ack | cancel | DD (owner) |
| Durable queue pause, `ErrPauseUnsupported` | `queue-pause.ts`, `AckSource` gates | queue-pause | I |
| In-memory queue pause; resume wakes workers, also after `close()` | `PauseState`, `onQueueResume` (never unhooked) | queue-pause, parking, parity-fixes (RB2) | I |
| `ConnectHub` and options | `HubClient` | hub, hub-security | I; edge cases DD |
| Hub config: token above 0xFF, `HubTiming` `<= 0` or non-finite | config error | hub-security (FNC 5) | DD (TypeScript is stricter) |
| Queue REST routes, `QueueInspector`, `JobReader`, `WithEndedJobs` | `routes.ts`, `inspection/*` | rest, inspection | I |
| `/workers` `queue_ids`; `/workers/{name}` `strategy`, `sources` | `listedQueueIds`, `boundSources`, `strategyName` | rest | I |
| Instance reports and records | `reportInstances`, `setInstanceId` | instance | I |
| Contract module, shared specs | `spec/*`, `version.json` | spec-drift | I |
| #130 Purge vs concurrent Add; `IPurgeValuesQueue` | sync `values()` + `purge()` | parking | N/A (one thread) |
| #132 retention timer removed a newer worker | identity check in `scheduleRetention` | rest, inspection | I |
| #134, #133, #207, #202 (races) | none | none: one thread | N/A |
| #131 huge concurrency froze the worker | clamp 2^31-1; `NaN`, below 1 mean one per CPU; fractions floor | parity-fixes (FNC 2) | I |
| Stopped retention given as `NaN` or `Infinity` | non-finite means the 60 s default; 2^31 ms or more overflows `setTimeout` and removes the worker at once (Go keeps it; use 0) | parity-fixes (FNC 3, NaN only) | I for NaN; ceiling DD |
| #142 min idle workers; idle ratio and expiry options | none | none: no goroutine pool | N/A |
| #135 job returned after Pause | `reserve` before the status flip | dispatch-race | I |
| #155 `AddAll([])` never closed | `GroupMembership` size 0 closes | job (unit) | I |
| `WithContext`/`DefaultCtx` cancel stops the worker, from any state | `signal`, `setDefaultSignal`; pre-aborted `start()` registers as Stopped | worker, parity-fixes (RB1) | I |
| v1.10 id adds via EnqueueOnce; in-memory dedup; no-id members `""` | `enqueue(payload, id)`, `enqueueOnce`, `groupItemId` | binder, queue | I |
| v1.10 batch-ack pop up to 64 | `creditPass`, `maxCredit` | batching | I; 64-barren-pass cap DD |
| Credit pop returns more than asked | extras reported through `reportError`, left unacknowledged | batching (FNC 9) | I |
| Credit pop rejects | reported; dry; resync pops again | batching | I |
| v1.9 topics: publish false (none, closed, full), duplicate subscription, unsubscribe and resubscribe, capacity, late subscriber, topic priority | `Topic`, `Subscription`, `DuplicateSubscriptionError` | suite-gaps (FNC 6), parking, batching | I |
| v1.9 `X-Varmq-Instance`, JSON errors | `instanceHeader`, `errorResponse` | rest, openapi | I |
| v1.9 batching, load budget, parking, purge reach | `dispatch-batch.ts`, `runSlot` | batching, parking | I |
| v1.9 wait re-check on shared source | `waitForCondition` timer (unref'd) | dispatch-race | I |
| v1.9 double Close, ack once, failed ack keeps the job open | `JobCell.#claim`, `closeInternal` | job, binder | I |
| `ErrAcknowledgeJob`, `ErrFailedToCastJob`, `ErrFailedToDequeue` | plain `Error`, same messages | binder | DD |
| `ErrParseJob` | `JobParseError` wraps malformed JSON and a bad status, with `cause` | parity-fixes, batching (FNC 1) | I |
| Worker state errors | `WorkerStateError.code` | suite-gaps (FNC 6) | I |
| `ErrDetached`, `RemoteError`, `ErrNoResult`, workflow and contract errors | `DetachedError`, `RemoteError`, `NoResultError`, ... | remote-job, workflow-store | I |
| v1.8 `WithErrHandler`/`DefaultErrHandler` | `errorHandler`, `setDefaultErrorHandler` | worker | I |
| Worker config options and defaults | `WorkerOptions`, `configureDefaults`, `setDefault*` | worker, rest | I |
| `Func`/`ErrFunc`/`ResultFunc` | `func`/`errFunc`/`resultFunc` | suite-gaps (FNC 6) | I; nil-function check DD |
| Strategies | `SourceManager`: priority, round-robin, max-len, min-len | rest (names), suite-gaps | I |
| `NumPending`/`NumProcessing`/`NumConcurrency`/`NumIdleWorkers` | `numPending` hint, `numPendingExact()`; `numIdleWorkers` = free slots | worker, inspection | DD |
| Job context not cancelled by `Stop` | `job.signal` vs `worker.signal`; docs say which to watch | cancel, examples (docs) | I |
| `WorkerRegistry`, `Handler(prefix)`, `NewServerMux` | `workerRegistry`, `RestHandler`, `nodeListener` | rest | I; `Bun.serve` raw target DD |
| openapi 1.6.0: 14 routes, schemas | `routes.ts` | openapi, rest | I; extra statuses DD |
| hub.md 1.0.0 sections 1 to 4 | `hub/protocol.ts`, `hub/client.ts` | hub, hub-security | I; a stuck handler keeps its slot as in Go |
| redis-storage section 3 envelope and tag rule | `serializeJob`, `parseStoredJob` | job, persistent | I |
| redis-storage 6.10, 6.12, 6.13, 6.14 (contract side) | `WorkflowStore` docs, `push`, cancel fakes | workflow-recovery, remote-job, cancel | I |
| redis-storage sections 1, 2, 4 to 6.9 (keys, scripts, retention) | none | none: no adapter in scope | N/A |
| redis-storage section 8 instance records | `InstanceRecord`, `reportInstances` | instance | I |
| Dry-source resync cadence | `persistentResyncMs` 100 ms, every dry ack source | persistent, batching | DD |
| none (TS addition) | `push(data)` / `push(data, priority)` on in-memory facades: no handle, payload stored bare | queue | DD |
