/** Binary min-heap; `compare(a, b) < 0` means a comes out first. */
export class Heap<T> {
  private items: T[] = []
  private compare: (a: T, b: T) => number

  constructor(compare: (a: T, b: T) => number) {
    this.compare = compare
  }

  get size(): number {
    return this.items.length
  }

  /** Backing array in heap order, not sorted. */
  get raw(): readonly T[] {
    return this.items
  }

  push(item: T): void {
    const items = this.items
    items.push(item)
    let i = items.length - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (this.compare(items[i]!, items[parent]!) >= 0) break
      const t = items[i]!
      items[i] = items[parent]!
      items[parent] = t
      i = parent
    }
  }

  pop(): T | undefined {
    const items = this.items
    const top = items[0]
    const last = items.pop()
    if (items.length > 0 && last !== undefined) {
      items[0] = last
      let i = 0
      for (;;) {
        const left = 2 * i + 1
        const right = left + 1
        let smallest = i
        if (left < items.length && this.compare(items[left]!, items[smallest]!) < 0) smallest = left
        if (right < items.length && this.compare(items[right]!, items[smallest]!) < 0) smallest = right
        if (smallest === i) break
        const t = items[i]!
        items[i] = items[smallest]!
        items[smallest] = t
        i = smallest
      }
    }
    return top
  }

  clear(): void {
    this.items = []
  }
}
