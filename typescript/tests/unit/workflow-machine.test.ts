import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { type Effect, type MachineState, type MachineTask, WorkflowMachine } from "../../src/workflow/machine.ts"
import type { JobState, Outcome, TaskEnd, TaskPlan, WorkflowPlan, WorkflowState } from "../../src/workflow/types.ts"

const ok: Outcome = "completed"
const bad: Outcome = "failed"
const gone: Outcome = "cancelled"

interface MTask {
  name: string
  deps?: string[]
  always?: boolean
  undo?: boolean
}

function mplan(failFast: boolean, ...ts: MTask[]): WorkflowPlan {
  const tasks: TaskPlan[] = ts.map((t) => ({
    name: t.name,
    jobId: "",
    queueId: "",
    priority: 0,
    hasPriority: false,
    deps: t.deps ?? [],
    always: t.always ?? false,
    ...(t.undo ? { undo: { jobId: "", queueId: "" } } : {}),
  }))
  return { id: "wf", failFast, undoOnCancel: false, tasks, hash: "" }
}

type Step =
  | { kind: "finish"; task: string; out: Outcome; undo: boolean; effects: string[] }
  | { kind: "cancel"; undo: boolean; effects: string[] }

const fin = (task: string, out: Outcome, ...effects: string[]): Step => ({ kind: "finish", task, out, undo: false, effects })
const finUndo = (task: string, out: Outcome, ...effects: string[]): Step => ({ kind: "finish", task, out, undo: true, effects })
const cancelStep = (undo: boolean, ...effects: string[]): Step => ({ kind: "cancel", undo, effects })

function fxStrings(fx: Effect[]): string[] {
  const out: string[] = []
  for (const e of fx) {
    if (e.push !== undefined) out.push(e.undo ? `${e.push}:undo` : e.push)
    if (e.end) out.push(`end:${e.end}`)
  }
  return out
}

const end = (task: string, outcome: Outcome, undo = false, extra: Partial<TaskEnd> = {}): TaskEnd => ({
  workflow: "wf",
  task,
  outcome,
  undo,
  ...extra,
})

function mustFinish(m: WorkflowMachine, e: TaskEnd): string[] {
  return fxStrings(m.finish(e))
}

interface Case {
  name: string
  plan: WorkflowPlan
  roots: string[]
  steps: Step[]
  final: WorkflowState
  states?: Record<string, JobState>
  undos?: Record<string, JobState | "">
}

const cases: Case[] = [
  {
    name: "chain completed",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }, { name: "C", deps: ["B"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), fin("B", ok, "C"), fin("C", ok, "end:completed")],
    final: "completed",
    states: { A: "completed", B: "completed", C: "completed" },
  },
  {
    name: "fan-out pushes in Add order, fan-in waits for both",
    plan: mplan(false, { name: "A" }, { name: "C", deps: ["A"] }, { name: "B", deps: ["A"] }, { name: "D", deps: ["B", "C"] }),
    roots: ["A"],
    steps: [fin("A", ok, "C", "B"), fin("B", ok), fin("C", ok, "D"), fin("D", ok, "end:completed")],
    final: "completed",
  },
  {
    name: "two roots in Add order",
    plan: mplan(false, { name: "Y" }, { name: "X" }),
    roots: ["Y", "X"],
    steps: [fin("X", ok), fin("Y", ok, "end:completed")],
    final: "completed",
  },
  {
    name: "diamond, B failed, D Always: absorbed",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }, { name: "C", deps: ["A"] }, { name: "D", deps: ["B", "C"], always: true }),
    roots: ["A"],
    steps: [fin("A", ok, "B", "C"), fin("B", bad), fin("C", ok, "D"), fin("D", ok, "end:completed")],
    final: "completed",
    states: { A: "completed", B: "failed", C: "completed", D: "completed" },
  },
  {
    name: "diamond, B failed, D not Always: cancelled, failed",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }, { name: "C", deps: ["A"] }, { name: "D", deps: ["B", "C"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B", "C"), fin("B", bad), fin("C", ok, "end:failed")],
    final: "failed",
    states: { A: "completed", B: "failed", C: "completed", D: "cancelled" },
  },
  {
    name: "cancel recursion: C Always after cancelled B, not an extra failure",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }, { name: "C", deps: ["B"], always: true }),
    roots: ["A"],
    steps: [fin("A", bad, "C"), fin("C", ok, "end:failed")],
    final: "failed",
    states: { A: "failed", B: "cancelled", C: "completed" },
  },
  {
    name: "failed with no dependents",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), fin("B", bad, "end:failed")],
    final: "failed",
    states: { A: "completed", B: "failed" },
  },
  {
    name: "undo in reverse DAG, compensated",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"], undo: true }, { name: "C", deps: ["B"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), fin("B", ok, "C"), fin("C", bad, "B:undo"), finUndo("B", ok, "A:undo"), finUndo("A", ok, "end:compensated")],
    final: "compensated",
    states: { A: "completed", B: "completed", C: "failed" },
    undos: { A: "completed", B: "completed", C: "" },
  },
  {
    name: "undo fails, others still run, compensation_failed",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"], undo: true }, { name: "C", deps: ["B"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), fin("B", ok, "C"), fin("C", bad, "B:undo"), finUndo("B", bad, "A:undo"), finUndo("A", ok, "end:compensation_failed")],
    final: "compensation_failed",
    undos: { A: "completed", B: "failed" },
  },
  {
    name: "undo with no completed descendant undo runs at once",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"] }, { name: "C", deps: ["B"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), fin("B", ok, "C"), fin("C", bad, "A:undo"), finUndo("A", ok, "end:compensated")],
    final: "compensated",
  },
  {
    name: "undo of a task whose dependency has no undo",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"], undo: true }, { name: "C", deps: ["B"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), fin("B", ok, "C"), fin("C", bad, "B:undo"), finUndo("B", gone, "end:compensation_failed")],
    final: "compensation_failed",
    undos: { A: "", B: "failed" },
  },
  {
    name: "saga order looks through a task without undo",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"] }, { name: "C", deps: ["B"], undo: true }, { name: "D", deps: ["C"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), fin("B", ok, "C"), fin("C", ok, "D"), fin("D", bad, "C:undo"), finUndo("C", ok, "A:undo"), finUndo("A", ok, "end:compensated")],
    final: "compensated",
    undos: { A: "completed", B: "", C: "completed", D: "" },
  },
  {
    name: "saga order waits for descendants past a failed branch",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"] }, { name: "C", deps: ["B"], always: true, undo: true }, { name: "F", deps: ["C"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), fin("B", bad, "C"), fin("C", ok, "F"), fin("F", bad, "C:undo"), finUndo("C", ok, "A:undo"), finUndo("A", ok, "end:compensated")],
    final: "compensated",
  },
  {
    name: "fan-in undo waits for every completed dependent's undo",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"], undo: true }, { name: "C", deps: ["A"], undo: true }, { name: "D", deps: ["B", "C"] }),
    roots: ["A"],
    steps: [
      fin("A", ok, "B", "C"), fin("B", ok), fin("C", ok, "D"),
      fin("D", bad, "B:undo", "C:undo"),
      finUndo("C", ok),
      finUndo("B", ok, "A:undo"),
      finUndo("A", ok, "end:compensated"),
    ],
    final: "compensated",
  },
  {
    name: "undo only for completed tasks",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"], undo: true }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), fin("B", bad, "A:undo"), finUndo("A", ok, "end:compensated")],
    final: "compensated",
    undos: { A: "completed", B: "" },
  },
  {
    name: "FailFast cancels waiting at once",
    plan: mplan(true, { name: "A" }, { name: "B", deps: ["A"] }, { name: "X" }, { name: "Y", deps: ["X"] }),
    roots: ["A", "X"],
    steps: [fin("A", bad), fin("X", ok, "end:failed")],
    final: "failed",
    states: { A: "failed", B: "cancelled", X: "completed", Y: "cancelled" },
  },
  {
    name: "no FailFast lets unrelated branches finish",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }, { name: "X" }, { name: "Y", deps: ["X"] }),
    roots: ["A", "X"],
    steps: [fin("A", bad), fin("X", ok, "Y"), fin("Y", ok, "end:failed")],
    final: "failed",
    states: { A: "failed", B: "cancelled", X: "completed", Y: "completed" },
  },
  {
    // A's unabsorbed failure fires FailFast (E cancelled, D kept). Q's later failure must not fire it again and cancel D.
    name: "FailFast fires on the first unabsorbed failure only",
    plan: mplan(true, { name: "A" }, { name: "P" }, { name: "Q" }, { name: "D", deps: ["A", "P"], always: true }, { name: "E", deps: ["A"] }),
    roots: ["A", "P", "Q"],
    steps: [fin("A", bad), fin("Q", bad), fin("P", ok, "D"), fin("D", ok, "end:failed")],
    final: "failed",
    states: { A: "failed", P: "completed", Q: "failed", D: "completed", E: "cancelled" },
  },
  {
    name: "FailFast ignores absorbed failure",
    plan: mplan(true, { name: "A" }, { name: "B", deps: ["A"], always: true }, { name: "X" }, { name: "Y", deps: ["X"] }),
    roots: ["A", "X"],
    steps: [fin("A", bad, "B"), fin("X", ok, "Y"), fin("B", ok), fin("Y", ok, "end:completed")],
    final: "completed",
    states: { A: "failed", B: "completed", X: "completed", Y: "completed" },
  },
  {
    // D is A's Always dependent: kept, and still counts W, which FailFast cancelled. E and Y are cancelled.
    name: "FailFast keeps the failed task's Always dependents",
    plan: mplan(true,
      { name: "A" }, { name: "X" }, { name: "W", deps: ["X"] },
      { name: "D", deps: ["A", "X", "W"], always: true },
      { name: "E", deps: ["A"] }, { name: "Y", deps: ["X"] },
    ),
    roots: ["A", "X"],
    steps: [fin("A", bad), fin("X", ok, "D"), fin("D", ok, "end:failed")],
    final: "failed",
    states: { A: "failed", X: "completed", W: "cancelled", D: "completed", E: "cancelled", Y: "cancelled" },
  },
  {
    name: "cancel without undo: pending stays until it finishes",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), cancelStep(false), fin("B", ok, "end:cancelled")],
    final: "cancelled",
    states: { A: "completed", B: "completed" },
    undos: { A: "" },
  },
  {
    name: "cancel waiting task",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"] }, { name: "C", deps: ["B"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), cancelStep(false), fin("B", gone, "end:cancelled")],
    final: "cancelled",
    states: { A: "completed", B: "cancelled", C: "cancelled" },
  },
  {
    name: "cancel with undo compensates",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"] }, { name: "C", deps: ["B"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), cancelStep(true), fin("B", gone, "A:undo"), finUndo("A", ok, "end:compensated")],
    final: "compensated",
    states: { A: "completed", B: "cancelled", C: "cancelled" },
  },
  {
    name: "cancel with undo after an Always dependent completed",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"], always: true }, { name: "X" }),
    roots: ["A", "X"],
    steps: [fin("A", ok, "B"), fin("B", ok), cancelStep(true), fin("X", gone, "A:undo"), finUndo("A", ok, "end:compensated")],
    final: "compensated",
  },
  {
    name: "cancel with undo, no undo to run: cancelled",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), cancelStep(true), fin("B", gone, "end:cancelled")],
    final: "cancelled",
  },
  {
    name: "cancel on ended workflow: no effects",
    plan: mplan(false, { name: "A" }),
    roots: ["A"],
    steps: [fin("A", ok, "end:completed"), cancelStep(true), cancelStep(false)],
    final: "completed",
  },
  {
    name: "second cancel: no effects",
    plan: mplan(false, { name: "A" }),
    roots: ["A"],
    steps: [cancelStep(false), cancelStep(true), fin("A", gone, "end:cancelled")],
    final: "cancelled",
  },
  {
    name: "cancel after a failure keeps its compensation",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"] }, { name: "C", deps: ["A"] }, { name: "D", deps: ["C"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B", "C"), fin("B", bad), cancelStep(false), fin("C", gone, "A:undo"), finUndo("A", ok, "end:compensated")],
    final: "compensated",
    states: { B: "failed", C: "cancelled", D: "cancelled" },
  },
  {
    name: "cancel after a failure, no undo: failed",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }, { name: "C", deps: ["A"] }, { name: "D", deps: ["C"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B", "C"), fin("B", bad), cancelStep(true), fin("C", gone, "end:failed")],
    final: "failed",
  },
  {
    name: "failure after cancel is not a failure",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }, { name: "X" }),
    roots: ["A", "X"],
    steps: [cancelStep(false), fin("A", bad), fin("X", gone, "end:cancelled")],
    final: "cancelled",
    states: { A: "failed", B: "cancelled", X: "cancelled" },
  },
  {
    name: "cancel while compensating: no effects",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"] }),
    roots: ["A"],
    steps: [fin("A", ok, "B"), fin("B", bad, "A:undo"), cancelStep(true), cancelStep(false), finUndo("A", ok, "end:compensated")],
    final: "compensated",
  },
  {
    name: "late finish of a cancelled task ignored",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }, { name: "X" }),
    roots: ["A", "X"],
    steps: [fin("A", bad), fin("B", ok), fin("X", ok, "end:failed")],
    final: "failed",
    states: { A: "failed", B: "cancelled", X: "completed" },
  },
  {
    name: "finish of a waiting task ignored",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }),
    roots: ["A"],
    steps: [fin("B", ok), fin("A", ok, "B"), fin("B", ok, "end:completed")],
    final: "completed",
  },
  {
    name: "idempotent finish",
    plan: mplan(false, { name: "A" }, { name: "B", deps: ["A"] }, { name: "X" }),
    roots: ["A", "X"],
    steps: [fin("A", ok, "B"), fin("A", ok), fin("A", bad), fin("B", ok), fin("B", ok), fin("X", ok, "end:completed"), fin("X", ok)],
    final: "completed",
  },
  {
    name: "idempotent undo finish",
    plan: mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"], undo: true }, { name: "C", deps: ["B"] }),
    roots: ["A"],
    steps: [
      fin("A", ok, "B"), fin("B", ok, "C"), fin("C", bad, "B:undo"),
      finUndo("A", ok), // still waiting: ignored
      finUndo("B", ok, "A:undo"), finUndo("B", ok),
      finUndo("A", ok, "end:compensated"), finUndo("A", ok),
    ],
    final: "compensated",
  },
]

describe("workflow state machine", () => {
  for (const tc of cases) {
    test(tc.name, () => {
      const m = new WorkflowMachine(tc.plan)
      assert.equal(m.state, "running")
      assert.deepEqual(fxStrings(m.roots), tc.roots)
      tc.steps.forEach((st, i) => {
        const got = st.kind === "cancel" ? m.cancel(st.undo) : m.finish(end(st.task, st.out, st.undo))
        assert.deepEqual(fxStrings(got), st.effects, `step ${i} ${JSON.stringify(st)}`)
      })
      assert.equal(m.state, tc.final)
      for (const [name, want] of Object.entries(tc.states ?? {})) assert.equal(m.tasks.get(name)!.state, want, `task ${name}`)
      for (const [name, want] of Object.entries(tc.undos ?? {})) assert.equal(m.tasks.get(name)!.undoState, want, `undo ${name}`)
    })
  }

  test("new state: roots pending, others wait on every dependency", () => {
    const m = new WorkflowMachine(mplan(false, { name: "A" }, { name: "B", deps: ["A"] }, { name: "C", deps: ["A", "B"] }))
    assert.deepEqual(m.order, ["A", "B", "C"])
    assert.equal(m.tasks.get("A")!.state, "pending")
    assert.equal(m.tasks.get("B")!.state, "waiting")
    assert.equal(m.tasks.get("B")!.open, 1)
    assert.equal(m.tasks.get("C")!.open, 2)
  })

  test("unknown task or outcome throws and changes nothing", () => {
    const m = new WorkflowMachine(mplan(false, { name: "A" }))
    assert.throws(() => m.finish(end("nope", ok)))
    assert.throws(() => m.finish(end("A", "lost" as Outcome)))
    assert.equal(m.tasks.get("A")!.state, "pending")
  })

  test("keeps reason and result", () => {
    const m = new WorkflowMachine(mplan(false, { name: "A" }, { name: "B" }))
    m.finish(end("A", ok, false, { result: "1" }))
    m.finish(end("B", bad, false, { reason: "boom" }))
    assert.equal(m.tasks.get("A")!.result, "1")
    assert.equal(m.tasks.get("B")!.reason, "boom")
  })

  test("a processing task still finishes", () => {
    const m = new WorkflowMachine(mplan(false, { name: "A" }))
    m.tasks.get("A")!.state = "processing" // storage marks a popped task processing
    assert.deepEqual(mustFinish(m, end("A", ok)), ["end:completed"])
  })

  test("runnable: the pre-run check", () => {
    const m = new WorkflowMachine(mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"] }, { name: "C", deps: ["B"] }, { name: "X" }))
    assert.equal(m.runnable("A", false), true)
    assert.equal(m.runnable("A", true), false, "no undo while running")
    assert.equal(m.runnable("B", false), false, "waiting task")
    assert.equal(m.runnable("nope", false), false)

    assert.deepEqual(mustFinish(m, end("A", ok)), ["B"])
    assert.equal(m.runnable("A", false), false, "completed task")
    assert.equal(m.runnable("B", false), true)

    m.tasks.get("X")!.state = "processing"
    assert.equal(m.runnable("X", false), false, "processing task")
    m.tasks.get("X")!.state = "pending"

    assert.deepEqual(m.cancel(true), [])
    assert.equal(m.runnable("B", false), false, "pending task of a cancelled workflow")
    assert.equal(m.runnable("C", false), false, "cancelled task")

    assert.deepEqual(mustFinish(m, end("B", gone)), [])
    assert.equal(m.runnable("X", false), false)
    assert.deepEqual(mustFinish(m, end("X", gone)), ["A:undo"])
    assert.equal(m.state, "compensating")
    assert.equal(m.runnable("A", true), true, "pending undo while compensating")
    assert.equal(m.runnable("A", false), false, "forward task while compensating")
    assert.equal(m.runnable("B", true), false, "task with no undo")

    assert.deepEqual(mustFinish(m, end("A", ok, true)), ["end:compensated"])
    assert.equal(m.runnable("A", true), false, "ended undo, ended workflow")
  })

  test("deterministic: same input, same effects, no map order", () => {
    const plan = mplan(false,
      { name: "r", undo: true },
      { name: "e", deps: ["r"], undo: true },
      { name: "a", deps: ["r"], undo: true },
      { name: "q", deps: ["r"], undo: true },
      { name: "z", deps: ["e", "a", "q"] },
    )
    let first: string[] | undefined
    for (let i = 0; i < 50; i++) {
      const m = new WorkflowMachine(plan)
      const all = fxStrings(m.roots)
      for (const n of ["r", "q", "a", "e"]) all.push(...mustFinish(m, end(n, ok)))
      all.push(...mustFinish(m, end("z", bad)))
      for (const n of ["q", "a", "e", "r"]) all.push(...mustFinish(m, end(n, ok, true)))
      if (!first) {
        first = all
        assert.deepEqual(all, ["r", "e", "a", "q", "z", "e:undo", "a:undo", "q:undo", "r:undo", "end:compensated"])
        continue
      }
      assert.deepEqual(all, first)
    }
  })

  test("FailFast: queued non-Always tasks may not start; kept Always dependents may", () => {
    let m = new WorkflowMachine(mplan(true,
      { name: "A" },
      { name: "D", deps: ["A"], always: true },
      { name: "E", deps: ["A"] }, // so A's failure is unabsorbed
      { name: "X" },
      { name: "Y", always: true },
    ))
    assert.equal(m.runnable("X", false), true)
    assert.deepEqual(mustFinish(m, end("A", bad)), ["D"])
    assert.equal(m.runnable("X", false), false, "queued, not started: FailFast stops it")
    assert.equal(m.runnable("D", false), true, "kept Always dependent runs")
    assert.equal(m.runnable("Y", false), true, "Always runs whatever failed")

    m = new WorkflowMachine(mplan(false, { name: "A" }, { name: "X" }))
    mustFinish(m, end("A", bad))
    assert.equal(m.runnable("X", false), true, "no FailFast: unrelated branches finish")
  })

  test("undoOnCancel: the plan's value holds until a cancel gives its own", () => {
    for (const [plan, cancel, want] of [
      [true, true, ["A:undo"]],
      [true, false, ["end:cancelled"]],
      [false, true, ["A:undo"]],
      [false, false, ["end:cancelled"]],
    ] as [boolean, boolean, string[]][]) {
      const p = mplan(false, { name: "A", undo: true }, { name: "B", deps: ["A"] })
      p.undoOnCancel = plan
      const m = new WorkflowMachine(p)
      assert.equal(m.undoOnCancel, plan)
      mustFinish(m, end("A", ok))
      assert.deepEqual(m.cancel(cancel), [], "B is queued")
      assert.equal(m.undoOnCancel, cancel, "the cancel's value is kept")
      assert.deepEqual(mustFinish(m, end("B", gone)), want, JSON.stringify({ plan, cancel }))
    }
  })
  test("a long chain fails without stack overflow (drop walks iteratively)", () => {
    for (const failFast of [false, true]) {
      const n = 20000
      const ts: MTask[] = [{ name: "t0" }]
      for (let i = 1; i < n; i++) ts.push({ name: `t${i}`, deps: [`t${i - 1}`] })
      const m = new WorkflowMachine(mplan(failFast, ...ts))
      assert.deepEqual(mustFinish(m, end("t0", bad)), ["end:failed"], `failFast=${failFast}`)
      assert.equal(m.tasks.get(`t${n - 1}`)!.state, "cancelled")
    }
  })
})

// What a durable store keeps: the flags and a copy of each task (plan shared).
function stored(m: WorkflowMachine): [MachineState, MachineTask[]] {
  const s: MachineState = { state: m.state, failFast: m.failFast, undoOnCancel: m.undoOnCancel, failed: m.failed, cancelled: m.cancelled }
  return [s, m.order.map((n) => ({ ...m.tasks.get(n)! }))]
}

describe("workflow state machine: hydrate from stored state", () => {
  for (const tc of cases) {
    test(`reloaded before every step: ${tc.name}`, () => {
      let m = new WorkflowMachine(tc.plan)
      tc.steps.forEach((st, i) => {
        m = WorkflowMachine.hydrate(...stored(m))
        assert.deepEqual(m.roots, [], "roots were pushed at submit")
        const got = st.kind === "cancel" ? m.cancel(st.undo) : m.finish(end(st.task, st.out, st.undo))
        assert.deepEqual(fxStrings(got), st.effects, `step ${i} ${JSON.stringify(st)}`)
      })
      m = WorkflowMachine.hydrate(...stored(m))
      assert.equal(m.state, tc.final)
      for (const [name, want] of Object.entries(tc.states ?? {})) assert.equal(m.tasks.get(name)!.state, want, `task ${name}`)
      for (const [name, want] of Object.entries(tc.undos ?? {})) assert.equal(m.tasks.get(name)!.undoState, want, `undo ${name}`)
    })
  }

  test("failed and cancelled read back and drive the reloaded machine", () => {
    const m = new WorkflowMachine(mplan(true, { name: "A" }, { name: "B" }, { name: "C", deps: ["A"] }))
    assert.equal(m.failed, false)
    assert.equal(m.cancelled, false)
    mustFinish(m, end("A", bad))
    assert.equal(m.failed, true, "unabsorbed failure")
    const r = WorkflowMachine.hydrate(...stored(m))
    assert.equal(r.failed, true)
    assert.equal(r.runnable("B", false), false, "failFast stop survives the reload")
    assert.deepEqual(r.cancel(true), [], "B still queued")
    assert.equal(r.cancelled, true)
    const r2 = WorkflowMachine.hydrate(...stored(r))
    assert.equal(r2.cancelled, true)
    assert.equal(r2.undoOnCancel, true)
    assert.deepEqual(r2.cancel(false), [], "a second cancel changes nothing")
    assert.deepEqual(mustFinish(r2, end("B", gone)), ["end:failed"], "a failure before the cancel decides the end")
  })

  test("hydrate uses the given task objects", () => {
    const [s, ts] = stored(new WorkflowMachine(mplan(false, { name: "A" }, { name: "B", deps: ["A"] })))
    const m = WorkflowMachine.hydrate(s, ts)
    m.at = 7
    assert.deepEqual(mustFinish(m, end("A", ok, false, { result: "1" })), ["B"])
    assert.equal(ts[0]!.state, "completed")
    assert.equal(ts[0]!.finished, 7)
    assert.equal(ts[1]!.state, "pending")
    assert.equal(ts[1]!.open, 0)
  })
})
