# Contributing to VarMQ

VarMQ is a typed worker pool and message queue for Go. Use this guide for
local setup and pull requests. See the [Code of Conduct](CODE_OF_CONDUCT.md)
before contributing.

## Ways to help

- Report bugs with a minimal program, the expected result, and the actual
  result. Include the Go version and the queue type (in-memory, persistent,
  distributed).
- Request features with the use case and desired outcome.
- Write a storage adapter for a new backend (see [Add a storage adapter](#add-a-storage-adapter)).
- Improve documentation under `docs/`.

## Requirements

- Go, version from `go.mod`
- [Lefthook](https://github.com/evilmartians/lefthook) (installed by `make init`)
- Docker, only for the Redis examples
- Node and pnpm, only for the docs site

## Setup and commands

```bash
make init       # install lefthook hooks, go mod tidy + vendor
make test       # go test -race -count=1 -timeout 5m -v ./...
make bench      # micro-benchmarks, root package, -cpu=1
make format     # gofmt -w .
make diagrams   # regenerate README SVGs from assets/diagrams/gen (python3)
```

Run one test:

```bash
go test -race -run TestName .
go test -race -run TestName ./internal/topics
```

`contract/` and several `examples/` have their own `go.mod`, so `./...` from
the root skips them. Run their tests from inside that directory:

```bash
cd contract && go test -race ./...
```

Redis examples need a local Redis:

```bash
docker compose -f examples/compose.yml up -d
```

Docs site (Astro + Starlight):

```bash
cd docs
pnpm install
pnpm dev     # dev server
pnpm build   # production build
pnpm test    # node --test over src/**/*.test.ts
```

Every docs page follows `docs/DESIGN.md`. Use the tokens in
`src/styles/tokens.css`, never raw hex.

### Git hooks

- **pre-commit** rejects images and binaries over 3 MB.
- **pre-push** runs `go test -race -count=1 ./...` when Go files change.

## Layout

```text
main.go, worker*.go   worker constructors, event loop, pool, lifecycle, parking
source*.go            sources and source managers (scheduler input)
queue.go, priority.go in-memory queues
topic.go              fan-out topics
workflow*.go          workflows
mux.go                REST API
interface.go          queue interfaces storage adapters implement
contract/             dependency-free types shared with adapters (own go.mod)
spec/                 OpenAPI and Redis storage specs
internal/             pool, queues, topics, helpers
mocks/                in-memory persistent/distributed queues for tests
examples/             runnable examples
docs/                 Astro Starlight site
```

See [How It Works](https://varmq.goptics.org/concepts/how-it-works/) for the
event loop and batch dispatch.

## Scheduler and concurrency changes

- Concurrency invariants live in comments next to the code (`reserve`,
  `dispatchCredit`, `creditManager`, `park`). Read them before you change
  the scheduler.
- Always run tests with `-race`.
- Benchmark at low and high CPU counts and compare before and after:

  ```bash
  go test -bench=BenchmarkX -benchmem -cpu=4,24 -run=^$
  ```

- If dispatch behaviour changes, update the README "How It Works" text, the
  batch tables in `docs/src/content/docs/(go)/concepts/how-it-works.mdx`, and run
  `make diagrams`.

## Add a storage adapter

Adapters live in their own repositories (for example
[redisq](https://github.com/goptics/redisq) and
[sqliteq](https://github.com/goptics/sqliteq)). Implement the interfaces in
`interface.go`, described in the
[Adapters guide](https://varmq.goptics.org/persistence/adapters/). Use
`mocks/` as a reference implementation.

## Submit a change

1. Create a focused branch: `feat/...`, `fix/...`, `perf/...`, `refactor/...`,
   `test/...`, or `docs/...`.
2. Add or update tests for the affected behaviour.
3. Run `make test` and `make format`. For scheduler changes, include
   benchmark numbers.
4. Use [Conventional Commits](https://www.conventionalcommits.org/), such as
   `fix: prevent cancellation race during worker startup`. Mark breaking
   changes with `!` (`perf!: ...`).
5. Add user-facing changes under `## [Unreleased]` in `CHANGELOG.md` with the
   PR number.
6. Open a focused pull request using the template. Describe what changed and
   why, and link related issues.

CI runs race tests with coverage and a benchmark pass on pull requests.

## Questions

Open an [issue](https://github.com/goptics/varmq/issues) or discussion on GitHub.
