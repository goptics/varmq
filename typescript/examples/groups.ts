import { ErrWorker, ResultWorker } from "@goptics/varmq"

// addAll returns one group handle for the whole batch.
const doubler = new ResultWorker<number, number>((job) => job.data * 2)
const group = doubler.bindQueue().addAll([{ data: 1 }, { data: 2 }, { data: 3 }])
const results: number[] = []
for await (const r of group.results()) results.push(r.data!)
console.log(`results: ${results.join(",")}`)

// An error group streams the errors of its failed members.
const checker = new ErrWorker<number>((job) => (job.data % 2 === 1 ? new Error(`odd ${job.data}`) : null))
const checks = checker.bindQueue().addAll([{ data: 1 }, { data: 2 }, { data: 3 }])
const errors: string[] = []
for await (const e of checks.errs()) errors.push(e.message)
console.log(`errors: ${errors.join(",")}`)
