/** Options every wait accepts. Aborting `signal` rejects the wait with `signal.reason`. */
export interface WaitOptions {
  signal?: AbortSignal
}

/**
 * Recheck period in ms. A source shared with other workers or processes can
 * drain with nothing announcing it to this worker.
 */
export const waitRecheckMs = 10

/**
 * Resolves once condition() holds. `subscribe` registers the check to run on
 * every wake-up and returns its unregister.
 * The recheck timer is unref'd and cleared on settle or abort, so an
 * abandoned wait does not keep the process alive.
 */
export function waitForCondition(
  condition: () => boolean | Promise<boolean>,
  subscribe: (check: () => void) => () => void,
  options?: WaitOptions,
): Promise<void> {
  const signal = options?.signal
  if (signal?.aborted) return Promise.reject(signal.reason)

  return new Promise<void>((resolve, reject) => {
    let settled = false
    let checking = false
    let woken = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let unsubscribe: (() => void) | undefined

    const cleanup = (): boolean => {
      if (settled) return false
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      unsubscribe?.()
      unsubscribe = undefined
      signal?.removeEventListener("abort", onAbort)
      return true
    }

    const settle = (finish: () => void): void => {
      if (cleanup()) finish()
    }

    const schedule = (): void => {
      if (settled || timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        check()
      }, waitRecheckMs)
      ;(timer as { unref?: () => void }).unref?.()
    }

    const check = (): void => {
      if (settled) return
      if (checking) {
        // keep a wake-up during an async check: rerun on completion, not on the timer
        woken = true
        return
      }
      let outcome: boolean | Promise<boolean>
      try {
        outcome = condition()
      } catch (error) {
        settle(() => reject(error))
        return
      }
      if (typeof outcome === "boolean") {
        if (outcome) settle(resolve)
        else schedule()
        return
      }

      checking = true
      outcome.then(
        (ready) => {
          checking = false
          if (ready) {
            settle(resolve)
            return
          }
          if (woken) {
            woken = false
            check()
            return
          }
          schedule()
        },
        (error) => {
          checking = false
          settle(() => reject(error))
        },
      )
    }

    const onAbort = (): void => {
      settle(() => reject(signal!.reason))
    }

    unsubscribe = subscribe(check)
    signal?.addEventListener("abort", onAbort, { once: true })
    check()
  })
}

/** Races a promise against a wait signal; the abort listener is always removed. */
export function withSignal<T>(promise: Promise<T>, options?: WaitOptions): Promise<T> {
  const signal = options?.signal
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(signal.reason)

  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort)
    }
    const onAbort = (): void => {
      cleanup()
      reject(signal.reason)
    }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}
