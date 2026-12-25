export interface QueuePoker {
  readonly id: string
  poke(): void
}

// Local pokers per queue id. Only subscribable storage wakes its consumers itself, so a finish,
// submit or cancel pokes the local ones. Held weakly: the worker owns its pokers
// (`WorkerCore.holdPoker`), so registering never keeps a worker alive.
const pokers = new Map<string, Set<WeakRef<QueuePoker>>>()
const refs = new WeakMap<QueuePoker, WeakRef<QueuePoker>>()

// The caller must hold the result as long as the poker should live (the worker does, via holdPoker).
export function registerPoker(id: string, poke: () => void): QueuePoker {
  const p: QueuePoker = { id, poke }
  const ref = new WeakRef(p)
  refs.set(p, ref)
  let set = pokers.get(id)
  if (!set) pokers.set(id, (set = new Set()))
  set.add(ref)
  return p
}

export function unregisterPoker(p: QueuePoker): void {
  const ref = refs.get(p)
  if (ref) pokers.get(p.id)?.delete(ref)
}

export function pokeLocal(ids: string[]): void {
  for (const id of ids) {
    const set = pokers.get(id)
    if (!set) continue
    for (const ref of [...set]) {
      const p = ref.deref()
      if (!p) {
        set.delete(ref)
        continue
      }
      try {
        p.poke()
      } catch {
        // a poke is a hint; the owner's resync finds the work
      }
    }
  }
}

export const noStoreEveryMs = 60_000

const noStoreSeen = new Map<string, number>()

// Once per scope per noStoreEveryMs, so a misconfigured worker does not flood errs() and the handler.
export function noStoreDue(scope: string, now = Date.now()): boolean {
  const prev = noStoreSeen.get(scope)
  if (prev !== undefined && now - prev < noStoreEveryMs) return false
  noStoreSeen.set(scope, now)
  return true
}

export function forgetNoStore(scope: string): void {
  noStoreSeen.delete(scope)
}
