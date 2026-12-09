# Verification

What the final gate runs and what it found. Run on 2026-12-04 against the working tree, Node v22.23.2 and Bun 1.4.4, Linux.

## The gate

```sh
npm run typecheck && npm run build && npm test
```

`npm test` runs `test:node` and `test:bun`. Each one rebuilds `dist/`, compiles the tests with `tsconfig.test.json` into `.test-build/`, then runs every test file: unit, integration, contract (spec drift, openapi, persistent contract), examples, and the packed-package smoke tests (tarball content, install and run of the built exports and every example on both runtimes, type-check from the packed `.d.ts`, no internals in the `.d.ts`).

Also checked:

- Clean install of the lockfile into an empty directory: `bun install --frozen-lockfile` installs `typescript@5.9.3`, `@types/node@22.20.7` and `undici-types`. `npm ci` needs a network and a `package-lock.json`; neither is present, so it was not run.
- Zero runtime dependencies: `dependencies`, `peerDependencies` and `optionalDependencies` are empty (asserted by the repository test suite, also on the packed `package.json`).
- Vendored `spec/openapi.yaml`, `spec/hub.md` and `spec/redis-storage.md` are byte-identical to Go v1.11.0 (repository spec-drift test).

## Results

| Run | Node | Bun |
| --- | --- | --- |
| Gate after review fixes: `push()` across handles on one storage, `push(JobCell)` as data, throwing release waiter | 780 of 780 pass | 791 of 791 pass |
| Gate after slim `JobCell`, single-promise results, `push()` | 777 of 777 pass | 788 of 788 pass |
| Gate after perf fixes, `private` members, comment cleanup, deprecated API removal | 770 of 770 pass | 781 of 781 pass |
| Final gate, `dist/` and `.test-build/` deleted first | 769 of 769 pass | 780 of 780 pass |
| Final gate, two more runs | 769 of 769 pass, twice | 780 of 780 pass, twice |
| Final gate on 2 CPUs (`taskset -c 0,1`) | 769 of 769 pass | 780 of 780 pass |
| Earlier runs (before the last test additions) | 768 of 768, three times | 779 of 779, three times |

`node_modules` was reused, not reinstalled: there is no network for a fresh `npm ci`.

No failed, skipped or cancelled test. No uncaught exception or unhandled rejection in any log. The suite leaves no temp directory or timer behind. Bun runs 11 more tests than Node (the `Bun.serve` cases). Before the fix wave: Node 727, Bun 738.

## Fix wave covered by the gate

Release blockers fixed test-first (repository test `parity-fixes`): signal abort while Paused or Pausing, and a pre-aborted `start()` (RB1); in-memory `close()` keeps the resume hook (RB2); durable priority `addAll` uses priority 0 (RB3); operations doc names `job.signal` and `worker.signal` correctly (RB4). Also `JobParseError`, concurrency and retention normalisation, durable `addAll` member rejection, hub config checks, direct suite tests for topics, `func`, strategies and worker state errors, and the doc and code nits.

## Remaining differences

All are listed in the [migration guide](migration-v1-11.md#differences-from-go) and in the [parity matrix](parity-matrix.md). No row of the matrix is missing.

Open owner decisions, left as they are:

1. Package version (`0.1.0`).
2. `repository`, `homepage`, `bugs` not set.
3. `engines.node >=22.0.0` while examples need Node 22.18 (or `--experimental-strip-types`, 22.6 and later).
4. `tsconfig` `paths` runs `src` under Bun inside the repository.
5. Public surface wider than Go (`AsyncChannel`, `Countdown`, `Heap`, source classes).
6. Refused cancelled finish leaves the job closed without an ack; Go restores the ack.

Also remaining: `stoppedRetentionMs` of 2^31 ms or more overflows `setTimeout` and removes the worker at once (Go keeps it), and `Infinity` means the 60 s default. Use 0 to keep a worker. The same `setTimeout` ceiling applies to finite `HubTiming` values of 2^31 ms or more.

Security: behind `Bun.serve`, `request.url` arrives normalised, so the raw-target prefix check is not available; use `nodeListener`, normalise at the proxy, or enforce access control in the application.

Not verified here: behaviour against a real Redis or SQLite adapter (none is in scope; the in-memory contract fakes stand in), and Bun throughput beyond the 3 to 9 % gap on cheap jobs at concurrency above 1 measured in the earlier bench.
