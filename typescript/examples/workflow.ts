import { ErrWorker, MemoryWorkflowStore, ResultWorker, TaskContext, Workflow } from "@goptics/varmq"

const store = new MemoryWorkflowStore()

const upload = new ResultWorker<string, string>((job) => {
  console.log("upload")
  return `file:${job.data}`
}).bindQueue()
const thumbs = new ResultWorker<number, number>((job) => {
  console.log(`thumb ${job.data}`)
  return job.data * 10
}).bindQueue()
const email = new ErrWorker<string>(async (job) => {
  // A task reads the results of its dependencies through TaskContext.
  const ctx = TaskContext.from(job)!
  const small = await ctx.result<number>("small")
  const large = await ctx.result<number>("large")
  console.log(`email ${small}+${large}`)
  return null
}).bindQueue()

const wf = new Workflow(store, { id: "release" })
const up = wf.add("upload", upload, "x")
const small = wf.add("small", thumbs, 64).after(up)
const large = wf.add("large", thumbs, 512).after(up)
wf.add("email", email, "to").after(small, large)

await wf.submit()
const record = await wf.wait()
console.log(`workflow: ${record.state}`)
