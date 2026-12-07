import type { CancelAcknowledgeable, ResultAcknowledgeable } from "./contract-types.ts"

/** Read side shared by the in-memory storages. */
export interface IBaseQueue<J = unknown> {
  /** Number of items waiting in the storage. */
  len(): number
  /** A copy of the waiting items, front first, without consuming them. */
  values(): J[]
  /** Removes every item from the storage. */
  purge(): void
  /** Closes the storage: later enqueues are refused; stored items stay readable. */
  close(): void
}

/** FIFO in-memory storage. */
export interface IQueue<J = unknown> extends IBaseQueue<J> {
  /** Stores an item; false when the storage is full or closed. */
  enqueue(item: J): boolean
  /**
   * Stores an item once per id: false while an item with the same id waits in the
   * storage. The id frees up when the item is dequeued or purged. Required: the queue
   * facades call it for every add that carries a caller-given id.
   */
  enqueueOnce(item: J, id: string): boolean
  /** Takes and returns the front item, or null when empty. */
  dequeue(): J | null
}

/** Priority in-memory storage; the smallest priority number comes out first. */
export interface IPriorityQueue<J = unknown> extends IBaseQueue<J> {
  /** Stores an item at a priority; false when the storage is full or closed. */
  enqueue(item: J, priority: number): boolean
  /** enqueueOnce with a priority. */
  enqueueOnce(item: J, priority: number, id: string): boolean
  /** Takes and returns the highest-priority item, or null when empty. */
  dequeue(): J | null
}

/** Optional capacity support, applied from QueueOptions.capacity. */
export interface CapacitySetter {
  setCapacity(capacity: number): void
}

/** One item handed out by a persistent dequeue, awaiting acknowledgement. */
export interface PendingItem<P = string> {
  payload: P
  ackId: string
}

/**
 * Optional for acknowledgeable storage: a worker whose only source implements it pops
 * one batch per dispatch (credit dispatch), one call for every free slot, capped at 64.
 */
export interface IBatchAcknowledgeable {
  /**
   * Atomically moves up to `max` items to pending and returns them, each with
   * its ack id. `remaining` is the length left (or a lower bound), above 0
   * while items remain. As a distributed queue the worker waits for
   * "enqueued" after a short or failed pop, so the storage must also announce
   * items no enqueue did (such as requeues).
   */
  dequeueBatchWithAckIds(max: number): Promise<{ items: PendingItem[]; remaining: number }>
}

/**
 * Persistent storage adapter. Payloads are the JSON strings the worker serializes jobs
 * into, so any storage that keeps strings works. All methods are async: adapters do I/O.
 */
export interface IPersistentQueue
  extends Partial<ResultAcknowledgeable>,
    Partial<CancelAcknowledgeable>,
    Partial<IBatchAcknowledgeable> {
  /**
   * Stores a payload; resolves false when the storage is closed, full, or already holds
   * the id. `id` is the dedup check id: empty unless the caller gave the job an id, so a
   * generated id is never offered for dedup. The payload's envelope carries the job's own id either way.
   */
  enqueue(payload: string, id: string): Promise<boolean>
  /** Moves the next item to pending and returns it with its ack id, or null when empty. */
  dequeue(): Promise<PendingItem | null>
  /**
   * Settles a pending item as completed. Resolves true when settled, and when
   * the ack id is unknown or already settled (a late ack after a requeue): no
   * effect then. false only when the storage refused or could not record it.
   */
  acknowledge(ackId: string): Promise<boolean>
  /**
   * Settles a pending item as failed for good, recording reason. Never
   * requeues the item. true/false as acknowledge: an unknown or settled ack id
   * is true, false only for a refusal.
   */
  reject(ackId: string, reason: string): Promise<boolean>
  /** Approximate number of stored items; used for hints and waits. */
  len(): Promise<number>
  /** Removes every stored item. */
  purge(): Promise<void>
  /** Closes the storage: later enqueues resolve false. */
  close(): Promise<void>
  /** Optional capacity for backpressure, applied from QueueOptions.capacity. */
  setCapacity?(capacity: number): void
}

/** Persistent priority adapter; the smallest priority number dequeues first. */
export interface IPersistentPriorityQueue extends IPersistentQueue {
  enqueueWithPriority(payload: string, priority: number, id: string): Promise<boolean>
}

/**
 * Distributed storage adapter: persistent plus wake-up notifications. The
 * adapter must call the listener with "enqueued" whenever items may have
 * arrived — its own enqueues, other processes' enqueues, and items a
 * visibility timeout requeued.
 */
export interface IDistributedQueue extends IPersistentQueue {
  subscribe(listener: (action: string) => void): void
}

export interface IDistributedPriorityQueue extends IPersistentPriorityQueue {
  subscribe(listener: (action: string) => void): void
}
