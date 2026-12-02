# Queues

FIFO and priority queues, capacity, what Add returns when a queue is full, Len, Purge and Close, and pausing a queue.

```go
// FIFO: jobs leave in the order you add them.
fifo := varmq.NewWorker(process, 4).BindQueue()
fifo.Add("first")
fifo.Add("second")

// Priority: a lower number runs first.
worker := varmq.NewWorker(process, 4, varmq.WithAutoRun(false))
prio := worker.BindPriorityQueue()
prio.Add("report", 5)
prio.Add("alert", 1)
worker.Start() // start after both are added, so alert runs first
```

[Workers and queues](https://varmq.goptics.org/concepts/workers-and-queues/) showed how a worker gets a queue. This page covers the in-memory queues: the first-in first-out queue and the priority queue. It shows how to bound them, and the calls that inspect and empty them.

## FIFO and priority queues

| Method | Binds | Jobs leave in |
|---|---|---|
| [`BindQueue`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.BindQueue) | a first-in first-out queue | the order they were added |
| [`BindPriorityQueue`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.BindPriorityQueue) | a priority queue | priority order |

[`Add`](https://pkg.go.dev/github.com/goptics/varmq#Queue.Add) on a FIFO queue takes the data. [`Add` on a priority queue](https://pkg.go.dev/github.com/goptics/varmq#PriorityQueue.Add) takes the data and then an `int` priority:

```go
package main

import (
	"fmt"

	"github.com/goptics/varmq"
)

func main() {
	// Not started, so all three jobs wait in the queue together.
	worker := varmq.NewWorker(
		func(j varmq.Job[string]) {
			fmt.Println("running", j.Data())
		},
		varmq.WithAutoRun(false),
	)

	queue := worker.BindPriorityQueue()

	queue.Add("report", 10)
	queue.Add("alert", 1)
	queue.Add("digest", 10)

	worker.Start()
	worker.WaitUntilIdle()
}
```

The worker is created with [`WithAutoRun(false)`](https://pkg.go.dev/github.com/goptics/varmq#WithAutoRun), so all three jobs wait until [`Start`](https://pkg.go.dev/github.com/goptics/varmq#Worker.Start). `alert` runs first although it was added second, and `report` runs before `digest` because they share a priority and `report` was added first.

Each queue below has its own worker. Add jobs to both queues, then start the workers. The rail shows the order the jobs leave in.

**A lower number runs first.** Among the jobs that are waiting, priority 1 goes before priority 10, whatever order they were added in. Priorities can be negative. Jobs with the same priority run in the order they were added.

**Priority orders waiting jobs only.** A job that is already running is not interrupted. A worker takes one job at a time from a priority queue. So a high-priority job added later does not wait behind jobs already given out in a batch. [How it works](https://varmq.goptics.org/concepts/how-it-works/#batched-dispatch) explains batches.

An [`Item`](https://pkg.go.dev/github.com/goptics/varmq#Item) in [`AddAll`](https://pkg.go.dev/github.com/goptics/varmq#Queue.AddAll) carries its own priority. See [adding many jobs](https://varmq.goptics.org/guides/adding-many/).

:::note
A job's priority is not the same as [`WithQueuePriority`](https://pkg.go.dev/github.com/goptics/varmq#WithQueuePriority). That option ranks whole queues against each other when several are bound to one worker. [Strategies](https://varmq.goptics.org/guides/strategies/) covers it.
:::

## Capacity

A queue has no limit unless you set one. [`WithQueueCapacity`](https://pkg.go.dev/github.com/goptics/varmq#WithQueueCapacity) bounds how many jobs can wait in it. Pass it when you bind the queue. A value below 1 means no limit.

When the queue is full, `Add` does not block. It returns a `nil` handle and `false`. Treat that as backpressure: retry later, drop the job, or tell your caller to slow down. A full queue, a closed queue and a duplicate [job ID](https://varmq.goptics.org/guides/job-ids/) all give the same `false`. [`IsFull()`](https://pkg.go.dev/github.com/goptics/varmq#IExternalBaseQueue.IsFull) tells you whether the queue is at its capacity.

```go
package main

import (
	"fmt"

	"github.com/goptics/varmq"
)

func main() {
	// Not started, so nothing leaves the queue to make room.
	worker := varmq.NewWorker(
		func(j varmq.Job[string]) {
			fmt.Println("running", j.Data())
		},
		varmq.WithAutoRun(false),
	)

	queue := worker.BindQueue(varmq.WithQueueCapacity(2))

	_, ok := queue.Add("a")
	fmt.Println("add a:", ok)
	_, ok = queue.Add("b")
	fmt.Println("add b:", ok)

	job, ok := queue.Add("c")
	fmt.Println("add c:", ok, "- handle is nil:", job == nil)
	fmt.Println("Len:", queue.Len(), "- IsFull:", queue.IsFull())

	worker.Start()
	worker.WaitUntilIdle()
}
```

Two jobs fit, and `Add` refuses the third with a `nil` handle. The worker is not started, so nothing leaves the queue to make room. Without `WithAutoRun(false)` the worker would take the first jobs at once and the queue would have room again.

Set a capacity below and add jobs until the queue refuses one. Then start the worker: it takes the waiting jobs into a batch, and the queue has room again. `Purge()` and `Close()` are covered in the next section.

Capacity bounds the jobs still in the queue. On a FIFO queue, a worker can take several jobs into a batch. Those jobs are no longer in the queue. So in total, more jobs than the capacity can wait. A priority queue is not batched. See [what batching means for your code](https://varmq.goptics.org/concepts/how-it-works/#what-batching-means-for-your-code).

If you bind your own queue, the capacity reaches it only when it implements [`CapacitySetter`](https://pkg.go.dev/github.com/goptics/varmq#CapacitySetter), and only then does the queue refuse jobs. Without it, `Add` keeps accepting jobs, although `IsFull()` still compares `Len()` with the number you passed.

## Len, Purge and Close

These three work on the queue handle that `Bind...` returns.

**[`Len()`](https://pkg.go.dev/github.com/goptics/varmq#IExternalBaseQueue.Len)** is the number of jobs waiting in the queue.

- It leaves out a job a worker has taken into a batch or parked. [Lifecycle](https://varmq.goptics.org/concepts/lifecycle/#what-happens-to-jobs) explains how this differs from the worker's [`NumPending`](https://pkg.go.dev/github.com/goptics/varmq#Worker.NumPending).
- A job you closed while it waited still counts until the worker reaches it. See [closing a queued job](https://varmq.goptics.org/concepts/jobs/#closing-a-queued-job).

**[`Purge()`](https://pkg.go.dev/github.com/goptics/varmq#IExternalBaseQueue.Purge)** removes every job that has not started and closes each one.

- A purged job's [`Status()`](https://pkg.go.dev/github.com/goptics/varmq#StatusProvider.Status) reads `Closed`, [`Wait`](https://pkg.go.dev/github.com/goptics/varmq#Awaitable.Wait) returns, [`Err`](https://pkg.go.dev/github.com/goptics/varmq#EnqueuedErrJob.Err) returns `nil` and [`Result`](https://pkg.go.dev/github.com/goptics/varmq#EnqueuedResultJob.Result) returns the zero value.
- Jobs a worker had already taken into a batch, or parked, are closed too. The worker closes a batched job as it reaches it.
- A job that is running is not affected.
- Purging also frees the IDs of the jobs it removes.

**[`Close()`](https://pkg.go.dev/github.com/goptics/varmq#IExternalBaseQueue.Close)** stops the queue taking jobs: every later `Add` returns `false`. With the built-in queues, jobs already in the queue stay there and still run. The queue stays closed, and VarMQ has no call to reopen it. The worker is not stopped, and neither are other queues bound to it. For the worker, see the [lifecycle](https://varmq.goptics.org/concepts/lifecycle/). The built-in queues return a `nil` error from `Close`.

```go
package main

import (
	"fmt"

	"github.com/goptics/varmq"
)

func main() {
	worker := varmq.NewWorker(
		func(j varmq.Job[string]) {
			fmt.Println("running", j.Data())
		},
		varmq.WithAutoRun(false),
	)

	queue := worker.BindQueue()

	a, _ := queue.Add("a")
	b, _ := queue.Add("b")
	fmt.Println("Len:", queue.Len())

	queue.Purge()
	fmt.Println("after Purge, Len:", queue.Len(), "- a:", a.Status(), "- b:", b.Status())

	queue.Add("c")
	queue.Close()
	_, ok := queue.Add("d")
	fmt.Println("after Close, add d:", ok)

	// "c" was added before Close, so it still runs.
	worker.Start()
	worker.WaitUntilIdle()
}
```

`Purge` empties the queue and closes both jobs, so their status reads `Closed`. After `Close`, `Add` refuses `d`, but `c`, added before the queue closed, still runs once the worker starts.

## Pausing a queue

[`Pause()`](https://pkg.go.dev/github.com/goptics/varmq#IExternalBaseQueue.Pause) stops every worker from taking jobs from the queue, until [`Resume()`](https://pkg.go.dev/github.com/goptics/varmq#IExternalBaseQueue.Resume). [`IsPaused()`](https://pkg.go.dev/github.com/goptics/varmq#IExternalBaseQueue.IsPaused) reports the state.

```go
queue := worker.BindQueue()
queue.Pause()
queue.Add("waits") // the queue takes the job, but no worker starts it
queue.Resume()     // the worker starts it now
```

- **Adds still work.** The queue takes new jobs while it is paused. They wait until `Resume`.
- **Running jobs finish.** A pause stops new jobs only.
- **Other sources continue.** A worker with several queues still takes jobs from the others.
- **A paused queue's jobs are not pending.** The worker's `Wait` and `WaitUntilIdle` return without them.
- **On shared storage, the pause is in the storage.** Every process that takes from the queue stops, and the pause survives a restart.
- **The storage must support it.** Without that support, `Pause` and `Resume` return [`ErrPauseUnsupported`](https://pkg.go.dev/github.com/goptics/varmq#ErrPauseUnsupported). The in-memory queues support it.

A queue pause is not a worker pause. [`Worker.Pause`](https://pkg.go.dev/github.com/goptics/varmq#Worker.Pause) pauses one worker in this process, and all of its sources. A worker takes a job only when neither is paused. The [REST API](https://varmq.goptics.org/operations/rest-api/#queues-and-jobs) can pause and resume a queue too.

## Your own queue

[`WithQueue`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.WithQueue) and [`WithPriorityQueue`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.WithPriorityQueue) bind a queue you wrote, instead of an in-memory one. They also bind shared storage such as redisq or sqliteq: see [persistence](https://varmq.goptics.org/persistence/overview/). The queue has to implement [`IQueue`](https://pkg.go.dev/github.com/goptics/varmq#IQueue) or [`IPriorityQueue`](https://pkg.go.dev/github.com/goptics/varmq#IPriorityQueue).

The worker calls [`Enqueue`](https://pkg.go.dev/github.com/goptics/varmq#IQueue.Enqueue) when you call `Add` without a job ID, and [`EnqueueOnce`](https://pkg.go.dev/github.com/goptics/varmq#IQueue.EnqueueOnce) when the job has an ID. It calls [`Dequeue`](https://pkg.go.dev/github.com/goptics/varmq#IBaseQueue.Dequeue) when it has a free slot. The items are the jobs themselves, so store them and return them unchanged. `Purge` uses [`Values`](https://pkg.go.dev/github.com/goptics/varmq#IBaseQueue.Values) to find the jobs to close, so `Values` has to return what is in the queue.

The worker batches a queue passed to `WithQueue` like the built-in FIFO queue, so it can take several jobs at once. The exception is a queue that also implements [`IAcknowledgeable`](https://pkg.go.dev/github.com/goptics/varmq#IAcknowledgeable). A queue passed to `WithPriorityQueue` is handled like the built-in priority queue, one job at a time.

Optional interfaces add behaviour, such as `CapacitySetter`, above, for `WithQueueCapacity`, and [`QueuePauser`](https://pkg.go.dev/github.com/goptics/varmq#QueuePauser) for a queue pause. [`EnqueueOnce`](https://pkg.go.dev/github.com/goptics/varmq#IQueue.EnqueueOnce), part of `IQueue` and `IPriorityQueue`, does the [job ID](https://varmq.goptics.org/guides/job-ids/) checks. [Adapters](https://varmq.goptics.org/persistence/adapters/) lists every queue interface. For queues that survive a restart or are shared between processes, see [persistence](https://varmq.goptics.org/persistence/overview/).

Next: [Waiting](https://varmq.goptics.org/guides/waiting/).
