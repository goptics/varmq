import { ScopeMismatchError } from "../errors.ts"
import { JobCell, serializeJob } from "../job/job.ts"
import { memoryScope } from "./memory-store.ts"
import type { MemoryTarget, WorkflowItem } from "./types.ts"

/** What durable storage must name for workflow tasks: its queue (`queueId`) and its scope (`scopeId`, shared with its workflow store). */
export interface QueueIdentity {
  queueId(): string
  scopeId(): string
}

export function memWorkflowItem<T>(
  queueId: string,
  priority: boolean,
  data: T,
  push: (cell: JobCell, prio: number) => boolean,
): WorkflowItem {
  const target: MemoryTarget = {
    queueId,
    push: (item, prio) => {
      if (!(item instanceof JobCell)) return false
      try {
        return push(item, prio)
      } catch {
        return false
      }
    },
  }
  return {
    target: { queueId, queue: target, scope: memoryScope(), priority },
    build: (jobId, tag) => {
      const cell = new JobCell<T>(data, jobId)
      cell.setTask(tag)
      return cell
    },
  }
}

export function durableWorkflowItem<T>(storage: object, priority: boolean, data: T): WorkflowItem {
  const s = storage as Partial<QueueIdentity>
  const queueId = s.queueId?.()
  const scope = s.scopeId?.()
  if (!queueId || !scope) {
    throw new ScopeMismatchError(`queue ${queueId || storage.constructor?.name || "unknown"} can't take workflow tasks`)
  }
  return {
    target: { queueId, queue: storage, scope, priority },
    build: (jobId, tag) => serializeJob(jobId, data, tag),
  }
}
