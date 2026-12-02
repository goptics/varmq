# Configuration

Every With and Default option in one table, with its default, what it does and the guide that covers it.

VarMQ is configured with functions you pass when you create something: a worker, a job, a queue or a topic. This page lists all of them in one table, then explains how they combine. Each row links to the guide that covers the option in full.

Tick options in the scene below and it builds the call. A result list says what the worker gets.

## Where each option goes

| Kind | Passed to |
|---|---|
| Worker options, which return a [`ConfigFunc`](https://pkg.go.dev/github.com/goptics/varmq#ConfigFunc) | [`NewWorker`](https://pkg.go.dev/github.com/goptics/varmq#NewWorker), [`NewErrWorker`](https://pkg.go.dev/github.com/goptics/varmq#NewErrWorker) or [`NewResultWorker`](https://pkg.go.dev/github.com/goptics/varmq#NewResultWorker), after the function |
| [`WithJobId`](https://pkg.go.dev/github.com/goptics/varmq#WithJobId), which returns a [`JobConfigFunc`](https://pkg.go.dev/github.com/goptics/varmq#JobConfigFunc) | [`Add`](https://pkg.go.dev/github.com/goptics/varmq#Queue.Add), after the data (and after the priority, on a priority queue) |
| Queue options, which return a [`QueueConfigFunc`](https://pkg.go.dev/github.com/goptics/varmq#QueueConfigFunc): [`WithQueueCapacity`](https://pkg.go.dev/github.com/goptics/varmq#WithQueueCapacity), [`WithQueuePriority`](https://pkg.go.dev/github.com/goptics/varmq#WithQueuePriority) and [`WithEndedJobs`](https://pkg.go.dev/github.com/goptics/varmq#WithEndedJobs) | [`BindQueue`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.BindQueue), [`BindPriorityQueue`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.BindPriorityQueue) and the other binding methods, such as [`WithQueue`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.WithQueue) |
| [`WithTopicCapacity`](https://pkg.go.dev/github.com/goptics/varmq#WithTopicCapacity), which returns a [`TopicConfigFunc`](https://pkg.go.dev/github.com/goptics/varmq#TopicConfigFunc) | [`NewTopic`](https://pkg.go.dev/github.com/goptics/varmq#NewTopic) |
| [`WithTopicPriority`](https://pkg.go.dev/github.com/goptics/varmq#WithTopicPriority), which also returns a [`TopicConfigFunc`](https://pkg.go.dev/github.com/goptics/varmq#TopicConfigFunc) | [`WithTopic`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.WithTopic), when you subscribe a worker |
| Workflow options, which return a [`WorkflowConfigFunc`](https://pkg.go.dev/github.com/goptics/varmq#WorkflowConfigFunc): [`WithWorkflowID`](https://pkg.go.dev/github.com/goptics/varmq#WithWorkflowID), [`WithFailFast`](https://pkg.go.dev/github.com/goptics/varmq#WithFailFast) and [`WithUndoOnCancel`](https://pkg.go.dev/github.com/goptics/varmq#WithUndoOnCancel) | [`NewWorkflow`](https://pkg.go.dev/github.com/goptics/varmq#NewWorkflow) |
| Workflow store options, which return a [`StoreConfigFunc`](https://pkg.go.dev/github.com/goptics/varmq#StoreConfigFunc): [`WithResultLimit`](https://pkg.go.dev/github.com/goptics/varmq#WithResultLimit) and [`WithWorkflowRetention`](https://pkg.go.dev/github.com/goptics/varmq#WithWorkflowRetention) | [`NewWorkflowStore`](https://pkg.go.dev/github.com/goptics/varmq#NewWorkflowStore) |
| Hub options, which return a [`HubOption`](https://pkg.go.dev/github.com/goptics/varmq#HubOption): the six `WithHub…` functions | [`ConnectHub`](https://pkg.go.dev/github.com/goptics/varmq#ConnectHub) |

## Every option

A `Default*` function sets the default of the matching worker option for workers created after the call. Its default is the same as the option's. [How the `Default*` functions work](#the-default-functions) is below the table.

| Function | Default | What it does | Guide |
|---|---|---|---|
| [`WithConcurrency`](https://pkg.go.dev/github.com/goptics/varmq#WithConcurrency) | 1 | The most jobs the worker runs at once. A value below 1 means one per CPU. | [Concurrency](https://varmq.goptics.org/guides/concurrency/#setting-the-limit) |
| [`DefaultConcurrency`](https://pkg.go.dev/github.com/goptics/varmq#DefaultConcurrency) | 1 | Sets the default concurrency. Below 1 means one per CPU. | [Concurrency](https://varmq.goptics.org/guides/concurrency/#setting-the-limit) |
| [`WithAutoRun`](https://pkg.go.dev/github.com/goptics/varmq#WithAutoRun) | `true` | Whether the worker starts when it is created. With `false` it stays `Initiated` until you call [`Start`](https://pkg.go.dev/github.com/goptics/varmq#Worker.Start). | [Lifecycle](https://varmq.goptics.org/concepts/lifecycle/#withautorun) |
| [`WithName`](https://pkg.go.dev/github.com/goptics/varmq#WithName) | none | Names the worker. A named worker is added to [`WorkerRegistry`](https://pkg.go.dev/github.com/goptics/varmq#WorkerRegistry) when it starts, and the REST handler finds it there. A worker with no name is not registered. | [Worker types](https://varmq.goptics.org/guides/worker-types/#what-follows-the-function), [REST API](https://varmq.goptics.org/operations/rest-api/) |
| [`WithStrategy`](https://pkg.go.dev/github.com/goptics/varmq#WithStrategy) | [`Priority`](https://pkg.go.dev/github.com/goptics/varmq#Priority) | Which bound queue or topic gives the worker its next job: [`Priority`](https://pkg.go.dev/github.com/goptics/varmq#Priority), [`RoundRobin`](https://pkg.go.dev/github.com/goptics/varmq#RoundRobin), [`MaxLen`](https://pkg.go.dev/github.com/goptics/varmq#MaxLen) or [`MinLen`](https://pkg.go.dev/github.com/goptics/varmq#MinLen). | [Strategies](https://varmq.goptics.org/guides/strategies/#choosing-a-strategy) |
| [`DefaultStrategy`](https://pkg.go.dev/github.com/goptics/varmq#DefaultStrategy) | `Priority` | Sets the default strategy. | [Strategies](https://varmq.goptics.org/guides/strategies/#choosing-a-strategy) |
| [`WithMinIdleWorkerRatio`](https://pkg.go.dev/github.com/goptics/varmq#WithMinIdleWorkerRatio) | not set: one idle goroutine | The share of the concurrency limit to keep idle, as a percentage from 1 to 100. A value outside the range is clamped: 0 becomes 1 and anything above 100 becomes 100. | [Concurrency](https://varmq.goptics.org/guides/concurrency/#idle-goroutines) |
| [`DefaultMinIdleWorkerRatio`](https://pkg.go.dev/github.com/goptics/varmq#DefaultMinIdleWorkerRatio) | not set: one idle goroutine | Sets the default idle ratio. | [Concurrency](https://varmq.goptics.org/guides/concurrency/#idle-goroutines) |
| [`WithIdleWorkerExpiryDuration`](https://pkg.go.dev/github.com/goptics/varmq#WithIdleWorkerExpiryDuration) | not set: no timer | Once per duration, removes the goroutines that have been idle longer than the duration, down to the idle minimum. A negative duration panics when the worker starts, which is at `NewWorker` unless auto-run is off. | [Concurrency](https://varmq.goptics.org/guides/concurrency/#idle-goroutines) |
| [`DefaultIdleWorkerExpiryDuration`](https://pkg.go.dev/github.com/goptics/varmq#DefaultIdleWorkerExpiryDuration) | not set: no timer | Sets the default expiry duration. | [Concurrency](https://varmq.goptics.org/guides/concurrency/#idle-goroutines) |
| [`WithJobIdGenerator`](https://pkg.go.dev/github.com/goptics/varmq#WithJobIdGenerator) | none: jobs have no ID | A `func() string`. `Add` calls it, on the caller's goroutine, for every job; its value is used when the job has no ID of its own. `nil` is ignored. | [Job IDs](https://varmq.goptics.org/guides/job-ids/#giving-a-job-an-id) |
| [`DefaultJobIdGenerator`](https://pkg.go.dev/github.com/goptics/varmq#DefaultJobIdGenerator) | none: jobs have no ID | Sets the default generator. `nil` is ignored. | [Job IDs](https://varmq.goptics.org/guides/job-ids/#giving-a-job-an-id) |
| [`WithErrHandler`](https://pkg.go.dev/github.com/goptics/varmq#WithErrHandler) | does nothing | A function that receives the [`Worker`](https://pkg.go.dev/github.com/goptics/varmq#Worker) and the error, which the worker calls for every error it reports. `nil` is ignored. | [Errors](https://varmq.goptics.org/guides/errors/#the-error-handler) |
| [`DefaultErrHandler`](https://pkg.go.dev/github.com/goptics/varmq#DefaultErrHandler) | does nothing | Sets the default error handler. `nil` is ignored. | [Errors](https://varmq.goptics.org/guides/errors/#the-error-handler) |
| [`WithContext`](https://pkg.go.dev/github.com/goptics/varmq#WithContext) | none: acts as [`context.Background()`](https://pkg.go.dev/context#Background) | The worker shuts down when this context is done. | [Context](https://varmq.goptics.org/guides/context/) |
| [`DefaultCtx`](https://pkg.go.dev/github.com/goptics/varmq#DefaultCtx) | none: acts as `context.Background()` | Sets the default context. | [Context](https://varmq.goptics.org/guides/context/) |
| [`WithStoppedRetention`](https://pkg.go.dev/github.com/goptics/varmq#WithStoppedRetention) | 1 minute | How long a stopped, named worker stays in `WorkerRegistry` before it is removed. `0` keeps it there for good. | [Lifecycle](https://varmq.goptics.org/concepts/lifecycle/#withstoppedretention) |
| [`DefaultStoppedRetention`](https://pkg.go.dev/github.com/goptics/varmq#DefaultStoppedRetention) | 1 minute | Sets the default retention. | [Lifecycle](https://varmq.goptics.org/concepts/lifecycle/#withstoppedretention) |
| [`WithJobId`](https://pkg.go.dev/github.com/goptics/varmq#WithJobId) | none: the job has no ID, or the generator's | Gives one job an ID. An empty string is ignored. | [Job IDs](https://varmq.goptics.org/guides/job-ids/#giving-a-job-an-id) |
| [`WithQueueCapacity`](https://pkg.go.dev/github.com/goptics/varmq#WithQueueCapacity) | unlimited | The most jobs the queue holds. `Add` returns `false` when it is full. A value below 1 means no limit. | [Queues](https://varmq.goptics.org/guides/queues/#capacity) |
| [`WithQueuePriority`](https://pkg.go.dev/github.com/goptics/varmq#WithQueuePriority) | [`math.MaxInt`](https://pkg.go.dev/math#MaxInt), the largest rank, so it goes last | The rank of a queue among the queues bound to one worker. A lower number goes first under the `Priority` strategy. | [Strategies](https://varmq.goptics.org/guides/strategies/#priority-the-default) |
| [`WithTopicCapacity`](https://pkg.go.dev/github.com/goptics/varmq#WithTopicCapacity) | unlimited | The most unread payloads the slowest subscription may hold. [`Publish`](https://pkg.go.dev/github.com/goptics/varmq#Topic.Publish) returns `false` once it does. A value below 1 means no limit. | [Topics](https://varmq.goptics.org/guides/topics/#capacity) |
| [`WithTopicPriority`](https://pkg.go.dev/github.com/goptics/varmq#WithTopicPriority) | `math.MaxInt`, the largest rank, so it goes last | The rank of a topic subscription among a worker's sources, like `WithQueuePriority`. | [Topics](https://varmq.goptics.org/guides/topics/#priority-and-strategy) |
| [`WithEndedJobs`](https://pkg.go.dev/github.com/goptics/varmq#WithEndedJobs) | 0: none kept | Keeps the records of the last n ended jobs with an ID, for the REST API to read. Records start once the worker has a name and the handler is built. n is clamped to 0..200. Only in-memory queues use it: shared storage keeps its own records. | [REST API](https://varmq.goptics.org/operations/rest-api/#queues-and-jobs) |
| [`WithWorkflowID`](https://pkg.go.dev/github.com/goptics/varmq#WithWorkflowID) | generated | Workflow option: the workflow ID, `[A-Za-z0-9_.-]{1,128}`, not `index`. `Submit` is idempotent per ID. | [`NewWorkflow`](https://pkg.go.dev/github.com/goptics/varmq#NewWorkflow) |
| [`WithFailFast`](https://pkg.go.dev/github.com/goptics/varmq#WithFailFast) | off | Workflow option: the first unabsorbed failure cancels every waiting task, instead of letting unrelated branches finish. | [`NewWorkflow`](https://pkg.go.dev/github.com/goptics/varmq#NewWorkflow) |
| [`WithUndoOnCancel`](https://pkg.go.dev/github.com/goptics/varmq#WithUndoOnCancel) | `true` | Workflow option: whether `Cancel` runs the undos. Stored with the workflow. | [`NewWorkflow`](https://pkg.go.dev/github.com/goptics/varmq#NewWorkflow) |
| [`WithResultLimit`](https://pkg.go.dev/github.com/goptics/varmq#WithResultLimit) | 64 KiB | In-memory workflow store option: the largest task result. A bigger one fails the task with `ErrResultTooLarge`. | [`NewWorkflowStore`](https://pkg.go.dev/github.com/goptics/varmq#NewWorkflowStore) |
| [`WithWorkflowRetention`](https://pkg.go.dev/github.com/goptics/varmq#WithWorkflowRetention) | 7 days | In-memory workflow store option: how long an ended workflow is kept. Running ones stay until they end. | [`NewWorkflowStore`](https://pkg.go.dev/github.com/goptics/varmq#NewWorkflowStore) |
| [`WithHubErrHandler`](https://pkg.go.dev/github.com/goptics/varmq#WithHubErrHandler) | does nothing | Hub option: a `func(error)` for connection errors, such as a rejected token or a dropped stream. Calls are serialized. `nil` ignores them. | [Dashboard (vartop)](https://varmq.goptics.org/operations/vartop/#your-processes-dial-vartop-hub) |
| [`WithHubReadOnly`](https://pkg.go.dev/github.com/goptics/varmq#WithHubReadOnly) | off | Hub option: refuses every request but `GET` with 403, so the hub can read the process but not act on it. | [Dashboard (vartop)](https://varmq.goptics.org/operations/vartop/#your-processes-dial-vartop-hub) |
| [`WithHubNoPayloads`](https://pkg.go.dev/github.com/goptics/varmq#WithHubNoPayloads) | off | Hub option: job routes send the payload as `null` and no result. Job error texts and workflow task reasons are still sent. | [Dashboard (vartop)](https://varmq.goptics.org/operations/vartop/#your-processes-dial-vartop-hub) |
| [`WithHubClient`](https://pkg.go.dev/github.com/goptics/varmq#WithHubClient) | a client that keeps idle connections 20 s | Hub option: the `*http.Client` for the stream and replies, for custom TLS or a proxy. Keep idle connections under 30 s, when the hub closes them. | [Dashboard (vartop)](https://varmq.goptics.org/operations/vartop/#your-processes-dial-vartop-hub) |
| [`WithHubHeartbeat`](https://pkg.go.dev/github.com/goptics/varmq#WithHubHeartbeat) | 5 s | Hub option: the heartbeat when the hub's hello gives none, clamped to 1–60 s. | [Dashboard (vartop)](https://varmq.goptics.org/operations/vartop/#your-processes-dial-vartop-hub) |
| [`WithHubInsecure`](https://pkg.go.dev/github.com/goptics/varmq#WithHubInsecure) | off | Hub option: allows plain `http://` to a host that is not loopback. The token then travels in clear text. | [Dashboard (vartop)](https://varmq.goptics.org/operations/vartop/#your-processes-dial-vartop-hub) |

That is every exported `With` and `Default` function in the package. The methods that bind a source to a worker, such as `WithQueue` and `WithTopic`, are not options and are not in the table. A few details it leaves out:

- **Not setting the idle ratio is not the same as setting it to 1.** Without it, the worker keeps one idle goroutine. `WithMinIdleWorkerRatio(1)` keeps 1% of the limit, rounded down, and never fewer than one, so with a limit of 200 it keeps two.
- **`WithName` and a string argument do the same thing.** See below.
- **A queue option reaches only a queue that can use it.** `WithQueueCapacity` takes effect only on a queue that implements [`CapacitySetter`](https://pkg.go.dev/github.com/goptics/varmq#CapacitySetter). The built-in queues implement it. See [queues](https://varmq.goptics.org/guides/queues/#capacity).

## Options and positional arguments

[`NewWorker`](https://pkg.go.dev/github.com/goptics/varmq#NewWorker), `NewErrWorker` and `NewResultWorker` take `config ...any` after the worker function. They read each argument by its type:

| Argument | What it does |
|---|---|
| a `ConfigFunc`, such as the value `WithAutoRun(false)` returns | applies that option |
| an `int` | sets the concurrency, like [`WithConcurrency`](https://pkg.go.dev/github.com/goptics/varmq#WithConcurrency). A value below 1 means one per CPU. |
| a `string` | names the worker, like [`WithName`](https://pkg.go.dev/github.com/goptics/varmq#WithName) |
| any other type | is ignored, with no error |

Only a value of type `int` sets the concurrency. A value of another integer type, such as `int64` or `uint`, matches the last row and is ignored.

```go
// 4 is the concurrency and "mailer" is the name.
worker := varmq.NewErrWorker(send, 4, "mailer", varmq.WithAutoRun(false))
```

The arguments are applied from left to right, over the defaults, so the last one that sets a value wins. `varmq.NewWorker(f, 2, varmq.WithConcurrency(8))` runs 8 at once. A string and `WithName` set the same name, so with both, the later one decides. [Worker types](https://varmq.goptics.org/guides/worker-types/#what-follows-the-function) lists the same arguments next to the three constructors.

A value below 1 for the concurrency means one per CPU wherever it is given: as an `int`, in `WithConcurrency`, in [`DefaultConcurrency`](https://pkg.go.dev/github.com/goptics/varmq#DefaultConcurrency) and in [`TunePool`](https://pkg.go.dev/github.com/goptics/varmq#Worker.TunePool). The number is the logical CPU count of the machine, so it differs between machines.

## The `Default*` functions

Each `Default*` function sets the default of one worker option. A worker copies the defaults when you create it. So a call changes only the workers created after it, not the ones that exist. An option or a positional argument for a worker still overrides the default.

```go
func main() {
	// Defaults for the workers created below.
	varmq.DefaultConcurrency(8)
	varmq.DefaultErrHandler(func(w varmq.Worker, err error) {
		log.Printf("%s: %v", w.Name(), err)
	})

	emails := varmq.NewErrWorker(send, "emails")                                  // 8 at once, the handler above
	reports := varmq.NewResultWorker(build, 2, "reports", varmq.WithAutoRun(false)) // 2 at once, the handler above
}
```

- **They write a package-level value with no locking.** Call them once at start-up, before any goroutine creates a worker. Calling one while another goroutine creates a worker is a data race.
- **`DefaultJobIdGenerator(nil)` and `DefaultErrHandler(nil)` do nothing,** like their `With` twins. The other `Default*` functions have no such check. `DefaultCtx(nil)` goes back to no context.
- **Some options have no `Default*` function:** `WithAutoRun`, `WithName`, and the job, queue, topic and workflow options.

Next: [Glossary](https://varmq.goptics.org/reference/glossary/).
