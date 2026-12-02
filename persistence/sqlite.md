# SQLite

Queues in a SQLite file with sqliteq: setup, programs to run, and what happens to unacknowledged jobs.

[sqliteq](https://github.com/goptics/sqliteq) is the SQLite adapter for VarMQ. It keeps jobs in SQLite database files, so jobs survive a restart of the process with no server to run. It is for one process: it cannot wake workers in other processes. Read [persistence and distribution](https://varmq.goptics.org/persistence/overview/) first for what such a queue does.

:::caution
Use one process for each database file. A second process that opens a queue on the same file puts back the jobs the first process is running, and they run twice. See [jobs that were not acknowledged](#jobs-that-were-not-acknowledged).
:::

## Setup

Three steps set it up:

A queue name may only hold letters, digits, `.`, `_` and `-`. The files use write-ahead logging.

To keep every queue in one file instead, pass [`WithSingleFile()`](https://pkg.go.dev/github.com/goptics/sqliteq#WithSingleFile): the path is then the database file, with one table for each queue. That is also how to open a file written by an older sqliteq, which kept every queue in one file. `New` returns an error when the path does not fit the layout, such as a file path without `WithSingleFile()`.

| Constructor | Order | Bind it with |
|---|---|---|
| [`NewQueue`](https://pkg.go.dev/github.com/goptics/sqliteq#Queues.NewQueue) | first in, first out | [`WithQueue`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.WithQueue) |
| [`NewPriorityQueue`](https://pkg.go.dev/github.com/goptics/sqliteq#Queues.NewPriorityQueue) | lowest number first | [`WithPriorityQueue`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.WithPriorityQueue) |

Both take the name of the queue and return an error as well as the queue. Within one process, asking for the same name again returns the same queue. [`WithRemoveOnComplete(false)`](https://pkg.go.dev/github.com/goptics/sqliteq#WithRemoveOnComplete) is an option for either. It keeps an acknowledged job in the table, marked as completed, where the default deletes it.

## A persistent queue

The program below binds a queue to a worker with concurrency 1, adds ten jobs, and waits for them.

```go
package main

import (
	"fmt"
	"time"

	"github.com/goptics/sqliteq"
	"github.com/goptics/varmq"
)

func main() {
	sdb, err := sqliteq.New("data")
	if err != nil {
		panic(err)
	}
	defer sdb.Close()

	pq, err := sdb.NewQueue("jobs")
	if err != nil {
		panic(err)
	}
	defer pq.Close()

	worker := varmq.NewWorker(
		func(j varmq.Job[string]) {
			fmt.Println("processing", j.Data())
			time.Sleep(time.Second)
			fmt.Println("processed", j.Data())
		},
		varmq.WithAutoRun(false),
	)

	queue := worker.WithQueue(pq)
	fmt.Println("left in the file by an earlier run:", queue.Len())

	// Start after the bind, so the worker looks at jobs already in the file.
	worker.Start()

	for i := range 10 {
		queue.Add(fmt.Sprintf("task %d", i))
	}

	worker.WaitAndStop()
}
```

Three choices in it matter:

- **The worker is created with [`WithAutoRun(false)`](https://pkg.go.dev/github.com/goptics/varmq#WithAutoRun) and started after the bind.** Binding an sqliteq queue already makes the worker look for jobs that a previous run left in the file. [The overview](https://varmq.goptics.org/persistence/overview/#starting-a-worker-on-a-non-empty-queue) says this. Starting the worker later only delays it while the program counts the jobs.
- **[`queue.Len()`](https://pkg.go.dev/github.com/goptics/varmq#IExternalBaseQueue.Len) is read before [`Start`](https://pkg.go.dev/github.com/goptics/varmq#Worker.Start).** It counts the jobs in the table that are waiting, not the ones a worker has taken.
- **Every job finishes before the deferred closes run.** [`WaitAndStop`](https://pkg.go.dev/github.com/goptics/varmq#Worker.WaitAndStop) lets every job run, then stops the worker.

### Run locally

1. Make a module, save the program as `main.go` and add the dependencies:

   ```bash
   mkdir sqlite-persistent && cd sqlite-persistent
   go mod init sqlite-persistent
   go get github.com/goptics/varmq github.com/goptics/sqliteq
   ```

2. Run it with `go run .`. It creates the folder `data`, with `jobs.db` in it. The first run prints `left in the file by an earlier run: 0`, then a `processing` line and a `processed` line for each job, one second apart. Concurrency is 1, so they run in the order they were added.
3. Run it again, and press Ctrl+C a few seconds in.
4. Run it a third time. It prints how many jobs are left, and the worker runs those first, before the ten new ones. The job that was running when you pressed Ctrl+C is one of them, which [the next section](#jobs-that-were-not-acknowledged) explains.

Delete the `data` folder to start from an empty queue. SQLite also keeps `jobs.db-wal` and `jobs.db-shm` next to `jobs.db` while the file is open.

## A priority queue

`NewPriorityQueue` gives a queue that gives out the lowest number first. [`WithPriorityQueue`](https://pkg.go.dev/github.com/goptics/varmq#IWorkerBinder.WithPriorityQueue) binds it, and [`Add`](https://pkg.go.dev/github.com/goptics/varmq#PriorityQueue.Add) on the handle takes the priority after the data.

```go
package main

import (
	"fmt"

	"github.com/goptics/sqliteq"
	"github.com/goptics/varmq"
)

func main() {
	sdb, err := sqliteq.New("data")
	if err != nil {
		panic(err)
	}
	defer sdb.Close()

	pq, err := sdb.NewPriorityQueue("priority_jobs")
	if err != nil {
		panic(err)
	}
	defer pq.Close()

	worker := varmq.NewWorker(
		func(j varmq.Job[string]) {
			fmt.Println("processing", j.Data())
		},
		varmq.WithAutoRun(false),
	)

	queue := worker.WithPriorityQueue(pq)

	// A lower number runs first.
	queue.Add("report", 10)
	queue.Add("alert", 1)
	queue.Add("newsletter", 5)

	worker.Start()
	worker.WaitAndStop()
}
```

### Run locally

Make a module the way the first program's steps do, with this program as `main.go` and `sqlite-priority` as the module name, and run it. It creates `data/priority_jobs.db` and prints:

```
processing alert
processing newsletter
processing report
```

Run it again and it reopens the same file, adds three more jobs and prints the same three lines. Jobs with the same priority come out in the order they were added.

## Jobs that were not acknowledged

[The overview](https://varmq.goptics.org/persistence/overview/#acknowledgement) describes when VarMQ acknowledges a job. This is what sqliteq does with a job that was taken and not acknowledged, for example because the process died.

The scene below shows the table of a queue named `jobs`. Take a job, then kill the process and restart the program. Or open the file from a second process while the job runs.

- **A job has a status in its row.** A new row is `pending`. When the worker takes the job, one statement turns the row into `processing`. [`Acknowledge`](https://pkg.go.dev/github.com/goptics/sqliteq#Queue.Acknowledge) deletes the row, or marks it `completed` with `WithRemoveOnComplete(false)`. It only matches a row that is `processing`.
- **Taken jobs return to `pending` when a queue is first opened.** A process can open a queue with `NewQueue` or `NewPriorityQueue`. The first time it does this, sqliteq sets every `processing` row that was not acknowledged back to `pending`. It does this once per queue in each process, and at no other time.
- **So a job from a crashed run comes back on the next start.** The job that was running when the process died is `processing` in the file. The next program that creates the queue puts it back. Then the job runs again. There is no timeout. In the run above, that is the job you interrupted.
- **It also puts back jobs that are still running.** sqliteq does not know which process took a row. Another process that opens a queue on the same file returns the first process's running jobs to `pending`, and they run twice. To avoid that, use one process for each database file.
- **[`Len`](https://pkg.go.dev/github.com/goptics/varmq#IExternalBaseQueue.Len) counts `pending` rows only.** A job that is `processing` is counted by the worker's [`NumProcessing`](https://pkg.go.dev/github.com/goptics/varmq#Worker.NumProcessing), not by `Len`.

## Pause, outcome, cancel and workflows

sqliteq supports these VarMQ features. Each guide has the details.

- **[Queue pause](https://varmq.goptics.org/guides/queues/#pausing-a-queue):** the pause is kept in the file, so it survives a restart.
- **[Job outcome](https://varmq.goptics.org/concepts/jobs/#jobs-in-other-processes):** the handle of a job with an ID learns how the job ended, with a result worker's result.
- **[Cancel](https://varmq.goptics.org/concepts/jobs/#cancelling-a-job):** a cancel reaches a job with an ID, whether it waits or runs.
- **[Workflows](https://varmq.goptics.org/guides/workflows/#workflows-on-sqlite):** `sqliteq.NewWorkflowStore` keeps workflows in SQLite, so they survive a restart.

## Other details

- **A worker takes several jobs in one statement.** sqliteq implements [`IBatchAcknowledgeable`](https://pkg.go.dev/github.com/goptics/varmq#IBatchAcknowledgeable). So a worker with only this queue claims as many jobs as it has free slots in one statement, up to 64. Each job starts on its own goroutine at once.
- **Job IDs are checked.** sqliteq checks job IDs in [`EnqueueOnce`](https://pkg.go.dev/github.com/goptics/varmq#IQueue.EnqueueOnce). An `Add` with [`WithJobId`](https://pkg.go.dev/github.com/goptics/varmq#WithJobId) stores nothing while a row with that ID exists: `pending`, `processing`, or `completed` or `failed` with `WithRemoveOnComplete(false)`. Once the job is acknowledged and its row deleted, the ID can be added again.
- **[`Purge`](https://pkg.go.dev/github.com/goptics/sqliteq#Queue.Purge) deletes every row.** That includes the `processing` row of a job that is running. When the job finishes, its `Acknowledge` finds no row and returns `false`, and the worker reports [`ErrAcknowledgeJob`](https://pkg.go.dev/github.com/goptics/varmq#ErrAcknowledgeJob) to [`Errs()`](https://pkg.go.dev/github.com/goptics/varmq#Worker.Errs) and the handler. The job's function has run, so the error is about the bookkeeping.
- **There is no capacity.** sqliteq does not implement [`CapacitySetter`](https://pkg.go.dev/github.com/goptics/varmq#CapacitySetter), so [`WithQueueCapacity`](https://pkg.go.dev/github.com/goptics/varmq#WithQueueCapacity) does not make `Add` refuse jobs.
- **[`Close`](https://pkg.go.dev/github.com/goptics/sqliteq#Queue.Close) only stops the queue.** It makes later [`Enqueue`](https://pkg.go.dev/github.com/goptics/sqliteq#Queue.Enqueue) and [`Dequeue`](https://pkg.go.dev/github.com/goptics/sqliteq#Queue.Dequeue) calls on that queue fail, for every holder of it in the process. It does not close the database. [`Close`](https://pkg.go.dev/github.com/goptics/sqliteq#Queues.Close) on the `Queues` value does.

Next: [Adapters](https://varmq.goptics.org/persistence/adapters/).
