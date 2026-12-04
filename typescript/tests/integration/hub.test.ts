import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { Worker } from "../../src/main.ts"
import { setInstanceId as setInstanceIdFor } from "../../src/inspection/index.ts"
import { HubClient, HubError, HubStatusError } from "../../src/hub/index.ts"
import { clampBeat, hubMaxBadFrames, hubMaxInFlight, hubMaxLine, hubMaxReply, hubQueued, loopback, nextBackoff } from "../../src/hub/protocol.ts"
import type { RestHandler } from "../../src/http/index.ts"
import { sleep } from "../helpers.ts"
import { FakeClock, blockingQueue, errIs, hubEnv, hubHello, newSession, regQueue, statusIs, until } from "../hub-fixtures.ts"
import type { Chan, FakeHub, HubStream } from "../hub-fixtures.ts"

const env = hubEnv()
const rig = () => env.rig()

/** A hub with a client connected and its first stream open. */
async function up(opts: Parameters<ReturnType<typeof rig>["connect"]>[1] = {}, setup?: (h: FakeHub) => void) {
  const hub = await rig().hub(setup)
  const c = rig().connect(hub, opts)
  const s = await hub.streams.next()
  return { hub, c, s, errs: c.errs }
}

const noErr = (errs: Chan<Error>, msg = "no error reported"): void => assert.equal(errs.length, 0, msg)

describe("hub client: requests through RestHandler (Go TestHubConnectGetAndPatch, ReadOnly, NoPayloads)", () => {
  test("GET and PATCH reach the REST handler; replies carry status, type, instance and session", async () => {
    const w = new Worker<number>(() => {}, { name: "hub-worker" })
    try {
      const { hub, s } = await up()
      assert.equal(s.query.get("instance"), "hub-test")
      assert.equal(s.query.get("protocol"), "1")

      s.request("g1", "GET", "/workers/hub-worker")
      let r = await hub.reply("g1")
      assert.equal(r.status, "200")
      assert.equal(r.session, s.session)
      assert.equal(r.ctype, "application/json")
      assert.equal(r.varmqId, "hub-test")
      assert.equal(r.instance, "hub-test")
      assert.equal(JSON.parse(r.body).name, "hub-worker")

      s.request("p1", "PATCH", "/workers/hub-worker/actions/pause")
      r = await hub.reply("p1")
      assert.equal(r.status, "200")
      assert.equal(r.body, "")
      assert.equal(r.ctype, undefined, "no body, no type")
      assert.equal(r.varmqId, "hub-test")
      assert.ok(w.isPaused)

      s.request("n1", "GET", "/nope?x=1")
      r = await hub.reply("n1")
      assert.equal(r.status, "404")
      assert.equal(r.varmqId, "hub-test")
    } finally {
      w.stop()
      await w.waitUntilStopped()
    }
  })

  test("read-only answers every PATCH 403 without running the handler", async () => {
    const w = new Worker<number>(() => {}, { name: "hub-ro" })
    try {
      const { hub, s } = await up({ readOnly: true })
      s.request("p", "PATCH", "/workers/hub-ro/actions/pause")
      const r = await hub.reply("p")
      assert.equal(r.status, "403")
      assert.equal(r.ctype, "application/json")
      assert.deepEqual(JSON.parse(r.body), { error: "read-only hub connection" })
      assert.ok(!w.isPaused, "the handler never ran")
      s.request("g", "GET", "/health")
      assert.equal((await hub.reply("g")).status, "200")
    } finally {
      w.stop()
      await w.waitUntilStopped()
    }
  })

  test("no-payload mode: payload null, no result, result_size stays, other routes untouched", async () => {
    const id = "custom:hub/jobs"
    regQueue(id, { jobs: async () => [{ id: "j", state: "completed", payload: { secret: 1 }, result: { secret: 2 }, resultSize: 12, attempts: 0 } as never] })
    const { hub, s } = await up({ noPayloads: true })
    const base = "/queues/" + encodeURIComponent(id) + "/jobs"

    s.request("list", "GET", base + "?state=completed")
    let r = await hub.reply("list")
    assert.equal(r.status, "200", r.body)
    assert.deepEqual(JSON.parse(r.body), [{ id: "j", state: "completed", payload: null, attempts: 0, result_size: 12 }])

    s.request("one", "GET", base + "/j")
    r = await hub.reply("one")
    assert.equal(r.status, "200", r.body)
    assert.deepEqual(JSON.parse(r.body), { id: "j", state: "completed", payload: null, attempts: 0 })
    assert.equal(r.ctype, "application/json")

    s.request("q", "GET", "/queues")
    r = await hub.reply("q")
    assert.equal(r.status, "200")
    assert.ok(!r.body.includes("secret"))
  })

  test("no-payload mode holds for every path spelling (Go TestHubNoPayloadsEscapedPaths)", async () => {
    regQueue("hub-esc")
    const { hub, s } = await up({ noPayloads: true })
    const paths = [
      "/queues/hub-esc/%6Aobs?state=completed",
      "/%71ueues/hub-esc/jobs?state=completed",
      "/queues/hub-esc/%6Aobs/j",
      "/queues/hub-esc/job%73/j",
      "/%71ueues/hub-esc/jobs/j",
    ]
    for (const [i, p] of paths.entries()) {
      s.request("e" + i, "GET", p)
      const r = await hub.reply("e" + i)
      assert.equal(r.status, "200", p)
      assert.ok(!r.body.includes("secret"), p)
      assert.ok(r.body.includes('"payload":null'), p)
    }
  })

  test("the 16 MiB cap applies to what is sent: a page big raw, small without payloads, is answered", async () => {
    const big = "a".repeat(60 << 10)
    regQueue("custom:hub-bigpage", {
      jobs: async () => Array.from({ length: 300 }, (_, i) => ({ id: "x" + i, state: "pending", payload: big, attempts: 0 })) as never,
    })
    const { hub, s } = await up({ noPayloads: true })
    s.request("p", "GET", "/queues/custom:hub-bigpage/jobs?state=pending&limit=300")
    const r = await hub.reply("p")
    assert.equal(r.status, "200", r.body.slice(0, 80))
    assert.equal(r.body.split('"payload":null').length - 1, 300)
    assert.ok(!r.body.includes("aaaa"))
  })

  test("a reply over 16 MiB is answered 502 with a JSON error (Go TestHubOversizeReply)", async () => {
    regQueue("custom:hub-huge", {
      jobs: async () => [{ id: "big", state: "pending", payload: "a".repeat(hubMaxReply), attempts: 0 }] as never,
    })
    const { hub, s } = await up()
    s.request("big", "GET", "/queues/custom:hub-huge/jobs?state=pending")
    const r = await hub.reply("big")
    assert.equal(r.status, "502")
    assert.equal(r.ctype, "application/json")
    assert.deepEqual(JSON.parse(r.body), { error: "reply over 16 MiB" })
    assert.equal(r.varmqId, "hub-test")
  })

  test("a handler that throws is answered 500 and reported, truncated; the runner serves again (Go TestHubHandlerPanic)", async () => {
    const handler = {
      handle: async (req: Request): Promise<Response> => {
        if (new URL(req.url).pathname === "/boom") throw new Error("boom " + "x".repeat(1000))
        return new Response("ok", { status: 200, headers: { "X-Varmq-Instance": "hub-test" } })
      },
    } as unknown as RestHandler
    const { hub, s, errs } = await up({ handler })
    s.request("p", "GET", "/boom")
    const r = await hub.reply("p")
    assert.equal(r.status, "500")
    assert.deepEqual(JSON.parse(r.body), { error: "handler panicked" })
    const err = await errIs(errs, (e) => e.message.includes("panicked"))
    assert.ok(err.message.includes("boom"))
    assert.ok(err.message.length < 300, "panic value truncated")
    s.request("h", "GET", "/health")
    assert.equal((await hub.reply("h")).status, "200")
  })
})

describe("hub client: frames (Go TestHubFrames, UnknownTypeSilent, BadFrames, LineCap)", () => {
  test("unknown types and fields are ignored; bad frames with an id get 400, without one are dropped", async () => {
    const { hub, s, errs } = await up()
    s.send('{"type":"config","report_interval_ms":5000}', '{"type":"ping"}', "not json")
    s.send('{"type":"request","id":"u","method":"GET","path":"/health","extra":true}')
    const r = await hub.reply("u")
    assert.equal(r.status, "200")
    assert.deepEqual(JSON.parse(r.body), { status: "ok" })

    s.request("bad id!", "GET", "/health")
    s.request("m", "DELETE", "/health")
    s.request("p", "GET", "health")
    const got = new Map<string, Awaited<ReturnType<FakeHub["reply"]>>>()
    for (let i = 0; i < 2; i++) {
      const x = await hub.replies.next()
      got.set(x.id, x)
    }
    for (const id of ["m", "p"]) {
      const x = got.get(id)!
      assert.equal(x.status, "400", id)
      assert.equal(x.ctype, "application/json")
      assert.ok(x.body.includes('"error"'))
    }
    await errIs(errs, (e) => e.message.includes("bad request id"))
    assert.equal(hub.streams.length, 0, "redialed on an unknown type")
  })

  test("a line of an unknown type is ignored whole, even with wrongly typed fields", async () => {
    const { hub, s, errs } = await up()
    s.send('{"type":"config","id":5,"method":[1],"protocol":"x","heartbeat_ms":{}}', '{"no":"type"}')
    s.request("h", "GET", "/health")
    assert.equal((await hub.reply("h")).status, "200")
    noErr(errs)
  })

  test("bad frames are reported with fixed or truncated text; 16 end the stream", async () => {
    const { hub, s, errs } = await up()
    s.request("A".repeat(60000) + "!", "GET", "/health")
    let err = await errs.next()
    assert.ok(err.message.includes("bad request id"))
    assert.ok(err.message.length < 200, "hub text truncated")
    s.send('{"type":"request","id":5}')
    err = await errs.next()
    assert.ok(err.message.length < 200)
    for (let i = 0; i < hubMaxBadFrames - 2; i++) s.send("garbage " + "B".repeat(1000))
    await errIs(errs, (e) => e instanceof HubError && e.kind === "bad-frames")
    await hub.streams.next()
  })

  test("a 64 KiB line is read; a longer one ends the stream", async () => {
    const { hub, s, errs } = await up()
    const line = (n: number): string => {
      const head = '{"type":"ping","pad":""}'
      return '{"type":"ping","pad":"' + "x".repeat(n - head.length) + '"}'
    }
    s.send(line(hubMaxLine))
    s.request("ok", "GET", "/health")
    assert.equal((await hub.reply("ok")).status, "200")
    s.send(line(hubMaxLine + 1))
    await errIs(errs, (e) => e instanceof HubError && e.kind === "line-too-long")
    await hub.streams.next()
  })

  test("a line split across many chunks is reassembled", async () => {
    const { hub, s } = await up()
    const l = JSON.stringify({ type: "request", id: "chunky", method: "GET", path: "/health" })
    for (let i = 0; i < l.length; i += 7) {
      s.raw(l.slice(i, i + 7))
      await sleep(1)
    }
    s.raw("\n")
    assert.equal((await hub.reply("chunky")).status, "200")
  })
})

describe("hub client: handshake, session, beats, bye (Go TestHubHelloHeartbeat .. TestHubByeBeforeRedial)", () => {
  test("heartbeat_ms in hello sets the beat; absent, the configured one does", async () => {
    {
      const { hub } = await up({ heartbeatMs: 5000 }, (h) => (h.hello = hubHello(30)))
      await hub.beats.next()
      assert.equal((await hub.beats.next()).query.get("bye"), null)
    }
    {
      const { hub } = await up({ heartbeatMs: 30 }, (h) => (h.hello = '{"type":"hello","protocol":1,"session":"$SESSION"}'))
      await hub.beats.next()
      assert.equal((await hub.beats.next()).query.get("bye"), null)
    }
  })

  test("a second hello is ignored: its heartbeat is not applied", async () => {
    const { hub, s, errs } = await up()
    s.hello(10) // applied it would go stale in 30 ms
    await sleep(100)
    s.request("h", "GET", "/health")
    assert.equal((await hub.reply("h")).status, "200")
    await hub.beats.next()
    assert.equal(hub.beats.length, 0, "next beat at 5 s")
    assert.equal(hub.streams.length, 0, "no redial")
    noErr(errs)
  })

  test("a hello of another protocol ends the stream; with no hello taken, stop sends no bye", async () => {
    const hub = await rig().hub((h) => (h.hello = '{"type":"hello","protocol":2,"heartbeat_ms":5000}'))
    const c = rig().connect(hub)
    const err = await errIs(c.errs, (e) => e.message.includes("protocol 2"))
    assert.ok(err.message.includes("want 1"))
    await hub.streams.next()
    await hub.streams.next()
    await c.stop()
    for (const b of hub.beats.drain()) assert.notEqual(b.query.get("bye"), "1")
  })

  test("a stream with no hello runs no request and sends no beat, and stop sends no bye", async () => {
    const hub = await rig().hub((h) => (h.hello = ""))
    const c = rig().connect(hub, { timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 40 } })
    const s = await hub.streams.next()
    s.request("h", "GET", "/health")
    await errIs(c.errs, (e) => e instanceof HubError && e.kind === "early-request")
    await c.stop()
    assert.equal(hub.replies.length, 0, "dropped")
    assert.equal(hub.beats.length, 0, "no beat, no bye")
  })

  test("a request before hello is dropped; one after it runs and its reply carries the session", async () => {
    const hub = await rig().hub((h) => (h.hello = ""))
    rig().connect(hub)
    const s = await hub.streams.next()
    s.request("early", "GET", "/health")
    s.hello(5000)
    s.request("late", "GET", "/health")
    const r = await hub.reply("late") // the first reply: early was dropped
    assert.equal(r.status, "200")
    assert.equal(r.session, s.session)
  })

  test("beats and replies carry the session in X-Hub-Session, never in a URL; the first beat is at once", async () => {
    const hub = await rig().hub((h) => (h.hello = hubHello(60000)))
    const c = rig().connect(hub)
    const s = await hub.streams.next()
    assert.ok(!s.query.toString().includes(s.session))

    const b = await hub.beats.next(2000) // a heartbeat is 60 s
    assert.equal(b.session, s.session)
    assert.equal(b.query.get("bye"), null)
    assert.ok(!b.url.includes(s.session))

    s.request("r", "GET", "/health")
    const r = await hub.reply("r")
    assert.equal(r.session, s.session)
    assert.ok(!r.url.includes(s.session))

    await c.stop()
    const bye = await hub.beats.next()
    assert.equal(bye.query.get("bye"), "1")
    assert.equal(bye.session, s.session)
    for (const e of c.errs.drain()) assert.ok(!e.message.includes(s.session))
  })

  const badHellos: Array<[string, string, string]> = [
    ["missing", '{"type":"hello","protocol":1,"heartbeat_ms":5000}', ""],
    ["empty", '{"type":"hello","protocol":1,"heartbeat_ms":5000,"session":""}', ""],
    ["21 bytes", '{"type":"hello","protocol":1,"heartbeat_ms":5000,"session":"LEAK' + "a".repeat(17) + '"}', "LEAK"],
    ["65 bytes", '{"type":"hello","protocol":1,"heartbeat_ms":5000,"session":"LEAK' + "a".repeat(61) + '"}', "LEAK"],
    ["bad char", '{"type":"hello","protocol":1,"heartbeat_ms":5000,"session":"LEAK' + "a".repeat(20) + '.x"}', "LEAK"],
    ["not text", '{"type":"hello","protocol":1,"heartbeat_ms":5000,"session":5}', ""],
    ["null byte", '{"type":"hello","protocol":1,"heartbeat_ms":5000,"session":"LEAK' + "a".repeat(20) + '\\u0000"}', "LEAK"],
  ]
  for (const [name, hello, leak] of badHellos) {
    test(`a hello without a valid session ends the stream, with no reply, beat or bye: ${name}`, async () => {
      const hub = await rig().hub((h) => (h.hello = hello))
      const c = rig().connect(hub)
      const s = await hub.streams.next()
      s.request("r", "GET", "/health")
      const err = await errIs(c.errs, (e) => (e instanceof HubError && e.kind === "bad-hello") || e.message.includes("bad hello fields"))
      if (leak) assert.ok(!err.message.includes(leak))
      await hub.streams.next()
      await c.stop()
      assert.equal(hub.replies.length, 0, "no session, no reply")
      assert.equal(hub.beats.length, 0, "no session, no beat, no bye")
    })
  }

  for (const n of [22, 64]) {
    test(`session bounds are valid: ${n} bytes`, async () => {
      const sess = "A_-9".repeat(16).slice(0, n)
      const hub = await rig().hub((h) => (h.hello = `{"type":"hello","protocol":1,"heartbeat_ms":5000,"session":"${sess}"}`))
      rig().connect(hub)
      await hub.streams.next()
      assert.equal((await hub.beats.next()).session, sess)
    })
  }

  test("when a stream that got hello ends, bye carries its session before the redial; the new stream has a new session", async () => {
    const hub = await rig().hub()
    const c = rig().connect(hub)
    const s1 = await hub.streams.next()
    assert.equal((await hub.beats.next()).session, s1.session)
    s1.end()
    await errIs(c.errs, (e) => e instanceof HubError && e.kind === "closed")
    const s2 = await hub.streams.next()
    assert.notEqual(s1.session, s2.session)

    const beats = hub.beats.drain() // the bye was posted before the redial
    const bye = beats.find((b) => b.query.get("bye") === "1")
    assert.ok(bye, "no bye before the redial")
    assert.equal(bye.session, s1.session, "bye carries the old session")

    s2.request("r", "GET", "/health")
    assert.equal((await hub.reply("r")).session, s2.session)
    await c.stop()
    for (;;) {
      const b = await hub.beats.next()
      if (b.query.get("bye") === "1") {
        assert.equal(b.session, s2.session)
        return
      }
    }
  })

  test("a clean stop says bye once for the live stream", async () => {
    const { hub, c, s } = await up()
    s.request("h", "GET", "/health")
    await hub.reply("h")
    await c.stop()
    const byes = hub.beats.drain().filter((b) => b.query.get("bye") === "1")
    assert.equal(byes.length, 1)
    assert.equal(byes[0]!.query.get("instance"), "hub-test")
    assert.equal(byes[0]!.session, s.session)
  })
})

describe("hub client: redial, watchdog, beat failures (Go TestHubStreamDropRedials .. TestHubDialError)", () => {
  test("a dropped stream redials and serves again", async () => {
    const { hub, s, errs } = await up()
    s.end()
    await errIs(errs, (e) => e instanceof HubError && e.kind === "closed")
    const s2 = await hub.streams.next()
    s2.request("after", "GET", "/health")
    assert.equal((await hub.reply("after")).status, "200")
  })

  test("no line for 3 heartbeats: the stream is stale, the instance redials, beats ran meanwhile", async () => {
    const hub = await rig().hub((h) => (h.hello = hubHello(20)))
    const c = rig().connect(hub)
    await hub.streams.next()
    await errIs(c.errs, (e) => e instanceof HubError && e.kind === "stale")
    await hub.streams.next()
    const b = await hub.beats.next()
    assert.equal(b.query.get("instance"), "hub-test")
    assert.equal(b.query.get("bye"), null)
  })

  test("a beat answered 404 ends the stream (no stream with that session)", async () => {
    const hub = await rig().hub((h) => {
      h.hello = hubHello(20)
      h.beatStatus = 404
    })
    const c = rig().connect(hub)
    await errIs(c.errs, (e) => e instanceof HubError && e.kind === "no-stream")
  })

  test("a beat answered 401 ends the stream, then the instance retries", async () => {
    const hub = await rig().hub((h) => {
      h.hello = hubHello(20)
      h.beatStatus = 401
    })
    const c = rig().connect(hub)
    await hub.streams.next()
    await errIs(c.errs, statusIs("beat", 401))
    await hub.streams.next()
  })

  test("a beat answered with another status is reported; the stream stays", async () => {
    const hub = await rig().hub((h) => {
      h.hello = hubHello(20)
      h.beatStatus = 500
    })
    const c = rig().connect(hub)
    const s = await hub.streams.next()
    await errIs(c.errs, statusIs("beat", 500))
    s.request("ok", "GET", "/health")
    assert.equal((await hub.reply("ok")).status, "200")
    assert.equal(hub.streams.length, 0, "no redial")
  })

  test("a dial that fails is reported as it is, not as a stale stream", async () => {
    const hub = await rig().hub()
    const url = hub.url
    await hub.close()
    hub.hello = ""
    const c = rig().connect(hub, { url })
    const err = await c.errs.next()
    assert.ok(err instanceof HubError)
    assert.notEqual(err.kind, "stale")
    assert.ok(err.cause instanceof Error)
  })

  test("a stream 401 is reported, the instance keeps retrying, and a fixed token heals", async () => {
    const hub = await rig().hub((h) => (h.streamStatus = 401))
    const c = rig().connect(hub)
    const err = await errIs(c.errs, statusIs("stream", 401))
    assert.ok(err instanceof HubStatusError)
    assert.ok(err.message.includes("401"))
    hub.streamStatus = 0
    await hub.streams.next()
  })

  test("a stream 409 (ID taken) retries with the normal backoff, not the cap", async () => {
    const hub = await rig().hub((h) => (h.streamStatus = 409))
    const c = rig().connect(hub, { timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 3_600_000 } })
    for (let i = 0; i < 3; i++) await errIs(c.errs, statusIs("stream", 409))
  })

  test("a stream 503 retries with the normal backoff; once healthy the stream opens", async () => {
    const hub = await rig().hub((h) => (h.streamStatus = 503))
    const c = rig().connect(hub, { timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 3_600_000 } })
    for (let i = 0; i < 3; i++) await errIs(c.errs, statusIs("stream", 503))
    hub.streamStatus = 0
    await hub.streams.next()
  })
})

describe("hub client: replies (Go TestHubReplyStatus, ReplyTimeout, ReplyErrorRate)", () => {
  test("a reply the hub answers with an unexpected status is reported; the stream stays", async () => {
    const { hub, s, errs } = await up({}, (h) => (h.replyStatus = 413))
    s.request("r", "GET", "/health")
    await hub.reply("r")
    await errIs(errs, statusIs("reply", 413))
    hub.replyStatus = 0
    s.request("ok", "GET", "/health")
    assert.equal((await hub.reply("ok")).status, "200")
  })

  test("a reply 404 (the hub gave up on the request) is not reported", async () => {
    const { hub, s, errs } = await up({}, (h) => (h.replyStatus = 404))
    s.request("r", "GET", "/health")
    await hub.reply("r")
    await sleep(30)
    noErr(errs)
  })

  test("a reply POST the hub never answers ends after the reply timeout; its runner serves again", async () => {
    const { hub, s, errs } = await up({ timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 40, replyTimeoutMs: 50 } }, (h) => (h.replyHang = true))
    s.request("slow", "GET", "/health")
    const err = await errIs(errs, (e) => e.message.includes("hub reply"))
    assert.ok(err.message.includes("timed out"))
    hub.replyHang = false
    s.request("ok", "GET", "/health")
    assert.equal((await hub.reply("ok")).status, "200")
  })

  test("a hub that fails every reply gets one report at once, then one per heartbeat with a count; the rest at stream end", async () => {
    const { hub, c, s, errs } = await up({}, (h) => (h.replyStatus = 500))
    for (let i = 0; i < 20; i++) {
      s.request("r" + i, "GET", "/health")
      await hub.reply("r" + i)
    }
    await errIs(errs, statusIs("reply", 500))
    await sleep(100)
    assert.equal(errs.length, 0, "reports inside one heartbeat are suppressed")
    void c.stop()
    const err = await errIs(errs, (e) => statusIs("reply", 500)(e) && e.message.includes("more)"))
    assert.ok(err.message.includes("(and "))
    assert.ok(!err.message.includes(hub.token))
  })

  test("an error after the interval goes out in-stream with the count of the suppressed", async () => {
    const { hub, s, errs } = await up({ timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 40 } }, (h) => {
      h.hello = hubHello(120)
      h.replyStatus = 500
    })
    for (let i = 0; i < 3; i++) {
      s.request("r" + i, "GET", "/health")
      await hub.reply("r" + i)
    }
    await errIs(errs, statusIs("reply", 500))
    await sleep(150)
    s.request("late", "GET", "/health")
    await hub.reply("late")
    const err = await errIs(errs, (e) => statusIs("reply", 500)(e) && e.message.includes("more)"))
    assert.ok(err.message.includes("(and "))
  })
})

describe("hub client: concurrency, queue and stuck handlers (Go TestHubConcurrencyCap .. TestHubQueueRoom)", () => {
  test("at most 8 requests run at once; the rest wait in order and all are answered", async () => {
    const st = blockingQueue("custom:hub-block")
    const { hub, s } = await up()
    const n = 12
    for (let i = 0; i < n; i++) s.request("c" + i, "GET", "/queues/custom:hub-block/jobs?state=pending")
    for (let i = 0; i < hubMaxInFlight; i++) await st.entered.next()
    await assert.rejects(st.entered.next(50), /timed out/, "a 9th request ran")
    st.release.resolve()
    const seen = new Set<string>()
    for (let i = 0; i < n; i++) {
      const r = await hub.replies.next()
      assert.equal(r.status, "200")
      seen.add(r.id)
    }
    assert.equal(seen.size, n)
    assert.equal(st.highest, hubMaxInFlight)
  })

  test("a request queue that stays full for 3 heartbeats ends the stream with an error that says so", async () => {
    const st = blockingQueue("custom:hub-full")
    const { s, errs } = await up({}, (h) => (h.hello = hubHello(50)))
    // 8 running + 64 waiting + 1 held by the reader
    for (let i = 0; i < hubMaxInFlight + hubQueued + 1; i++) s.request("f" + i, "GET", "/queues/custom:hub-full/jobs?state=pending")
    const err = await errIs(errs, (e) => e instanceof HubError && (e.kind === "busy" || e.kind === "stale"))
    assert.equal((err as HubError).kind, "busy")
    assert.ok(err.message.includes("queue"))
    st.release.resolve()
  })

  test("a full frame queue that gets room again is no fault: the stream stays", async () => {
    const st = blockingQueue("custom:hub-room")
    const { hub, s, errs } = await up() // hello 5 s: the watchdog stays far
    const n = hubMaxInFlight + hubQueued + 1 // the last one waits in the reader
    for (let i = 0; i < n; i++) s.request("q" + i, "GET", "/queues/custom:hub-room/jobs?state=pending")
    for (let i = 0; i < hubMaxInFlight; i++) await st.entered.next()
    await sleep(50) // the reader is at the full queue
    st.release.resolve()
    for (let i = 0; i < n; i++) assert.equal((await hub.replies.next()).status, "200")
    assert.equal(hub.streams.length, 0, "no redial")
    noErr(errs)
  })

  test("a handler that ignores its signal blocks neither the redial nor the return of connect", async () => {
    const st = blockingQueue("custom:hub-slow")
    const { hub, c, s } = await up()
    s.request("r", "GET", "/queues/custom:hub-slow/jobs?state=pending")
    await st.entered.next()
    s.end()
    const s2 = await hub.streams.next()
    s2.request("h", "GET", "/health")
    assert.equal((await hub.reply("h")).status, "200", "the other runners serve")
    st.release.resolve()
    s2.request("h2", "GET", "/health")
    assert.equal((await hub.reply("h2")).id, "h2", "the stuck request's reply was dropped")
    await c.stop()
  })

  test("connect returns on abort while a handler ignores its signal; no reply and no callback after", async () => {
    const st = blockingQueue("custom:hub-stuck-stop")
    const { hub, c, s, errs } = await up()
    s.request("x", "GET", "/queues/custom:hub-stuck-stop/jobs?state=pending")
    await st.entered.next()
    await c.stop() // returns while the handler waits
    noErr(errs)
    st.release.resolve()
    await sleep(30)
    assert.equal(hub.replies.length, 0)
    noErr(errs, "callback after connect returned")
  })

  test("the 8-request cap holds across redials: stuck handlers still count, their replies are dropped", async () => {
    const st = blockingQueue("custom:hub-stuck")
    const { hub, s } = await up()
    const path = "/queues/custom:hub-stuck/jobs?state=pending"
    for (let i = 0; i < hubMaxInFlight; i++) s.request("a" + i, "GET", path)
    for (let i = 0; i < hubMaxInFlight; i++) await st.entered.next()
    s.end()
    const s2 = await hub.streams.next()
    s2.request("b", "GET", path)
    await assert.rejects(st.entered.next(50), /timed out/, "a 9th request ran across the redial")
    st.release.resolve()
    await st.entered.next()
    const r = await hub.reply("b") // the first reply: the stuck ones were dropped
    assert.equal(r.status, "200")
    s2.request("h", "GET", "/health")
    await hub.reply("h")
    assert.equal(hub.replies.length, 0)
  })
})

describe("hub client: options (Go TestHubWithClient, RedirectNotFollowed, ConfigErrors)", () => {
  test("a custom fetch carries every call", async () => {
    const hub = await rig().hub()
    let n = 0
    const seen: string[] = []
    const c = rig().connect(hub, {
      fetch: (input, init) => {
        n++
        seen.push(new Request(input as string).url)
        return fetch(input, init)
      },
    })
    const s = await hub.streams.next()
    s.request("h", "GET", "/health")
    assert.equal((await hub.reply("h")).status, "200")
    assert.ok(n >= 2, "stream and reply")
    assert.equal(hub.streams.length, 0, "no redial")
    await c.stop()
  })

  test("heartbeatMs: zero, negative or NaN fall back to 5 s; the watchdog is 3 beats from the dial", async () => {
    for (const [hb, want] of [[0, 15000], [-1000, 15000], [Number.NaN, 15000], [2000, 6000]] as const) {
      const clock = new FakeClock()
      const ac = new AbortController()
      const c = new HubClient({
        url: "https://h",
        token: "t",
        heartbeatMs: hb,
        clock,
        fetch: (() => new Promise(() => {})) as typeof fetch,
        timing: { minBeatMs: 1000 },
      })
      const done = c.connect({ signal: ac.signal })
      await until(() => clock.delays.length > 0)
      assert.equal(clock.delays[0], want, String(hb))
      ac.abort()
      await done
    }
  })

  test("clampBeat and nextBackoff follow the protocol (Go TestHubTiming)", () => {
    assert.equal(clampBeat(0, 5000, 1000), 5000, "hello gives none: default")
    assert.equal(clampBeat(10, 5000, 1000), 1000)
    assert.equal(clampBeat(600000, 5000, 1000), 60000)
    assert.equal(clampBeat(2500, 5000, 1000), 2500)
    assert.equal(clampBeat(-5, 5000, 1000), 1000, "only absent or 0 is the default")
    assert.equal(clampBeat(0, 2000, 1000), 2000)

    let d = nextBackoff(0, false, 1000, 30000)
    assert.equal(d, 1000, "first retry within 0.5-1 s")
    const seq: number[] = []
    for (let i = 0; i < 7; i++) {
      d = nextBackoff(d, false, 1000, 30000)
      seq.push(d)
    }
    assert.deepEqual(seq, [2000, 4000, 8000, 16000, 30000, 30000, 30000])
    assert.equal(nextBackoff(0, true, 1000, 30000), 30000, "401 and 400 retry at the cap")
  })

  test("loopback hosts", () => {
    for (const h of ["localhost", "127.0.0.1", "127.8.9.1", "::1", "[::1]", "::ffff:7f00:1"]) assert.ok(loopback(h), h)
    for (const h of ["example.com", "10.0.0.1", "0.0.0.0", "localhost.evil.com", "[::2]", "128.0.0.1"]) assert.ok(!loopback(h), h)
  })

  test("config errors reject at once and never repeat the URL, token or ID", async () => {
    const reject = (opts: Partial<ConstructorParameters<typeof HubClient>[0]>) =>
      new HubClient({ url: "https://h", token: "t", fetch: () => Promise.reject(new Error("dialed")), ...opts }).connect({ signal: AbortSignal.timeout(500) })
    for (const u of ["http://example.com", "http://10.0.0.1:8080", "ftp://localhost", "localhost:80", "https://h/?q=1", "https://h/?", "https://h/#f", "://", ""]) {
      await assert.rejects(reject({ url: u }), (e: Error) => e.message.startsWith("varmq: hub url"), u)
    }
    await assert.rejects(reject({ url: "http://example.com" }), /WithHubInsecure|insecure/)
    await assert.rejects(reject({ token: "" }), /token/)
    await assert.rejects(reject({ token: "a\nb" }), /token/)

    setInstanceIdFor("")
    await assert.rejects(reject({}), /InstanceID/)
    const bad = ["x".repeat(129), "a\x01b", "tab\there", "a\nb", "del\x7f", "bad\ud800utf8", "\udc00", "é".repeat(65)]
    for (const id of bad) {
      setInstanceIdFor(id)
      await assert.rejects(reject({}), (e: Error) => {
        assert.ok(e instanceof HubError && e.kind === "bad-id", JSON.stringify(id))
        assert.ok(e.message.includes("InstanceID"))
        assert.ok(!/[\x00-\x1f\x7f]/.test(e.message), "the error never echoes a control byte")
        return true
      })
    }
    const aborted = AbortSignal.abort()
    for (const id of ["x".repeat(128), "héllo wörld-ü", "a", "é".repeat(64)]) {
      setInstanceIdFor(id)
      await new HubClient({ url: "https://h", token: "t" }).connect({ signal: aborted })
    }
    setInstanceIdFor("hub-test")

    for (const u of [
      "https://user:pw123@hub.example",
      "http://user:pw123@localhost:1",
      "https://user:pw123@hub.example?x=1",
      "https://user:pw123@hub.example/%zz",
      "http://user:pw123@example.com",
      "https://:pw123@hub.example",
    ]) {
      await assert.rejects(reject({ url: u }), (e: Error) => e.message.includes("varmq: hub url") && !e.message.includes("pw123"), u)
    }

    // plain http to loopback, or anywhere with the option, is accepted (and dials nothing once aborted)
    await new HubClient({ url: "http://localhost:1", token: "t" }).connect({ signal: aborted })
    await new HubClient({ url: "http://example.com", token: "t", insecure: true }).connect({ signal: aborted })
    await new HubClient({ url: "https://h", token: "t" }).connect({ signal: aborted })
  })

  test("the hub URL may have a path: endpoints are appended to it", async () => {
    const hub = await rig().hub()
    // the fake hub serves /hub/* only: a prefixed dial is answered 404 and reported as such
    const c = rig().connect(hub, { url: hub.url + "/base/" })
    await errIs(c.errs, statusIs("stream", 404))
    assert.ok(hub.log.some((r) => r.url.startsWith("/base/hub/stream?instance=hub-test&protocol=1")))
  })

  test("the instance id is query-escaped", async () => {
    setInstanceIdFor("a b&c=é")
    const hub = await rig().hub()
    rig().connect(hub)
    const s = await hub.streams.next()
    assert.equal(s.query.get("instance"), "a b&c=é")
    assert.ok(hub.log[0]!.url.includes("instance=a+b%26c%3D%C3%A9"))
  })

  test("connect twice on one client is refused; a pre-aborted signal resolves without dialing", async () => {
    let dials = 0
    const client = new HubClient({
      url: "https://h",
      token: "t",
      fetch: () => {
        dials++
        return Promise.reject(new Error("no"))
      },
    })
    await client.connect({ signal: AbortSignal.abort() })
    assert.equal(dials, 0)
    const hub = await rig().hub()
    const c2 = new HubClient({ url: hub.url, token: hub.token, timing: { minBeatMs: 10, firstRetryMs: 10, maxRetryMs: 40 } })
    const ac = new AbortController()
    const first = c2.connect({ signal: ac.signal })
    await assert.rejects(c2.connect(), /already/)
    ac.abort()
    await first
  })
})

describe("hub client: deterministic backoff with an injected clock and random", () => {
  const isSleep = (ms: number): boolean => ms <= 3000 && ms !== 777 && ms !== 888
  const timing = { minBeatMs: 10, firstRetryMs: 1000, maxRetryMs: 3000, replyTimeoutMs: 888, byeTimeoutMs: 777 }

  /** A fetch that answers streams with `streamStatus`, or a hello stream when it is 200, and counts calls. */
  function scripted(script: Array<number | "hello">) {
    const calls = { stream: 0, beat: 0, bye: 0 }
    const fn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.pathname === "/hub/beat") {
        url.searchParams.get("bye") ? calls.bye++ : calls.beat++
        return Promise.resolve(new Response(null, { status: 204 }))
      }
      const step = script[Math.min(calls.stream++, script.length - 1)]!
      if (step !== "hello") return Promise.resolve(new Response(null, { status: step }))
      const enc = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(enc.encode(hubHello(5000).replace("$SESSION", newSession()) + "\n"))
          setTimeout(() => {
            try {
              ctrl.close() // a clean EOF right after hello
            } catch {
              // already cancelled
            }
          }, 5)
          init?.signal?.addEventListener("abort", () => {
            try {
              ctrl.error(new Error("aborted"))
            } catch {
              // closed
            }
          })
        },
      })
      return Promise.resolve(new Response(body, { status: 200 }))
    }
    return { fn, calls }
  }

  async function sleepsOf(script: Array<number | "hello">, n: number, random: () => number, extra: Record<string, unknown> = {}) {
    const clock = new FakeClock()
    const s = scripted(script)
    const ac = new AbortController()
    const errs: Error[] = []
    const client = new HubClient({
      url: "https://hub.example",
      token: "tok",
      fetch: s.fn as typeof fetch,
      clock,
      random,
      timing,
      onError: (e) => errs.push(e),
      ...extra,
    })
    const done = client.connect({ signal: ac.signal })
    const sleeps: number[] = []
    for (let i = 0; i < n; i++) {
      await until(() => [...clock.timers.values()].some((t) => isSleep(t.ms)))
      sleeps.push(clock.fireWhere(isSleep)!)
    }
    ac.abort()
    await done
    return { sleeps, calls: s.calls, errs, clock }
  }

  test("conflicts back off 1,2,3(cap) s ceilings; random 0 sleeps half, random ~1 the full ceiling", async () => {
    const lo = await sleepsOf([409], 5, () => 0)
    assert.deepEqual(lo.sleeps, [500, 1000, 1500, 1500, 1500])
    const hi = await sleepsOf([409], 4, () => 0.9999999)
    assert.deepEqual(hi.sleeps.map(Math.round), [1000, 2000, 3000, 3000])
    assert.ok(lo.errs.every((e) => e instanceof HubStatusError && e.code === 409))
  })

  test("the delay resets after a stream that received hello", async () => {
    const r = await sleepsOf([409, 409, "hello", 409], 4, () => 0)
    // 409 -> 500; 409 -> 1000; hello stream ends -> ceiling reset -> 500; 409 -> 1000 (second step again)
    assert.deepEqual(r.sleeps, [500, 1000, 500, 1000])
    assert.equal(r.calls.bye, 1, "one bye for the one stream that got hello")
    assert.ok(r.calls.beat >= 1, "the first beat went at once")
  })

  test("401 and 400 retry at the cap; the ceiling then stays at the cap until a stream gets hello", async () => {
    for (const code of [401, 400]) {
      const r = await sleepsOf([code, 409, 409], 3, () => 0)
      assert.deepEqual(r.sleeps, [1500, 1500, 1500], String(code))
    }
  })

  test("after a 401 the client dials once per cap-delay and no more, however long it waits", async () => {
    const clock = new FakeClock()
    const s = scripted([401])
    const ac = new AbortController()
    const client = new HubClient({ url: "https://hub.example", token: "tok", fetch: s.fn as typeof fetch, clock, random: () => 0.5, timing })
    const done = client.connect({ signal: ac.signal })
    await until(() => [...clock.timers.values()].some((t) => isSleep(t.ms)))
    await sleep(30) // real time passes; the injected clock does not
    assert.equal(s.calls.stream, 1, "no retry without the sleep ending")
    assert.equal(clock.fireWhere(isSleep), 2250, "cap 3000: halved plus half of the other half")
    await until(() => s.calls.stream === 2)
    ac.abort()
    await done
    assert.equal(clock.timers.size, 0, "no timer outlives connect")
  })
})

describe("hub client against a Bun.serve hub (Bun only)", { skip: !("Bun" in globalThis) }, () => {
  test("handshake, request, reply, beat and bye over a Bun.serve stream", async () => {
    const Bun = (globalThis as unknown as { Bun: { serve(o: object): { port: number; stop(force?: boolean): Promise<void> } } }).Bun
    const session = newSession()
    const seen: Array<{ path: string; session: string | null; status: string | null; bye: boolean }> = []
    let ctrl!: ReadableStreamDefaultController<Uint8Array>
    const enc = new TextEncoder()
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req: Request): Promise<Response> => {
        const u = new URL(req.url)
        if (req.headers.get("authorization") !== "Bearer tok") return new Response(null, { status: 401 })
        if (u.pathname === "/hub/stream") {
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              ctrl = c
              c.enqueue(enc.encode(hubHello(5000).replace("$SESSION", session) + "\n"))
              c.enqueue(enc.encode('{"type":"request","id":"r1","method":"GET","path":"/health"}\n'))
            },
          })
          return new Response(body, { headers: { "Content-Type": "application/x-ndjson" } })
        }
        seen.push({ path: u.pathname, session: req.headers.get("x-hub-session"), status: req.headers.get("x-hub-status"), bye: u.searchParams.get("bye") === "1" })
        await req.arrayBuffer()
        return new Response(null, { status: 204 })
      },
    })
    const ac = new AbortController()
    const done = new HubClient({ url: `http://127.0.0.1:${server.port}`, token: "tok" }).connect({ signal: ac.signal })
    try {
      await until(() => seen.some((r) => r.path === "/hub/reply/r1"))
      const reply = seen.find((r) => r.path === "/hub/reply/r1")!
      assert.equal(reply.status, "200")
      assert.equal(reply.session, session)
      assert.ok(seen.some((r) => r.path === "/hub/beat" && !r.bye && r.session === session), "first beat")
      ac.abort()
      await done
      assert.ok(seen.some((r) => r.bye && r.session === session), "bye with the session")
    } finally {
      ac.abort()
      try {
        ctrl.close()
      } catch {
        // already closed
      }
      await server.stop(true)
    }
  })
})
