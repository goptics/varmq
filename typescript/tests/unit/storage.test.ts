import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { Cursor, Log } from "../../src/storage/log.ts"
import { MemoryQueue } from "../../src/storage/memory-queue.ts"
import { MemoryPriorityQueue } from "../../src/storage/memory-priority-queue.ts"

describe("Log", () => {
  test("MemoryQueue keeps null and undefined items apart from empty", () => {
    const q = new MemoryQueue<number | null | undefined>()
    q.enqueue(null)
    q.enqueue(undefined)
    q.enqueue(0)
    assert.deepStrictEqual(q.values(), [null, undefined, 0])
    assert.strictEqual(q.len(), 3)
    assert.strictEqual(q.dequeue(), null)
    assert.strictEqual(q.len(), 2)
    assert.strictEqual(q.dequeue(), undefined)
    assert.strictEqual(q.dequeue(), 0)
    assert.strictEqual(q.dequeue(), null)
    assert.strictEqual(q.len(), 0)
  })

  test("the last cursor closing frees every stored payload", () => {
    const log = new Log<string>()
    const cursor = log.newCursor()
    for (let i = 0; i < 10; i++) log.append("x")
    cursor.close()
    assert.strictEqual(log.slotAt(0), undefined)
    assert.strictEqual(log.slotAt(9), undefined)
  })

  test("append reports how many cursors will read the item", () => {
    const log = new Log<string>()
    assert.strictEqual(log.append("x"), 0) // no cursor: nothing stored

    const cursor = log.newCursor()
    assert.strictEqual(log.append("a"), 1)
    const second = log.newCursor()
    assert.strictEqual(log.append("b"), 2)
    assert.strictEqual(cursor.len, 2)
    assert.strictEqual(second.len, 1)
  })

  test("a cursor reads only items appended after it", () => {
    const log = new Log<string>()
    log.newCursor() // discards: proves late cursors see nothing earlier
    log.append("early")
    const late = log.newCursor()
    assert.strictEqual(late.len, 0)

    log.append("late")
    assert.strictEqual(late.dequeue(), "late")
  })

  test("a consuming cursor clears slots as it reads and is the only cursor", () => {
    const log = new Log<number>()
    const consumer = log.newConsumer()
    log.append(1)
    log.append(2)

    assert.strictEqual(consumer.dequeue(), 1)
    assert.strictEqual(consumer.dequeue(), 2)
    assert.strictEqual(consumer.dequeue(), null)
    assert.strictEqual(consumer.len, 0)

    assert.throws(() => log.newCursor())
    assert.throws(() => log.newConsumer())
  })

  test("values returns unread items without consuming them", () => {
    const log = new Log<string>()
    const cursor = log.newCursor()
    log.append("a")
    log.append("b")

    assert.deepStrictEqual(cursor.values(), ["a", "b"])
    assert.strictEqual(cursor.len, 2)
    assert.strictEqual(cursor.dequeue(), "a")
  })

  test("a reading cursor's purge skips to the head, keeping payloads for other cursors", () => {
    const log = new Log<string>()
    const a = log.newCursor()
    const b = log.newCursor()
    log.append("x")
    log.append("y")

    a.purge()
    assert.strictEqual(a.len, 0)
    assert.strictEqual(b.len, 2)
    assert.strictEqual(b.dequeue(), "x")
  })

  test("a consuming cursor's purge clears the slots it skips", () => {
    const log = new Log<number>()
    const consumer = log.newConsumer()
    log.append(1)
    log.append(2)

    consumer.purge()
    assert.strictEqual(consumer.dequeue(), null)
  })

  test("close refuses appends but cursors keep reading what was stored", () => {
    const log = new Log<string>()
    const cursor = log.newCursor()
    log.append("kept")
    log.close()

    assert.strictEqual(log.append("dropped"), 0)
    assert.strictEqual(cursor.dequeue(), "kept")
  })

  test("a bounded log refuses appends once the slowest cursor holds the limit", () => {
    const log = new Log<string>(2)
    const fast = log.newCursor()
    const slow = log.newCursor()

    assert.strictEqual(log.append("a"), 2)
    assert.strictEqual(log.append("b"), 2)
    assert.strictEqual(log.isFull(), true)
    assert.strictEqual(log.append("c"), 0)

    fast.purge() // only the slowest cursor decides whether there is room
    assert.strictEqual(log.isFull(), true)
    slow.purge()
    assert.strictEqual(log.isFull(), false)
    assert.strictEqual(log.append("c"), 2)
  })

  test("isFull() is false with no open cursors", () => {
    const log = new Log<string>(1)
    assert.strictEqual(log.isFull(), false)
  })

  test("setLimit changes the bound", () => {
    const log = new Log<string>()
    log.newCursor()
    log.setLimit(1)
    log.append("a")
    assert.strictEqual(log.isFull(), true)

    log.setLimit(0) // unbounded
    assert.strictEqual(log.isFull(), false)
  })

  test("cursor close detaches it and frees its place", () => {
    const log = new Log<string>(1)
    const a = log.newCursor()
    const b = log.newCursor()

    a.close()
    assert.strictEqual(a.len, 0)
    assert.strictEqual(b.len, 0)
    assert.strictEqual(log.append("a"), 1)
    assert.strictEqual(b.dequeue(), "a")
  })

  test("compaction keeps the cursor reading across dropped leading slots", () => {
    const log = new Log<number>()
    // A consuming cursor is the log's only cursor, so this covers compaction alone.
    const consumer = log.newConsumer()

    for (let i = 0; i < 5000; i++) log.append(i)
    for (let i = 0; i < 4000; i++) assert.strictEqual(consumer.dequeue(), i)

    for (let i = 0; i < 1000; i++) log.append(5000 + i)
    assert.strictEqual(consumer.len, 2000)
    assert.strictEqual(consumer.dequeue(), 4000)
  })
})

describe("Cursor offset semantics", () => {
  test("a cursor created on an empty log advances with appends", () => {
    const log = new Log<string>()
    const cursor = log.newCursor()
    assert.strictEqual(cursor.dequeue(), null)

    log.append("a")
    assert.strictEqual(cursor.dequeue(), "a")
    assert.strictEqual(cursor.dequeue(), null)
  })
})

describe("MemoryQueue", () => {
  test("dequeues in FIFO order", () => {
    const queue = new MemoryQueue<string>()
    queue.enqueue("a")
    queue.enqueue("b")

    assert.strictEqual(queue.len(), 2)
    assert.strictEqual(queue.dequeue(), "a")
    assert.strictEqual(queue.dequeue(), "b")
    assert.strictEqual(queue.dequeue(), null)
  })

  test("enqueueOnce deduplicates by id while the item waits", () => {
    const queue = new MemoryQueue<{ id: string }>()
    assert.strictEqual(queue.enqueueOnce({ id: "x" }, "x"), true)
    assert.strictEqual(queue.enqueueOnce({ id: "x" }, "x"), false)
    assert.strictEqual(queue.enqueueOnce({ id: "y" }, "y"), true)

    queue.dequeue() // "x" leaves: its id is free again
    assert.strictEqual(queue.enqueueOnce({ id: "x" }, "x"), true)
  })

  test("enqueueOnce releases exactly the supplied id, whatever the item's shape", () => {
    const primitives = new MemoryQueue<number>()
    assert.strictEqual(primitives.enqueueOnce(41, "id-a"), true)
    assert.strictEqual(primitives.enqueueOnce(42, "id-a"), false)
    assert.strictEqual(primitives.dequeue(), 41)
    assert.strictEqual(primitives.enqueueOnce(43, "id-a"), true) // a primitive has no id field

    const custom = new MemoryQueue<{ id: string }>()
    assert.strictEqual(custom.enqueueOnce({ id: "other" }, "real"), true)
    assert.deepStrictEqual(custom.dequeue(), { id: "other" })
    assert.strictEqual(custom.enqueueOnce({ id: "other" }, "real"), true) // released "real", not "other"
  })

  test("purge drops everything and frees ids", () => {
    const queue = new MemoryQueue<{ id: string }>()
    queue.enqueueOnce({ id: "a" }, "a")
    queue.enqueue({ id: "b" })

    queue.purge()
    assert.strictEqual(queue.len(), 0)
    assert.deepStrictEqual(queue.values(), [])
    assert.strictEqual(queue.enqueueOnce({ id: "a" }, "a"), true)
  })

  test("capacity refuses enqueues while full and frees room on dequeue", () => {
    const queue = new MemoryQueue<number>()
    queue.setCapacity(2)

    assert.strictEqual(queue.enqueue(1), true)
    assert.strictEqual(queue.enqueue(2), true)
    assert.strictEqual(queue.enqueue(3), false)
    assert.strictEqual(queue.len(), 2)

    queue.dequeue()
    assert.strictEqual(queue.enqueue(3), true)

    queue.setCapacity(0) // unlimited
    assert.strictEqual(queue.enqueue(4), true)
  })

  test("close refuses enqueues but stored items stay readable", () => {
    const queue = new MemoryQueue<string>()
    queue.enqueue("kept")
    queue.close()

    assert.strictEqual(queue.enqueue("new"), false)
    assert.strictEqual(queue.dequeue(), "kept")
  })
})

describe("MemoryPriorityQueue", () => {
  test("dequeues by priority, then by insertion order", () => {
    const queue = new MemoryPriorityQueue<string>()
    queue.enqueue("late-high", 1)
    queue.enqueue("early-low", 5)
    queue.enqueue("first-high", 1)
    queue.enqueue("mid", 3)

    assert.strictEqual(queue.dequeue(), "late-high")
    assert.strictEqual(queue.dequeue(), "first-high")
    assert.strictEqual(queue.dequeue(), "mid")
    assert.strictEqual(queue.dequeue(), "early-low")
  })

  test("enqueueOnce deduplicates by id while the item waits", () => {
    const queue = new MemoryPriorityQueue<string>()
    assert.strictEqual(queue.enqueueOnce("a", 1, "id-a"), true)
    assert.strictEqual(queue.enqueueOnce("b", 2, "id-a"), false)

    queue.dequeue()
    assert.strictEqual(queue.enqueueOnce("c", 2, "id-a"), true)
  })

  test("enqueueOnce releases exactly the supplied id, whatever the item's shape", () => {
    const primitives = new MemoryPriorityQueue<number>()
    assert.strictEqual(primitives.enqueueOnce(41, 1, "id-a"), true)
    assert.strictEqual(primitives.enqueueOnce(42, 0, "id-a"), false)
    assert.strictEqual(primitives.dequeue(), 41)
    assert.strictEqual(primitives.enqueueOnce(43, 2, "id-a"), true) // a primitive has no id field

    const custom = new MemoryPriorityQueue<{ id: string }>()
    assert.strictEqual(custom.enqueueOnce({ id: "other" }, 1, "real"), true)
    custom.dequeue()
    assert.strictEqual(custom.enqueueOnce({ id: "other" }, 1, "real"), true)
  })

  test("capacity, closed and purge behave like Go's", () => {
    const queue = new MemoryPriorityQueue<string>()
    queue.setCapacity(1)

    assert.strictEqual(queue.enqueue("a", 1), true)
    assert.strictEqual(queue.enqueue("b", 0), false)
    queue.purge()
    assert.strictEqual(queue.enqueue("b", 0), true)
    queue.setCapacity(0) // unlimited
    assert.strictEqual(queue.enqueueOnce("c", 9, "dup"), true)

    queue.close()
    assert.strictEqual(queue.enqueue("d", 0), false)
    assert.strictEqual(queue.enqueueOnce("e", 0, "dup2"), false)
    assert.strictEqual(queue.dequeue(), "b")
  })

  test("values lists waiting items in hand-out order without consuming", () => {
    const queue = new MemoryPriorityQueue<string>()
    // Insertion order differs from hand-out order: the heap's raw array is not sorted.
    queue.enqueue("c", 3)
    queue.enqueue("a", 1)
    queue.enqueue("d", 4)
    queue.enqueue("b", 2)

    assert.deepStrictEqual(queue.values(), ["a", "b", "c", "d"])
    assert.strictEqual(queue.len(), 4)
    assert.strictEqual(queue.dequeue(), "a")
  })
})
