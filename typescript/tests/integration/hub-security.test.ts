import { afterEach, beforeEach, describe, test } from "node:test"
import { strict as assert } from "node:assert"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { Worker } from "../../src/main.ts"
import { HubClient, HubError } from "../../src/hub/index.ts"
import { hubMaxLine } from "../../src/hub/protocol.ts"
import { sleep } from "../helpers.ts"
import { FakeClock, errIs, hubEnv, regQueue, statusIs, until } from "../hub-fixtures.ts"
import type { FakeHub } from "../hub-fixtures.ts"

const env = hubEnv()
const rig = () => env.rig()

/** Fails the test that leaves a rejection nobody handled. */
const unhandled: unknown[] = []
const onUnhandled = (e: unknown): void => void unhandled.push(e)
beforeEach(() => {
  unhandled.length = 0
  process.on("unhandledRejection", onUnhandled)
})
afterEach(async () => {
  await sleep(5)
  process.off("unhandledRejection", onUnhandled)
  assert.deepEqual(unhandled, [], "unhandled rejection")
})

async function up(opts: Parameters<ReturnType<typeof rig>["connect"]>[1] = {}, setup?: (h: FakeHub) => void) {
  const hub = await rig().hub(setup)
  const c = rig().connect(hub, opts)
  const s = await hub.streams.next()
  return { hub, c, s, errs: c.errs }
}

const never = (): Promise<Response> => new Promise(() => {})
const aborted = AbortSignal.abort()

describe("hub security: TLS and URL rules (spec/hub.md 4.2)", () => {
  const reject = (url: string, extra: Record<string, unknown> = {}) =>
    new HubClient({ url, token: "tok-secret", fetch: never as typeof fetch, ...extra }).connect({ signal: AbortSignal.timeout(300) })

  test("plain http to a host that is not loopback is refused without the insecure option, and the token is not echoed", async () => {
    for (const u of ["http://example.com", "http://10.0.0.1:8080", "http://[::2]:80", "http://localhost.evil.com", "http://128.0.0.1"]) {
      await assert.rejects(reject(u), (e: Error) => /insecure/.test(e.message) && !e.message.includes("tok-secret"), u)
    }
  })

  test("https needs no option; loopback http needs none; insecure allows plain http anywhere", async () => {
    for (const u of ["https://example.com", "http://localhost:1", "http://127.0.0.1:1", "http://[::1]:1", "http://127.9.9.9"]) {
      await new HubClient({ url: u, token: "t", fetch: never as typeof fetch }).connect({ signal: aborted })
    }
    await new HubClient({ url: "http://example.com", token: "t", insecure: true, fetch: never as typeof fetch }).connect({ signal: aborted })
  })

  test("the dialed URL is https for an https hub URL, and carries no credential", async () => {
    const seen: string[] = []
    const clock = new FakeClock()
    const ac = new AbortController()
    const done = new HubClient({
      url: "https://hub.example/base",
      token: "tok-secret",
      clock,
      fetch: ((input: string | URL | Request) => {
        seen.push(String(input))
        return never()
      }) as typeof fetch,
    }).connect({ signal: ac.signal })
    await until(() => seen.length > 0)
    ac.abort()
    await done
    assert.ok(seen[0]!.startsWith("https://hub.example/base/hub/stream?instance=hub-test&protocol=1"), seen[0])
    assert.ok(!seen[0]!.includes("tok-secret"))
  })

  test("userinfo, query and fragment in the hub URL are refused and never echoed", async () => {
    for (const u of ["https://user:pw123@hub.example", "https://:pw123@hub.example/x", "https://hub.example/?token=pw123", "https://hub.example/#pw123"]) {
      await assert.rejects(reject(u), (e: Error) => e.message.includes("varmq: hub url") && !e.message.includes("pw123"), u)
    }
  })

  test("a token that is not a header value is refused", async () => {
    for (const t of ["", "a\nb", "a\rb", "a\x00b", "a\x7fb"]) {
      await assert.rejects(new HubClient({ url: "https://h", token: t }).connect({ signal: aborted }), /token/)
    }
  })

  test("a token with code points above 0xFF is a config error, not a dial failure (FNC 5)", async () => {
    for (const t of ["a\u0100b", "tok\u20ac", "\u{1f511}"]) {
      await assert.rejects(new HubClient({ url: "https://h", token: t }).connect({ signal: aborted }), /token/)
    }
  })

  test("HubTiming values must be positive and finite (FNC 5)", async () => {
    for (const field of ["minBeatMs", "firstRetryMs", "maxRetryMs", "replyTimeoutMs", "byeTimeoutMs"] as const) {
      for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        await assert.rejects(
          new HubClient({ url: "https://h", token: "t", timing: { [field]: bad } }).connect({ signal: aborted }),
          (e: Error) => /timing/.test(e.message) && e.message.includes(field),
          `${field}=${bad}`,
        )
      }
    }
  })
})

describe("hub security: secrets never leak", () => {
  test("the token goes only in Authorization and the session only in X-Hub-Session; never in a URL or an error", async () => {
    const { hub, c, s, errs } = await up({}, (h) => {
      h.replyStatus = 500
      h.beatStatus = 500
    })
    s.request("r", "GET", "/health")
    await hub.reply("r")
    s.send("garbage")
    s.request("bad id!", "GET", "/health")
    await errIs(errs, (e) => e.message.includes("bad request id"))
    await c.stop()
    assert.ok(hub.log.length >= 4)
    for (const r of hub.log) {
      assert.ok(!r.url.includes(hub.token), r.url)
      assert.ok(!r.url.includes(s.session), r.url)
      assert.equal(r.headers.authorization, "Bearer " + hub.token, `${r.method} ${r.url} carries the token`)
      for (const [k, v] of Object.entries(r.headers)) {
        if (k !== "authorization") assert.ok(!String(v).includes(hub.token), `${k} leaks the token`)
        if (k !== "x-hub-session") assert.ok(!String(v).includes(s.session), `${k} leaks the session`)
      }
    }
    for (const e of errs.drain()) {
      for (const text of [e.message, String((e as Error & { cause?: unknown }).cause ?? "")]) {
        assert.ok(!text.includes(hub.token), text)
        assert.ok(!text.includes(s.session), text)
      }
    }
  })

  test("a rejected token (401) is reported without the token", async () => {
    const hub = await rig().hub()
    const c = rig().connect(hub, { token: "wrong-token-123" })
    const err = await errIs(c.errs, statusIs("stream", 401))
    assert.ok(!err.message.includes("wrong-token-123"))
    assert.ok(!JSON.stringify(err, Object.getOwnPropertyNames(err)).includes("wrong-token-123"))
  })

  test("the session a hub sends in a bad hello is never echoed (fixed error text)", async () => {
    const hub = await rig().hub((h) => (h.hello = '{"type":"hello","protocol":1,"session":"SECRET.not-valid-chars-here"}'))
    const c = rig().connect(hub)
    const err = await errIs(c.errs, (e) => e instanceof HubError && e.kind === "bad-hello")
    assert.ok(!err.message.includes("SECRET"))
  })
})

describe("hub security: no redirect is followed, no retry storm on 401/400", () => {
  test("a 307 from the hub is an unexpected status; the token goes to the hub URL only", async () => {
    let hits = 0
    const target = http.createServer((_q, r) => {
      hits++
      r.statusCode = 204
      r.end()
    })
    await new Promise<void>((r) => target.listen(0, "127.0.0.1", r))
    const tport = (target.address() as AddressInfo).port
    const redirector = http.createServer((q, r) => {
      r.statusCode = 307
      r.setHeader("Location", `http://127.0.0.1:${tport}${q.url}`)
      r.end()
    })
    await new Promise<void>((r) => redirector.listen(0, "127.0.0.1", r))
    try {
      const url = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`
      const hub = await rig().hub()
      for (const f of [undefined, (i: string | URL | Request, init?: RequestInit) => fetch(i, init)]) {
        const c = rig().connect(hub, { url, ...(f ? { fetch: f as typeof fetch } : {}) })
        await errIs(c.errs, statusIs("stream", 307))
        await c.stop()
      }
      assert.equal(hits, 0, "the redirect target was never contacted")
    } finally {
      redirector.closeAllConnections()
      target.closeAllConnections()
      redirector.close()
      target.close()
    }
  })

  test("a stream 401 and 400 dial once, then wait the cap delay (real hub, cap 1 h)", async () => {
    for (const code of [401, 400]) {
      const hub = await rig().hub((h) => (h.streamStatus = code))
      const c = rig().connect(hub, { timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 3_600_000 } })
      await errIs(c.errs, statusIs("stream", code))
      await sleep(80)
      assert.equal(hub.log.filter((r) => r.url.startsWith("/hub/stream")).length, 1, `${code}: no retry storm`)
      await c.stop()
    }
  })

  test("a beat 401 ends the stream and retries at the cap, not at the normal backoff", async () => {
    const hub = await rig().hub((h) => {
      h.beatStatus = 401
    })
    const c = rig().connect(hub, { timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 3_600_000 } })
    await hub.streams.next()
    await errIs(c.errs, statusIs("beat", 401))
    await sleep(80)
    assert.equal(hub.log.filter((r) => r.url.startsWith("/hub/stream")).length, 1)
    await c.stop()
  })
})

describe("hub security: hostile frames and paths never throw outside the protocol", () => {
  test("hostile request targets get protocol answers; none reaches a route it must not", async () => {
    const w = new Worker<number>(() => {}, { name: "victim" })
    try {
      const { hub, s, errs } = await up()
      const cases: Array<[string, string, string]> = [
        ["a", "GET", "//evil.com/x"],
        ["b", "GET", "/a\x00b"],
        ["c", "GET", "/a\nb"],
        ["d", "GET", "/a#frag"],
        ["e", "GET", "/%zz"],
        ["f", "GET", "/" + "a".repeat(9000)],
        ["g", "PATCH", "/public/..\\workers/victim/actions/stop"],
        ["h", "PATCH", "/%2e%2e/workers/victim/actions/stop"],
        ["i", "PATCH", "/./workers/victim/actions/stop"],
        ["j", "PATCH", "/workers/victim/../victim/actions/stop"],
        ["k", "GET", "http://evil.com/health"],
        ["l", "GET", "*"],
        ["m", "get", "/health"],
        ["n", "GET ", "/health"],
        ["o", "PATCH ", "/health"],
        ["p", "DELETE", "/workers/victim"],
        ["q", "CONNECT", "/health"],
        ["r", "GET", ""],
        ["s", "GET", "/health\\..\\..\\x"],
      ]
      for (const [id, m, p] of cases) s.request(id, m, p)
      const got = new Map<string, number>()
      for (let i = 0; i < cases.length; i++) {
        const r = await hub.replies.next()
        got.set(r.id, Number(r.status))
      }
      for (const [id, m, p] of cases) {
        const st = got.get(id)
        assert.ok(st !== undefined && st >= 200 && st <= 599, `${m} ${JSON.stringify(p).slice(0, 40)} -> ${st}`)
        assert.ok(st === 307 || st >= 400, `${m} ${JSON.stringify(p).slice(0, 40)} must not succeed: ${st}`)
      }
      assert.equal(got.get("f"), 414)
      assert.equal(got.get("e"), 400)
      for (const id of ["m", "n", "o", "p", "q", "r", "b", "c", "d", "k", "l"]) assert.equal(got.get(id), 400, id)
      assert.ok(w.isActive, "no hostile path stopped the worker")
      s.request("ok", "PATCH", "/workers/victim/actions/pause")
      assert.equal((await hub.reply("ok")).status, "200", "the clean path still works")
    } finally {
      w.stop()
      await w.waitUntilStopped()
    }
  })

  test("frame fields of the wrong JSON type are bad frames, never throws", async () => {
    const { hub, s, errs } = await up()
    const lines = [
      '{"type":"request","id":"x1","method":5,"path":"/health"}',
      '{"type":"request","id":"x2","method":"GET","path":["/health"]}',
      '{"type":"request","id":["x3"],"method":"GET","path":"/health"}',
      '{"type":"request","id":"x4","method":"GET","path":"/health","protocol":"one"}',
      '{"type":["request"],"id":"x5"}',
      "[1,2,3]",
      "42",
      '"request"',
      "",
      "{",
      "null",
    ]
    s.send(...lines)
    s.request("ok", "GET", "/health")
    assert.equal((await hub.reply("ok")).status, "200")
    assert.equal(hub.replies.length, 0, "no reply for a bad frame")
    assert.ok(errs.length >= 5)
    for (const e of errs.drain()) assert.ok(e.message.length < 300)
  })

  test("request ids: 64 bytes of [A-Za-z0-9_-] are valid; 65, empty, slash and unicode are dropped", async () => {
    const { hub, s } = await up()
    for (const id of ["a".repeat(64), "A_-9"]) {
      s.request(id, "GET", "/health")
      assert.equal((await hub.reply(id)).status, "200")
    }
    for (const id of ["a".repeat(65), "", "a/b", "a?b", "é", "a b", "a\u0000b"]) s.request(id, "GET", "/health")
    s.request("end", "GET", "/health")
    assert.equal((await hub.reply("end")).id, "end", "invalid ids were dropped, no reply posted for them")
  })

  test("a line over 64 KiB with no newline ends the stream at once; the instance redials", async () => {
    const { hub, s, errs } = await up()
    s.raw("x".repeat(hubMaxLine + 5000))
    await errIs(errs, (e) => e instanceof HubError && e.kind === "line-too-long")
    const s2 = await hub.streams.next()
    s2.request("after", "GET", "/health")
    assert.equal((await hub.reply("after")).status, "200")
  })

  test("a flood of small bad lines ends the stream after 16", async () => {
    const { hub, s, errs } = await up()
    for (let i = 0; i < 2000; i++) s.send("junk")
    await errIs(errs, (e) => e instanceof HubError && e.kind === "bad-frames")
    assert.ok(errs.length < 20, "reports are bounded by the 16-frame cap")
    await hub.streams.next()
  })

  test("a handler's request signal aborts when the stream drops (cancellation)", async () => {
    let seen: AbortSignal | undefined
    const handler = {
      handle: async (req: Request): Promise<Response> => {
        seen = req.signal
        await new Promise<void>((r) => req.signal.addEventListener("abort", () => r(), { once: true }))
        return new Response("late", { status: 200 })
      },
    }
    const { hub, s } = await up({ handler: handler as never })
    s.request("x", "GET", "/health")
    await until(() => seen !== undefined)
    assert.equal(seen!.aborted, false)
    s.end()
    await until(() => seen!.aborted)
    await hub.streams.next()
    await sleep(20)
    assert.equal(hub.replies.length, 0, "a reply of a dead stream is dropped")
  })

  test("a handler that returns a non-Response or rejects is answered 500, not thrown", async () => {
    const handler = {
      handle: async (req: Request): Promise<unknown> => {
        const p = new URL(req.url).pathname
        if (p === "/nr") return undefined
        if (p === "/rej") return Promise.reject("string reason")
        return new Response("ok")
      },
    }
    const { hub, s, errs } = await up({ handler: handler as never })
    for (const id of ["nr", "rej"]) {
      s.request(id, "GET", "/" + id)
      const r = await hub.reply(id)
      assert.equal(r.status, "500", id)
    }
    s.request("fine", "GET", "/fine")
    assert.equal((await hub.reply("fine")).status, "200")
    assert.ok(errs.length >= 1)
  })
})

describe("hub security: failures stay inside the contract", () => {
  test("a throwing or rejecting onError changes nothing", async () => {
    let calls = 0
    const { hub, s } = await up({
      onError: () => {
        calls++
        if (calls % 2) throw new Error("sync boom")
        return Promise.reject(new Error("async boom")) as never
      },
    })
    for (let i = 0; i < 4; i++) s.send("junk")
    s.request("ok", "GET", "/health")
    assert.equal((await hub.reply("ok")).status, "200")
    assert.ok(calls >= 4)
  })

  test("a fetch that throws or rejects is reported and retried; no unhandled rejection", async () => {
    const clock = new FakeClock()
    const errs: Error[] = []
    let n = 0
    const ac = new AbortController()
    const done = new HubClient({
      url: "https://hub.example",
      token: "t",
      clock,
      random: () => 0,
      timing: { minBeatMs: 10, firstRetryMs: 1000, maxRetryMs: 3000 },
      fetch: ((): Promise<Response> => {
        n++
        if (n % 2) throw new TypeError("sync throw")
        return Promise.reject(new Error("async reject"))
      }) as typeof fetch,
      onError: (e) => errs.push(e),
    }).connect({ signal: ac.signal })
    for (let i = 0; i < 4; i++) {
      await until(() => errs.length === i + 1 && [...clock.timers.values()].some((t) => t.ms <= 3000))
      clock.fireWhere((ms) => ms <= 3000)
    }
    ac.abort()
    await done
    assert.ok(errs.every((e) => e instanceof HubError))
    assert.equal(clock.timers.size, 0, "no timer outlives connect")
  })

  test("abort wins over a fetch that ignores its signal: connect resolves and no timer is left", async () => {
    const clock = new FakeClock()
    const ac = new AbortController()
    let dialed = false
    const done = new HubClient({
      url: "https://hub.example",
      token: "t",
      clock,
      fetch: (() => {
        dialed = true
        return never()
      }) as typeof fetch,
    }).connect({ signal: ac.signal })
    await until(() => dialed)
    ac.abort()
    await done
    assert.equal(clock.timers.size, 0)
  })

  test("the bye after a clean stop is bounded by its own timeout even when the hub never answers", async () => {
    const hub = await rig().hub()
    const real = globalThis.fetch
    const c = rig().connect(hub, {
      timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 40, byeTimeoutMs: 40 },
      fetch: ((input: string | URL | Request, init?: RequestInit) =>
        String(input).includes("bye=1") ? never() : real(input, init)) as typeof fetch,
    })
    await hub.streams.next()
    const t0 = Date.now()
    await c.stop()
    assert.ok(Date.now() - t0 < 2000, "stop returned after the bye timeout")
  })

  test("a hub that sends nothing at all is dropped as stale and redialed", async () => {
    const hub = await rig().hub((h) => (h.hello = ""))
    const c = rig().connect(hub, { heartbeatMs: 20, timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 40 } })
    await hub.streams.next()
    await errIs(c.errs, (e) => e instanceof HubError && e.kind === "stale")
    await hub.streams.next()
  })

  test("a reply just under the 16 MiB limit is sent whole (the 502 over the limit is in hub.test)", async () => {
    // JSON of a one-job page: overhead + payload; size the payload so the body is exactly the limit
    const over = 16 * 1024 * 1024
    regQueue("custom:exact", {
      jobs: async () => [{ id: "e", state: "pending", payload: "a".repeat(over - 200), attempts: 0 }] as never,
    })
    const { hub, s } = await up()
    s.request("fit", "GET", "/queues/custom:exact/jobs?state=pending")
    const r = await hub.reply("fit")
    assert.equal(r.status, "200")
    assert.ok(r.bytes <= over && r.bytes > over - 400, `body ${r.bytes}`)
  })

  test("no timer or stream is left after connect resolves (fake clock)", async () => {
    const hub = await rig().hub()
    const clock = new FakeClock()
    const c = rig().connect(hub, { clock })
    const s = await hub.streams.next()
    s.request("h", "GET", "/health")
    await hub.reply("h")
    await c.stop()
    assert.equal(clock.timers.size, 0)
  })
})
