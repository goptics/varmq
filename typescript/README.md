# @goptics/varmq

Typed worker pool and message queue for TypeScript. In-memory, priority, persistent and distributed queues, topic fan-out, workflows, REST inspection and a hub client. TypeScript port of Go [varmq](https://github.com/goptics/varmq) v1.11.0.

- ESM only. Node >= 22, Bun >= 1.1. Zero runtime dependencies.
- Class-based, camelCase API. Promises and `AbortSignal` where Go uses blocking calls and contexts.
- No storage adapters ship here. Persistent and distributed queues take an adapter you supply (see [persistence](docs/persistence.md)). In-memory fake of the queue, distributed, result, outcome, cancel and pause contracts: [`examples/fake-store.ts`](examples/fake-store.ts).

## Install

```sh
npm install @goptics/varmq
```

## Quick start

```ts
import { Worker } from "@goptics/varmq"
```

```ts
// Plain worker: the handler runs once per job; a throw fails the job.
const worker = new Worker<string>((job) => {
  console.log(`processed ${job.data}`)
})
const queue = worker.bindQueue()
queue.add("ada")
queue.add("grace")
await worker.wait()
```

Everything imports from `@goptics/varmq`. `bindQueue()` returns an in-memory queue. `add()` is synchronous and returns a job handle (`null` if refused). `wait()` resolves when nothing is pending and nothing runs.

## Features

| Area | Where |
| --- | --- |
| Workers: plain, error, result; concurrency; strategies; lifecycle; waits | [workers and queues](docs/workers-and-queues.md) |
| In-memory FIFO and priority queues; `addAll` groups; job ids | [workers and queues](docs/workers-and-queues.md) |
| Topics (fan-out) | [workers and queues](docs/workers-and-queues.md#topics) |
| Persistent and distributed queues, producers, remote jobs, cancel, queue pause | [persistence](docs/persistence.md) |
| Adapter contracts and author notes | [persistence](docs/persistence.md#adapter-author-notes) |
| Workflows (DAG, undo, results between tasks) | [workflows](docs/workflows.md) |
| REST API, inspection, instances, hub client, security | [operations](docs/operations.md) |
| Upgrading from 0.1.0 | [migration](docs/migration-v1-11.md) |

## Examples

Every example is run by the test suite. Run one from a clone after `npm run build`:

```sh
node --experimental-strip-types --no-warnings examples/basic.ts   # Node >= 22.18 needs no flag
bun examples/basic.ts
```

| File | Shows |
| --- | --- |
| `basic.ts` | plain, error and result workers |
| `priority.ts` | priority queue ordering |
| `groups.ts` | `addAll`, `results()`, `errs()` |
| `topic.ts` | fan-out to two workers |
| `multi-queue.ts` | one worker, several queues, strategy |
| `lifecycle.ts` | pause, resume, tune, queue pause, stop |
| `persistent.ts` | durable queue over an adapter, exact pending count |
| `remote-job.ts` | producer and consumer on shared storage, `openResultJob` |
| `cancel.ts` | in-memory and durable cancel |
| `workflow.ts` | DAG with results passed between tasks |
| `rest.ts` | REST API through `nodeListener` |
| `instances.ts` | instance records through an `InstanceRegistry` |
| `hub.ts` | `HubClient` against a minimal hub |

## Delivery guarantees

| Where | Guarantee | Notes |
| --- | --- | --- |
| In-memory queue | At most once | Jobs live in the process. Lost if it exits. |
| Persistent / distributed adapter | Set by the adapter | A faithful adapter redelivers a job whose consumer dies or whose ack is lost: at least once. Make handlers safe to run twice. |
| `add` with a given `jobId` on an adapter | Stored once per id | Only caller-given ids are offered for dedup. The job can still run twice. |
| Topic | At most once, per subscription | Each subscribed worker gets every payload published after it subscribed. |

Cancel is cooperative: a running job stops only if its handler watches `job.signal`. Nothing retries a failed job.

## Runtime notes

- Handlers must be async to keep the process responsive. A synchronous CPU-bound handler blocks the event loop, REST, instance reporting and hub heartbeats until it returns. Liveness guarantees apply to async handlers. Run CPU-heavy work in a `worker_threads` Worker and `await` it.
- In-memory facades are synchronous (`add`, `len`). Durable facades are async (`add`, `len()`, `purge()`, `close()`, `pause()`).
- `worker.numPending` is a synchronous hint. `await worker.numPendingExact()` reads storage.
- The REST API has no authentication. Read [security](docs/operations.md#security) before you expose it.

## License

MIT. See [LICENSE](LICENSE).
