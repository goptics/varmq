import { InvalidStoreError, ScopeRegisteredError } from "../errors.ts"
import type { TaskEnd, WorkflowPlan, WorkflowRecord, WorkflowState } from "./types.ts"

/** A storage scope. Two durable objects with one scope id share state. */
export interface Scoped {
  scopeId(): string
}

/** The workflow state a storage keeps. All transitions are idempotent: a repeated finish or submit changes nothing. */
export interface WorkflowStore extends Scoped {
  /** Stores the plan and pushes its roots. Same id and hash: success. Same id, other hash: WorkflowExistsError. */
  submit(plan: WorkflowPlan, signal?: AbortSignal): Promise<void>
  /** Cancels the workflow. `undo` undefined: compensation as submitted; else overrides. */
  cancel(id: string, undo?: boolean, signal?: AbortSignal): Promise<void>
  /** The pre-run check: may the task (undo: its undo job) run now. */
  runnable(workflowId: string, task: string, undo: boolean): Promise<boolean>
  /** The stored result JSON of the task's dependency (DepFailedError / NoResultError). */
  depResult(workflowId: string, task: string): Promise<string>
  record(id: string, signal?: AbortSignal): Promise<WorkflowRecord>
  /**
   * Settles the task's job (ackId on queue queueId), records the outcome and pushes what it releases,
   * atomically or in a way redelivery and `runnable` make safe. Returns the ids of the queues it
   * pushed into, so the caller wakes its local consumers.
   * A re-finish of an ended task changes nothing and returns every push-target queue id of the
   * workflow, so a wake lost with the first reply is not lost for good. A gone (expired) workflow
   * settles the item and returns ok with no ids: false would redeliver it forever.
   * MemoryWorkflowStore differs: its jobs finish through sync `finish`, so a re-finish returns no
   * ids and a gone workflow returns ok false. Durable adapters follow the rules above.
   */
  finishTask(queueId: string, ackId: string, end: TaskEnd): Promise<{ pushed: string[]; ok: boolean }>
}

/** Lists workflows: `state` "" for every state, newest first (createdAt, then id). */
export interface WorkflowInspector extends Scoped {
  workflows(state: WorkflowState | "", offset: number, limit: number): Promise<WorkflowRecord[]>
}

/**
 * Optional marker for an inspector whose storage is a file on the host (SQLite): the same
 * path on two hosts is two stores, so GET /workflow-counts hashes the host into its id.
 */
export interface HostLocal {
  hostLocal(): void
}

/** What a workflow listing sorts on. */
export interface WorkflowKey {
  id: string
  createdAt: number
}

/** Optional for an inspector: listing without the records. */
export interface WorkflowKeyLister {
  workflowKeys(state: WorkflowState | "", offset: number, limit: number): Promise<WorkflowKey[]>
}

/** Optional for an inspector: workflows per state. A state with none may be absent. */
export interface WorkflowCounter {
  workflowCounts(): Promise<Partial<Record<WorkflowState, number>>>
}

const stores = new Map<string, WorkflowStore>()

/**
 * Makes `store` the store of its scope. Registering it again is a no-op;
 * another store for the same scope is ScopeRegisteredError.
 */
export function registerWorkflowStore(store: WorkflowStore): void {
  const scope = store?.scopeId?.()
  if (!scope) throw new InvalidStoreError()
  const cur = stores.get(scope)
  if (cur !== undefined && cur !== store) throw new ScopeRegisteredError()
  stores.set(scope, store)
}

export function unregisterWorkflowStore(store: WorkflowStore): void {
  const scope = store.scopeId()
  if (stores.get(scope) === store) stores.delete(scope)
}

export function lookupWorkflowStore(scope: string): WorkflowStore | undefined {
  return stores.get(scope)
}

export function workflowStores(): WorkflowStore[] {
  return [...stores.values()]
}
