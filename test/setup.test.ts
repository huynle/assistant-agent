import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { DEFAULT_BRAIN, createPreloader, loadForSession, withBrain, type BrainConfig, type Entry } from "../src/core.ts"
import { BRAIN_URL, TOKEN, fakeBrain } from "./fake-brain.ts"
import { assessSetup, loadTemplates, render, setupCommandText } from "../src/setup.ts"

const TEMPLATES = join(import.meta.dir, "..", "templates")
const HOME = "/home/u"

const entry = (id: string, role: string, brain: BrainConfig = DEFAULT_BRAIN, title = role): Entry => ({
  id,
  project: brain.project,
  title,
  type: "pattern",
  revision: 1,
  tags: [brain.coreTag, role],
  body: `${role} body`,
})
const full = (b: BrainConfig = DEFAULT_BRAIN) => [
  entry("c0000001", b.contractTag, b, "Operating Contract"),
  entry("p0000001", b.profileTag, b, "User Profile"),
  entry("w0000001", "playbook", b, "Working Patterns"),
  entry("f0000001", "focus", b, "Active Focus"),
  entry("i0000001", "project-index", b, "Project Index"),
  entry("b0000001", "improvement-backlog", b, "Improvement Backlog"),
]

async function run(canonical: Entry[], brain: BrainConfig = DEFAULT_BRAIN) {
  const fake = fakeBrain({ entries: canonical })
  const templates = await loadTemplates(TEMPLATES, brain)
  const logs: string[] = []
  const p = createPreloader({
    log: (m) => logs.push(m),
    deadlineMs: 1500,
    agent: "assistant",
    sessionInfo: async () => ({ directory: `${HOME}/x`, created: Date.UTC(2026, 0, 2) }),
    load: (signal, input) =>
      withBrain({ url: BRAIN_URL, token: TOKEN, fetch: fake.fetch, timeoutMs: 1500, signal }, (c) =>
        loadForSession(c, { ...input, home: HOME, write: true }, { brain, templates, recordTimeoutMs: 500, log: (m) => logs.push(m) }),
      ),
    render: (loaded) => render(loaded, { brain, templates, maxChars: 30_000 }),
  })
  const text = await p.forSession("ses_1", "assistant", [{ role: "user", content: [{ type: "text", text: "hello" }] }])
  return { text: text ?? "", fake, logs }
}

describe("templates", () => {
  test("six standard templates with title, type, role and tags resolved from the config", async () => {
    const t = await loadTemplates(TEMPLATES, DEFAULT_BRAIN)
    expect(t.map((x) => x.role)).toEqual(["operating-contract", "profile", "playbook", "focus", "project-index", "improvement-backlog"])
    for (const x of t) {
      expect(x.title.length).toBeGreaterThan(3)
      expect(x.type).toMatch(/^(pattern|walkthrough|summary|idea)$/)
      expect(x.tags).toContain("assistant-core")
      expect(x.tags).toContain(x.role)
      expect(x.body).not.toContain("{")
    }
  })
  test("custom tags flow into the templates", async () => {
    const brain = { ...DEFAULT_BRAIN, coreTag: "my-core", contractTag: "rules", profileTag: "me" }
    const t = await loadTemplates(TEMPLATES, brain)
    expect(t[0].tags).toContain("rules")
    expect(t[1].role).toBe("me")
    expect(t.every((x) => x.tags.includes("my-core"))).toBe(true)
  })
})

describe("assessSetup", () => {
  test("empty → setup, all six missing; partial → lists exactly what is missing; full → ready", async () => {
    const t = await loadTemplates(TEMPLATES, DEFAULT_BRAIN)
    const empty = assessSetup([], t, DEFAULT_BRAIN)
    expect(empty.mode).toBe("setup")
    expect(empty.missing.length).toBe(6)
    const partial = assessSetup(full().slice(0, 3), t, DEFAULT_BRAIN)
    expect(partial.mode).toBe("partial")
    expect(partial.missing.map((m) => m.role)).toEqual(["focus", "project-index", "improvement-backlog"])
    expect(assessSetup(full(), t, DEFAULT_BRAIN).mode).toBe("ready")
    const noProfile = assessSetup(full().filter((e) => !e.tags!.includes("profile")), t, DEFAULT_BRAIN)
    expect(noProfile.mode).toBe("setup")
    expect(noProfile.missing.map((m) => m.role)).toEqual(["profile"])
  })
})

describe("end to end through a fake Brain", () => {
  test("empty Brain: setup block, no writes at all", async () => {
    const { text, fake } = await run([])
    expect(text).toMatch(/setup mode/i)
    expect(text).toContain("/assistant-setup")
    expect(text).not.toContain("Session record:")
    expect(fake.writes().length).toBe(0)
  })
  test("no contract: setup block naming only the contract, no writes", async () => {
    const { text, fake } = await run(full().slice(1))
    expect(text).toMatch(/setup mode/i)
    expect(text).toContain("Operating Contract")
    expect(text).not.toMatch(/Missing[^\n]*\n[^#]*Project Index/)
    expect(fake.writes().length).toBe(0)
  })
  test("partial Brain: normal block plus the exact missing entries; session record created", async () => {
    const { text, fake } = await run(full().slice(0, 4))
    expect(text).not.toMatch(/setup mode/i)
    expect(text).toContain("profile body")
    expect(text).toMatch(/Missing core entries/)
    expect(text).toContain("Project Index")
    expect(text).toContain("Improvement Backlog")
    expect(text).toContain("Session record: assistant/newrec01")
    expect(fake.writes().length).toBe(1)
  })
  test("full Brain: normal block, contract first, no setup text", async () => {
    const { text } = await run(full())
    expect(text).not.toMatch(/setup mode|Missing core entries/i)
    expect(text.indexOf("Operating Contract")).toBeLessThan(text.indexOf("User Profile"))
  })
  test("persona config: project and tags reach the list call; the record falls back to the persona project", async () => {
    const brain: BrainConfig = { project: "persona-x", coreTag: "px-core", contractTag: "px-contract", profileTag: "px-profile" }
    const { text, fake } = await run(full(brain), brain)
    expect(text).toContain("Session record: persona-x/newrec01")
    const list = fake.calls.find((c) => c.path === "/api/v2/entries" && c.query.project)!
    expect(list.query).toMatchObject({ project: "persona-x", tags: "px-core" })
    expect(text).toContain("persona-x")
  })
})

describe("setup command", () => {
  test("carries the config, every template, and the confirm-before-create rule", async () => {
    const t = await loadTemplates(TEMPLATES, DEFAULT_BRAIN)
    const text = setupCommandText(DEFAULT_BRAIN, t)
    expect(text).toContain('project "assistant"')
    for (const x of t) expect(text).toContain(x.title)
    expect(text).toMatch(/only after the user confirms/i)
    expect(text).toContain("brain_entry_save")
  })
})
