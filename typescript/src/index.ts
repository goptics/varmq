/**
 * varmq — a typed worker pool and message queue for TypeScript.
 *
 * Each worker is a concurrent pool that pulls jobs from any mix of
 * in-memory, priority, persistent and distributed queues and topics.
 */

// Workers
export { Worker, ErrWorker, ResultWorker, func, errFunc, resultFunc } from "./main.ts"
export type { WorkerHandler, ErrWorkerHandler, ResultWorkerHandler } from "./main.ts"
export { WorkerCore } from "./worker.ts"
export type { AnyWorker } from "./worker.ts"

// Queues
export {
  Queue,
  ErrQueue,
  ResultQueue,
  PriorityQueue,
  ErrPriorityQueue,
  ResultPriorityQueue,
} from "./queues.ts"
export type { FacadeStorage } from "./queues.ts"
export {
  PersistentQueue,
  PersistentPriorityQueue,
  PersistentErrQueue,
  PersistentErrPriorityQueue,
  PersistentResultQueue,
  PersistentResultPriorityQueue,
} from "./persistent.ts"

// Producers: durable handles with no worker
export {
  ProducerQueue,
  ProducerErrQueue,
  ProducerResultQueue,
  ProducerPriorityQueue,
  ProducerErrPriorityQueue,
  ProducerResultPriorityQueue,
  DurableJob,
  DurableResultJob,
  JobDetachedError,
} from "./producer.ts"

// Remote outcomes: handles opened by storage and id
export { RemoteJob, RemoteErrJob, RemoteResultJob, openJob, openErrJob, openResultJob } from "./job/remote.ts"

// Queue pause
export { PauseState, pauseQueue, resumeQueue, isQueuePaused } from "./queue-pause.ts"

// Topics
export { Topic, Subscription } from "./topic.ts"

// Jobs
export {
  QueuedJob,
  QueuedErrJob,
  QueuedResultJob,
  GroupJob,
  ErrGroupJob,
  ResultGroupJob,
  GroupMembership,
} from "./job/handles.ts"
export type {
  Job,
  ErrJob,
  ResultJob,
  GroupJobHandle,
  ErrGroupJobHandle,
  ResultGroupJobHandle,
} from "./job/handles.ts"
export { JobCell, parseStoredJob, serializeJob, remoteResultLimit, jsonByteLength } from "./job/job.ts"

// Storage and adapters
export { Log, Cursor, MemoryQueue, MemoryPriorityQueue } from "./storage/index.ts"
export type {
  IBaseQueue,
  IQueue,
  IPriorityQueue,
  CapacitySetter,
  PendingItem,
  IBatchAcknowledgeable,
  IPersistentQueue,
  IPersistentPriorityQueue,
  IDistributedQueue,
  IDistributedPriorityQueue,
  StoredJobEnvelope,
  ResultAcknowledgeable,
  OutcomeState,
  JobOutcome,
  OutcomeWatcher,
  OutcomeSubscriber,
  JobCanceller,
  CancelNotifier,
  CancelAcknowledgeable,
  QueuePauser,
  PauseNotifier,
} from "./storage/index.ts"

// Sources
export { SourceManager, QueueSource, TopicSource, AckSource, persistentResyncMs } from "./source.ts"
export type { Source } from "./source.ts"

// Configuration and metrics
export {
  configureDefaults,
  setDefaultJobIdGenerator,
  setDefaultErrorHandler,
  setDefaultSignal,
  setDefaultStoppedRetention,
  defaults,
} from "./config.ts"
export type {
  WorkerOptions,
  QueueOptions,
  JobOptions,
  TopicOptions,
  TopicSubscribeOptions,
} from "./config.ts"
export { Metrics } from "./metrics.ts"

// Waits
export type { WaitOptions } from "./wait.ts"

// Shared types and errors
export type { Item, JobResult, JobStatus, WorkerStatus, Strategy } from "./types.ts"
export {
  WorkerStateError,
  JobProcessingError,
  DuplicateSubscriptionError,
  JobParseError,
  JobCancelledError,
  JobAlreadyClosedError,
  CancelUnsupportedError,
  JobEndedError,
  DetachedError,
  RemoteError,
  NoResultError,
  PauseUnsupportedError,
  WorkflowSubmittedError,
  WorkflowExistsError,
  WorkflowNotFoundError,
  DepFailedError,
  ResultTooLargeError,
  ScopeMismatchError,
  ScopeRegisteredError,
  InvalidStoreError,
  WorkflowPlanError,
  JobNotFoundError,
} from "./errors.ts"
export type { WorkerStateCode } from "./errors.ts"

// Workflows
export * from "./workflow/index.ts"

// Inspection: queue records, registries, instance reports
export * from "./inspection/index.ts"

// REST API: the v1.11 routes over standard Fetch Request/Response
export { RestHandler, instanceHeader, maxBodyBytes, maxUrlLength, nodeListener } from "./http/index.ts"
export type { HandleOptions } from "./http/index.ts"

// Hub client: serves the REST API through a hub (vartop) connection
export { HubClient, HubError, HubStatusError } from "./hub/index.ts"
export type { HubClock, HubConnectOptions, HubErrorKind, HubHandler, HubOptions, HubTiming } from "./hub/index.ts"

// Internal helpers (exposed for adapter authors and tests)
export { AsyncChannel } from "./utils/async-channel.ts"
export { Countdown } from "./utils/deferred.ts"
export { Heap } from "./utils/heap.ts"
