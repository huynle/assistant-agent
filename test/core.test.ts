import { describe, expect, test } from "bun:test"
import { mkdtemp, writeFile, chmod, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LABEL, api, brainBase, createPreloader, formatContext, loadCanonical, resolveToken, type Entry } from "../src/core.ts"
import { BRAIN_URL, TOKEN, fakeBrain } from "./fake-brain.ts"

const entries: Entry[] = [
  { id: "aaaa1111", project: "assistant", title: "Improvement Backlog", type: "idea", revision: 1, tags: ["assistant-core", "improvement-backlog"], updated_at: "2026-12-13T00:00:00Z", body: "backlog body" },
  { id: "bbbb2222", project: "assistant", title: "User Profile", type: "walkthrough", revision: 4, tags: ["assistant-core", "profile"], updated_at: "2026-12-13T00:00:00Z", body: "profile body" },
]

describe("api", () => {
  test("GET with bearer, JSON accept, arrays comma-joined, and the /api/v2 prefix", async () => {
    const b = fakeBrain({ entries })
    const out = (await api({ url: BRAIN_URL, token: TOKEN, fetch: b.fetch }, "GET", "/entries", { query: { project: "assistant", tags: ["a", "b"], limit: 20, cursor: undefined } })) as any
    expect(Array.isArray(out.items)).toBe(true)
    const c = b.calls[0]
    expect(c.path).toBe("/api/v2/entries")
    expect(c.query).toEqual({ project: "assistant", tags: "a,b", limit: "20" })
    expect(c.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
    expect(c.headers.get("accept")).toBe("application/json")
  })
  test("brainBase accepts the base, /api/v2 or /mcp, with or without a slash", () => {
    for (const u of ["https://b.example", "https://b.example/", "https://b.example/api/v2", "https://b.example/mcp/"]) expect(brainBase(u)).toBe("https://b.example")
  })
  test("HTTP 401 rejects with the status and Brain's code, never the token", async () => {
    const b = fakeBrain({ status: 401 })
    const err = await api({ url: BRAIN_URL, token: TOKEN, fetch: b.fetch }, "GET", "/entries").catch((e) => e)
    expect(String(err)).toContain("HTTP 401 unauthenticated")
    expect(String(err)).not.toContain(TOKEN)
  })
  test("a non-JSON reply rejects", async () => {
    const b = fakeBrain({ badJson: true })
    await expect(api({ url: BRAIN_URL, token: TOKEN, fetch: b.fetch }, "GET", "/entries")).rejects.toThrow(/not JSON/)
  })
})

describe("loadCanonical", () => {
  test("lists active core entries of the project (query filters), then gets each body", async () => {
    const b = fakeBrain({ entries })
    const got = await loadCanonical({ url: BRAIN_URL, token: TOKEN, fetch: b.fetch, timeoutMs: 1000 })
    expect(got.map((e) => e.body).sort()).toEqual(["backlog body", "profile body"])
    expect(b.calls[0].query).toEqual({ project: "assistant", tags: "assistant-core", status: "active", limit: "20" })
    expect(b.calls.filter((c) => c.path.startsWith("/api/v2/entries/")).length).toBe(2)
  })
  test("drops (and logs) list items outside the project or without the core tag", async () => {
    const listExtra: Entry[] = [
      { id: "zzzz9999", project: "other", title: "Other project", type: "report", revision: 1, tags: ["assistant-core"], body: "x" },
      { id: "yyyy8888", project: "assistant", title: "Untagged", type: "report", revision: 1, tags: ["session-log"], body: "y" },
    ]
    const b = fakeBrain({ entries, listExtra })
    const logs: string[] = []
    const got = await loadCanonical({ url: BRAIN_URL, token: TOKEN, fetch: b.fetch, timeoutMs: 1000, log: (m) => logs.push(m) })
    expect(got.map((e) => e.id).sort()).toEqual(["aaaa1111", "bbbb2222"])
    expect(logs.length).toBe(1)
    expect(logs[0]).toContain("zzzz9999")
    expect(logs[0]).toContain("yyyy8888")
  })
  test("times out", async () => {
    const b = fakeBrain({ entries, delayMs: 500 })
    const t0 = Date.now()
    await expect(loadCanonical({ url: BRAIN_URL, token: TOKEN, fetch: b.fetch, timeoutMs: 50 })).rejects.toThrow(/timed out|abort/i)
    expect(Date.now() - t0).toBeLessThan(400)
  })
  test("aborts when the caller's signal aborts", async () => {
    const b = fakeBrain({ entries, delayMs: 1000 })
    const c = new AbortController()
    setTimeout(() => c.abort(new Error("outer deadline")), 50)
    const t0 = Date.now()
    await expect(loadCanonical({ url: BRAIN_URL, token: TOKEN, fetch: b.fetch, timeoutMs: 5000, signal: c.signal })).rejects.toThrow()
    expect(Date.now() - t0).toBeLessThan(400)
  })
})

describe("formatContext", () => {
  test("labels the block and orders canonical entries profile first", () => {
    const text = formatContext(entries, { maxChars: 30_000 })
    expect(text.startsWith(`# ${LABEL}`)).toBe(true)
    expect(text.indexOf("User Profile")).toBeLessThan(text.indexOf("Improvement Backlog"))
    expect(text).toContain("bbbb2222")
    expect(text).toContain("profile body")
  })
  test("caps total size and says what was cut", () => {
    const big: Entry[] = [
      { ...entries[1], body: "p".repeat(5000) },
      { ...entries[0], body: "b".repeat(5000) },
    ]
    const text = formatContext(big, { maxChars: 3000 })
    expect(text.length).toBeLessThanOrEqual(3000)
    expect(text).toMatch(/truncated/i)
    expect(text).toContain("aaaa1111") // the cut entry is still named so it can be fetched
  })
})

describe("resolveToken", () => {
  const noKeychain = async () => undefined
  test("env wins", async () => {
    expect(await resolveToken({ env: { BRAIN_TOKEN: " tok " }, platform: "darwin", home: "/nope", keychain: async () => "kc" })).toBe("tok")
  })
  test("then macOS keychain", async () => {
    expect(await resolveToken({ env: {}, platform: "darwin", home: "/nope", keychain: async () => "kc" })).toBe("kc")
  })
  test("keychain is not consulted on linux; 0600 file is used", async () => {
    const home = await mkdtemp(join(tmpdir(), "acore-"))
    await mkdir(join(home, ".config/brain"), { recursive: true })
    const f = join(home, ".config/brain/token")
    await writeFile(f, "filetok\n")
    await chmod(f, 0o600)
    let asked = false
    const tok = await resolveToken({ env: {}, platform: "linux", home, keychain: async () => ((asked = true), "kc") })
    expect(tok).toBe("filetok")
    expect(asked).toBe(false)
  })
  test("a group/world-readable token file is refused", async () => {
    const home = await mkdtemp(join(tmpdir(), "acore-"))
    await mkdir(join(home, ".config/brain"), { recursive: true })
    const f = join(home, ".config/brain/token")
    await writeFile(f, "filetok\n")
    await chmod(f, 0o644)
    await expect(resolveToken({ env: {}, platform: "linux", home, keychain: noKeychain })).rejects.toThrow(/0600|permissions/)
  })
  test("nothing configured -> undefined", async () => {
    expect(await resolveToken({ env: {}, platform: "linux", home: "/definitely/not/here", keychain: noKeychain })).toBeUndefined()
  })
})

describe("createPreloader", () => {
  function setup(over: Partial<Parameters<typeof createPreloader>[0]> = {}) {
    let loads = 0
    const logs: string[] = []
    let now = 1_000
    const p = createPreloader({
      load: async () => {
        loads++
        return entries
      },
      sessionInfo: async () => ({}),
      log: (m) => logs.push(m),
      now: () => now,
      backoffMs: 60_000,
      maxSessions: 2,
      maxChars: 30_000,
      ...over,
    })
    return { p, logs, loads: () => loads, tick: (ms: number) => (now += ms) }
  }

  test("injects for the assistant agent and caches per session", async () => {
    const s = setup()
    const a = await s.p.forSession("ses_1", "assistant")
    const b = await s.p.forSession("ses_1", "assistant")
    expect(a).toContain(LABEL)
    expect(b).toBe(a)
    expect(s.loads()).toBe(1)
  })
  test("other agents get nothing and trigger no fetch", async () => {
    const s = setup()
    expect(await s.p.forSession("ses_1", "build")).toBeUndefined()
    expect(s.loads()).toBe(0)
  })
  test("subagent sessions get nothing", async () => {
    const s = setup({ sessionInfo: async () => ({ parentID: "ses_parent" }) })
    expect(await s.p.forSession("ses_child", "assistant")).toBeUndefined()
    expect(s.loads()).toBe(0)
  })
  test("concurrent first requests share one fetch", async () => {
    const s = setup()
    await Promise.all([s.p.forSession("ses_1", "assistant"), s.p.forSession("ses_1", "assistant")])
    expect(s.loads()).toBe(1)
  })
  test("failure: no injection, one log line, backoff, then retry", async () => {
    let fail = true
    let loads = 0
    const s = setup({
      load: async () => {
        loads++
        if (fail) throw new Error("HTTP 401")
        return entries
      },
    })
    expect(await s.p.forSession("ses_1", "assistant")).toBeUndefined()
    expect(await s.p.forSession("ses_1", "assistant")).toBeUndefined()
    expect(loads).toBe(1)
    expect(s.logs.length).toBe(1)
    expect(s.logs[0]).toContain("401")
    fail = false
    s.tick(60_001)
    expect(await s.p.forSession("ses_1", "assistant")).toContain(LABEL)
    expect(loads).toBe(2)
  })
  test("no token configured is a quiet failure (logged once, no throw)", async () => {
    const s = setup({ load: async () => undefined })
    expect(await s.p.forSession("ses_1", "assistant")).toBeUndefined()
    expect(s.logs.length).toBe(1)
    expect(s.logs[0]).toMatch(/no Brain token/i)
  })
  test("session lookup failure does not block injection", async () => {
    const s = setup({ sessionInfo: async () => { throw new Error("boom") } })
    expect(await s.p.forSession("ses_1", "assistant")).toContain(LABEL)
  })
  test("a hanging subagent check hits the overall deadline: no injection, hook returns, one log, backoff", async () => {
    let loads = 0
    const s = setup({
      deadlineMs: 100,
      sessionInfo: () => new Promise<never>(() => {}),
      load: async () => (loads++, entries),
    })
    const t0 = Date.now()
    expect(await s.p.forSession("ses_1", "assistant")).toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(400)
    expect(s.logs.length).toBe(1)
    expect(s.logs[0]).toMatch(/timed out/)
    expect(await s.p.forSession("ses_1", "assistant")).toBeUndefined() // backoff: no second attempt
    expect(s.logs.length).toBe(1)
    expect(loads).toBe(0)
  })
  test("a slow subagent check inside the deadline still lets the entries in", async () => {
    const s = setup({ deadlineMs: 300, sessionInfo: () => new Promise<never>((_, rej) => setTimeout(() => rej(new Error("slow")), 50)) })
    expect(await s.p.forSession("ses_1", "assistant")).toContain(LABEL)
  })
  test("the token lookup counts inside the deadline and is aborted when it passes", async () => {
    let keychainSignal: AbortSignal | undefined
    const s = setup({
      deadlineMs: 100,
      load: async (signal) => {
        const token = await resolveToken({
          env: {},
          platform: "darwin",
          home: "/nope",
          signal,
          keychain: (sig) => {
            keychainSignal = sig
            return new Promise((resolve) => setTimeout(() => resolve("kc"), 1000))
          },
        })
        return token ? entries : undefined
      },
    })
    const t0 = Date.now()
    expect(await s.p.forSession("ses_1", "assistant")).toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(400)
    expect(s.logs[0]).toMatch(/timed out/)
    expect(keychainSignal?.aborted).toBe(true)
  })
  test("the per-session cache is bounded", async () => {
    const s = setup()
    await s.p.forSession("s1", "assistant")
    await s.p.forSession("s2", "assistant")
    await s.p.forSession("s3", "assistant")
    expect(s.p.size()).toBe(2)
    await s.p.forSession("s1", "assistant") // evicted -> refetched
    expect(s.loads()).toBe(4)
  })
})

describe("keychainToken", () => {
  test("an aborted signal kills the lookup and yields undefined", async () => {
    const { keychainToken } = await import("../src/core.ts")
    const c = new AbortController()
    c.abort()
    const t0 = Date.now()
    expect(await keychainToken("brain-token-test-nonexistent", c.signal)).toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(500)
  })
})

