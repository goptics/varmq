import { Cursor, Log } from "./storage/log.ts"
import { JobCell } from "./job/job.ts"
import { TopicSource } from "./source.ts"
import { DuplicateSubscriptionError } from "./errors.ts"
import type { WorkerCore } from "./worker.ts"
import type { TopicOptions } from "./config.ts"

/**
 * Fans out every published payload to all current subscriptions, like a fanout exchange,
 * not a replayable log: a subscriber only receives payloads published after it subscribed.
 * Payloads are stored once in a shared in-memory log and each subscription reads at its
 * own position, so a slow subscriber never blocks the publisher or other subscribers. A
 * payload is freed once the slowest subscription has read it. Each subscriber's worker
 * gets its own job; ids come from that worker's generator.
 */
export class Topic<T> {
  private log: Log<T>
  private capacity: number
  private subs: Subscription<T>[] = []
  private closed = false

  constructor(options?: TopicOptions) {
    this.capacity = Math.max(0, options?.capacity ?? 0)
    this.log = new Log<T>(this.capacity)
  }

  /** True when the slowest subscription already holds the capacity in unread payloads. */
  get isFull(): boolean {
    return this.log.isFull()
  }

  /** Subscriptions attached in this process. */
  get numSubscribers(): number {
    return this.subs.length
  }

  /**
   * Appends a payload and wakes every subscriber's worker. Returns false, and no
   * subscriber gets it, when there are no subscriptions, the topic is closed, or it is full.
   */
  publish(data: T): boolean {
    if (this.closed) return false

    const readers = this.log.append(data)
    if (readers === 0) return false

    for (const sub of this.subs) {
      sub.forWorker.notify()
    }
    return true
  }

  /** Unsubscribes every subscription; later publishes return false. Idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const sub of [...this.subs]) sub.unsubscribe()
  }

  /** @internal Attaches a subscription for a worker. Called by worker.withTopic. */
  subscribe(worker: WorkerCore, priority: number): Subscription<T> {
    for (const sub of this.subs) {
      if (sub.forWorker === worker) throw new DuplicateSubscriptionError()
    }

    const cursor = this.log.newCursor()
    const sub = new Subscription(this, cursor, worker, priority, this.capacity)

    if (this.closed) {
      cursor.close()
      return sub // inert handle: reads nothing, not registered, not listed
    }

    sub.attach()
    this.subs.push(sub)
    return sub
  }

  /** @internal Detaches a subscription: drops its cursor and its unread payloads. */
  unsubscribeInternal(sub: Subscription<T>): void {
    sub.cursor.close()
    const index = this.subs.indexOf(sub)
    if (index >= 0) this.subs.splice(index, 1)
  }
}

/**
 * A worker's handle on a topic, returned by worker.withTopic. It has no add: the topic is
 * the only producer. len and purge act on what this subscription has not read; purge
 * never touches payloads other subscribers still need.
 */
export class Subscription<T> {
  /** @internal The subscription's cursor on the topic log. */
  readonly cursor: Cursor<T>
  /** @internal The subscribed worker. */
  readonly forWorker: WorkerCore

  private topic: Topic<T>
  private priority: number
  private capacity: number
  private source: TopicSource<T> | null = null
  private unsubscribed = false

  constructor(topic: Topic<T>, cursor: Cursor<T>, worker: WorkerCore, priority: number, capacity: number) {
    this.topic = topic
    this.cursor = cursor
    this.forWorker = worker
    this.priority = priority
    this.capacity = capacity
  }

  /** @internal Registers the source with the worker; skipped for an inert subscription. */
  attach(): void {
    this.source = new TopicSource(this.cursor, (data) => new JobCell(data, this.forWorker.jobIdGenerator()))
    this.forWorker.bindSource(this.source, this.priority)
  }

  get worker(): WorkerCore {
    return this.forWorker
  }

  /** Payloads published to the topic that this subscription has not read. */
  get len(): number {
    return this.cursor.len
  }

  /** True when this subscription is the one making publish() return false. */
  get isFull(): boolean {
    return this.capacity > 0 && this.cursor.len >= this.capacity
  }

  /** Skips everything this subscription has not read. */
  purge(): void {
    this.source?.purgeState.purge() // first, so the worker also drops what it already took
    this.cursor.purge()
  }

  /** Ends the subscription and drops what it has not read. Idempotent. */
  unsubscribe(): void {
    if (this.unsubscribed) return
    this.unsubscribed = true

    this.topic.unsubscribeInternal(this)
    if (this.source) this.forWorker.unbindSource(this.source)
  }

  /** Same as unsubscribe. */
  close(): void {
    this.unsubscribe()
  }
}
