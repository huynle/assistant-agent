import { describe, expect, test } from "bun:test"
import {
  LABEL,
  chooseProject,
  createPreloader,
  findOrCreateRecord,
  firstUserText,
  formatContext,
  loadForSession,
  recordTitle,
  withBrain,
  type Entry,
} from "../src/core.ts"
import { BRAIN_URL, TOKEN, fakeBrain, type FakeOptions } from "./fake-brain.ts"

const HOME = "/home/u"

const canonical: Entry[] = [
  { id: "back0001", project: "assistant", title: "Improvement Backlog", type: "idea", revision: 1, tags: ["assistant-core", "improvement-backlog"], body: "backlog body" },
  { id: "prof0001", project: "assistant", title: "User Profile", type: "walkthrough", revision: 4, tags: ["assistant-core", "profile"], body: "profile body" },
  { id: "cont0001", project: "assistant", title: "Operating Contract", type: "pattern", revision: 2, tags: ["assistant-core", "operating-contract"], body: "contract body" },
]

const brainOf = (o: FakeOptions = {}) => fakeBrain({ entries: canonical, ...o })
const conn = (b: ReturnType<typeof fakeBrain>, timeoutMs = 2000) => ({ url: BRAIN_URL, token: TOKEN, fetch: b.fetch, timeoutMs })

describe("operating contract", () => {
  test("is placed first, before the profile, identified by tag", () => {
    const text = formatContext(canonical, { maxChars: 30_000 })
    expect(text.startsWith(`# ${LABEL}`)).toBe(true)
    const c = text.indexOf("Operating Contract")
    expect(c).toBeGreaterThan(0)
    expect(c).toBeLessThan(text.indexOf("User Profile"))
    expect(text.indexOf("User Profile")).toBeLessThan(text.indexOf("Improvement Backlog"))
  })
  test("is never truncated; the cap cuts the entries after it", () => {
    const big = canonical.map((e) => ({ ...e, body: (e.tags!.includes("operating-contract") ? "C" : "x").repeat(2500) + "END" }))
    const text = formatContext(big, { maxChars: 4000 })
    expect(text.length).toBeLessThanOrEqual(4000)
    expect(text).toContain("C".repeat(2500) + "END")
    expect(text).toMatch(/truncated/i)
  })
  test("arrives first through the fake Brain too", async () => {
    const b = brainOf()
    const out = await withBrain(conn(b), (c) => loadForSession(c, { sessionID: "ses_1", home: HOME, directory: `${HOME}/x` }, {}))
    const text = formatContext(out.entries, { maxChars: 30_000, record: out.record })
    expect(text.indexOf("cont0001")).toBeLessThan(text.indexOf("prof0001"))
  })
})

describe("helpers", () => {
  test("firstUserText takes the first user message's text, one line", () => {
    const msgs = [
      { role: "system", content: [{ type: "text", text: "sys" }] },
      { role: "user", content: [{ type: "text", text: "\n  Fix the   login bug\nplease" }] },
      { role: "user", content: [{ type: "text", text: "second" }] },
    ]
    expect(firstUserText(msgs)).toBe("Fix the login bug")
    expect(firstUserText([])).toBeUndefined()
  })
  test("recordTitle caps at 60 chars, falls back to date + short id", () => {
    const t = recordTitle("y".repeat(100), Date.UTC(2026, 11, 13), "ses_abcdef123456")
    expect(t.startsWith("Session: ")).toBe(true)
    expect(t.length - "Session: ".length).toBeLessThanOrEqual(60)
    expect(recordTitle(undefined, Date.UTC(2026, 11, 13), "ses_abcdef123456")).toBe("Session: 2026-12-13 123456")
  })
  test("chooseProject picks the most specific workdir_hint (with ~), else the fallback project", () => {
    const projects = [
      { id: "projects", launch_defaults: { workdir_hint: "~/projects" } },
      { id: "hub", launch_defaults: { workdir_hint: "~/projects/hub/" } },
      { id: "hubx", launch_defaults: { workdir_hint: `${HOME}/projects/hub-other` } },
      { id: "none", launch_defaults: {} },
    ]
    expect(chooseProject(projects, `${HOME}/projects/hub/src`, { home: HOME })).toBe("hub")
    expect(chooseProject(projects, `${HOME}/projects/hub`, { home: HOME })).toBe("hub")
    expect(chooseProject(projects, `${HOME}/projects/hub-otherx`, { home: HOME })).toBe("projects")
    expect(chooseProject(projects, `${HOME}/elsewhere`, { home: HOME })).toBe("assistant")
    expect(chooseProject(projects, `${HOME}/elsewhere`, { home: HOME, fallback: "persona-x" })).toBe("persona-x")
    expect(chooseProject(projects, undefined, { home: HOME })).toBe("assistant")
    expect(chooseProject(projects, `${HOME}/projects`, { home: HOME, ignoreHints: ["~/projects"] })).toBe("assistant")
  })
})

describe("findOrCreateRecord", () => {
  test("reuses an existing record (exact session tag, report, session-log), cross-project lookup, no write", async () => {
    const b = brainOf({
      records: [
        { id: "decoy001", project: "hub", type: "decision", tags: ["session:ses_1"], revision: 1 },
        { id: "rec00001", project: "hub", type: "report", tags: ["session-log", "session:ses_1"], revision: 3 },
      ],
    })
    const rec = await withBrain(conn(b), (c) => findOrCreateRecord(c, { sessionID: "ses_1", home: HOME, write: true }))
    expect(rec).toMatchObject({ project: "hub", id: "rec00001", revision: 3, created: false })
    expect(b.calls[0].query).toEqual({ tags: "session:ses_1", limit: "5" })
    expect(b.writes().length).toBe(0)
  })
  test("creates one with POST /entries, the Idempotency-Key header, and the project chosen by folder", async () => {
    const b = brainOf({
      projects: [
        { id: "projects", launch_defaults: { workdir_hint: "~/projects" } },
        { id: "a1" }, { id: "a2" }, // second page with pageSize 2
        { id: "hub", launch_defaults: { workdir_hint: "~/projects/hub" } },
      ],
      pageSize: 2,
    })
    const rec = await withBrain(conn(b), (c) =>
      findOrCreateRecord(c, { sessionID: "ses_1", directory: `${HOME}/projects/hub/src`, home: HOME, firstMessage: "Fix the login bug", write: true }),
    )
    expect(rec).toMatchObject({ project: "hub", id: "newrec01", revision: 1, created: true })
    const w = b.writes()
    expect(w.length).toBe(1)
    expect(w[0].method).toBe("POST")
    expect(w[0].path).toBe("/api/v2/entries")
    expect(w[0].headers.get("idempotency-key")).toBe("session-record:ses_1")
    expect(w[0].body).toMatchObject({ project: "hub", type: "report", status: "active", title: "Session: Fix the login bug", tags: ["session-log", "session:ses_1"] })
    expect(w[0].body.body).toContain("## Goal\nFix the login bug")
    for (const h of ["## Done", "## Entries", "## Subagents", "## Decisions", "## Next"]) expect(w[0].body.body).toContain(h)
    const pl = b.calls.filter((c) => c.path === "/api/v2/projects")
    expect(pl.length).toBe(2)
    expect(pl[0].query).toMatchObject({ status: "active", limit: "200" })
  })
  test("dry run reports what it would create and writes nothing", async () => {
    const b = brainOf()
    const rec = await withBrain(conn(b), (c) => findOrCreateRecord(c, { sessionID: "ses_9", home: HOME, write: false }))
    expect(rec).toMatchObject({ created: false, dryRun: true, project: "assistant" })
    expect(rec.wouldSave?.idempotency_key).toBe("session-record:ses_9")
    expect(b.writes().length).toBe(0)
  })
})

describe("preloader + session record", () => {
  function preloader(b: ReturnType<typeof fakeBrain>, over: Record<string, unknown> = {}) {
    const logs: string[] = []
    const p = createPreloader({
      log: (m) => logs.push(m),
      deadlineMs: 1500,
      sessionInfo: async () => ({ directory: `${HOME}/somewhere`, created: Date.UTC(2026, 11, 13) }),
      load: (signal, input) =>
        withBrain({ ...conn(b, 1500), signal }, (c) => loadForSession(c, { ...input, home: HOME, write: true }, { log: (m) => logs.push(m), recordTimeoutMs: 300 })),
      ...over,
    })
    return { p, logs }
  }
  const msgs = [{ role: "user", content: [{ type: "text", text: "Plan my week" }] }]

  test("injects the record line, creates once, and caches it", async () => {
    const b = brainOf()
    const { p } = preloader(b)
    const text = await p.forSession("ses_1", "assistant", msgs)
    expect(text).toContain("Session record: assistant/newrec01 (rev 1). Update this record at milestones; never create another.")
    expect(await p.forSession("ses_1", "assistant", msgs)).toBe(text)
    expect(b.writes().length).toBe(1)
    expect(b.writes()[0].body.title).toBe("Session: Plan my week")
  })
  test("a failed record still injects the canonical entries, with no record line and one log line", async () => {
    const b = brainOf({ saveError: true })
    const { p, logs } = preloader(b)
    const text = await p.forSession("ses_1", "assistant", msgs)
    expect(text).toContain(LABEL)
    expect(text).toContain("profile body")
    expect(text).not.toContain("Session record:")
    expect(logs.length).toBe(1)
    expect(logs[0]).toMatch(/session record/i)
  })
  test("a hanging record save hits its own sub-deadline; the entries still go in", async () => {
    const b = brainOf({ saveDelayMs: 5000 })
    const { p, logs } = preloader(b)
    const t0 = Date.now()
    const text = await p.forSession("ses_1", "assistant", msgs)
    expect(Date.now() - t0).toBeLessThan(1200)
    expect(text).toContain("profile body")
    expect(text).not.toContain("Session record:")
    expect(logs.length).toBe(1)
  })
  test("subagent sessions and other agents touch nothing", async () => {
    const b = brainOf()
    const { p } = preloader(b, { sessionInfo: async () => ({ parentID: "ses_parent" }) })
    expect(await p.forSession("ses_child", "assistant", msgs)).toBeUndefined()
    expect(await p.forSession("ses_other", "build", msgs)).toBeUndefined()
    expect(b.calls.length).toBe(0)
  })
})
