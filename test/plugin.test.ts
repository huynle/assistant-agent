import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import plugin from "../src/index.ts"
import { resolveOptions } from "../src/options.ts"

function fakeContext(options: Record<string, unknown> = {}) {
  const agents = new Map<string, any>()
  const commands: any[] = []
  const hooks: Record<string, Function> = {}
  const prompts: any[] = []
  const servers = new Map<string, any>(Object.entries((options as any).__servers ?? {}))
  const editor = {
    list: () => [...agents.values()],
    get: (id: string) => agents.get(id),
    default: () => {},
    remove: (id: string) => agents.delete(id),
    update: (id: string, fn: (a: any) => void) => {
      const a = agents.get(id) ?? { id, name: id, request: { settings: {}, headers: {}, body: {} }, mode: "primary", hidden: false, permissions: [] }
      agents.set(id, a)
      fn(a)
    },
  }
  const { __servers: _s, ...opts } = options as any
  const ctx: any = {
    options: opts,
    agent: { transform: async (fn: any) => (fn(editor), { dispose: async () => {} }) },
    mcp: { transform: async (fn: any) => (fn({ get: (n: string) => servers.get(n), set: (n: string, c: any) => servers.set(n, c), list: () => [...servers] }), { dispose: async () => {} }) },
    command: { transform: async (fn: any) => (fn({ add: (c: any) => commands.push(c) }), { dispose: async () => {} }) },
    session: {
      hook: async (name: string, fn: Function) => ((hooks[name] = fn), { dispose: async () => {} }),
      get: async () => ({ id: "s", location: { directory: "/tmp" }, time: { created: 0 } }),
      prompt: async (input: any) => prompts.push(input),
    },
  }
  return { ctx, agents, commands, hooks, prompts, servers }
}

describe("resolveOptions", () => {
  test("options win over env, env over defaults; brainUrl is required and normalized", () => {
    const env = { BRAIN_URL: "https://env.example/api/v2/", ASSISTANT_PROJECT: "env-proj" }
    expect(resolveOptions({ project: "opt-proj" }, env)).toMatchObject({ brainUrl: "https://env.example", brain: { project: "opt-proj" } })
    expect(resolveOptions({}, env).brain.project).toBe("env-proj")
    const d = resolveOptions({}, {})
    expect(d.brainUrl).toBeUndefined()
    expect(d.registerMcp).toBe(true)
    expect(d.mcpServer).toBe("brain")
    expect(d.brain).toEqual({ project: "assistant", coreTag: "assistant-core", contractTag: "operating-contract", profileTag: "profile" })
    expect(resolveOptions({ coreTag: "c", registerMcp: false, recordIgnoreDirs: ["~/w"] }, {})).toMatchObject({ brain: { coreTag: "c" }, registerMcp: false, recordIgnoreDirs: ["~/w"] })
    expect(resolveOptions({}, { ASSISTANT_REGISTER_MCP: "false" }).registerMcp).toBe(false)
  })
})

describe("plugin setup", () => {
  test("defines the assistant agent in code with the bundled prompt", async () => {
    const f = fakeContext({ brainUrl: "https://brain.example" })
    await plugin.setup(f.ctx)
    const a = f.agents.get("assistant")
    expect(a).toBeDefined()
    expect(a.system).toBe(await readFile(join(import.meta.dir, "..", "prompt", "assistant.md"), "utf8"))
    expect(a.mode).toBe("all")
    expect(a.description).toMatch(/assistant/i)
    expect(a.permissions).toContainEqual({ action: "*", resource: "*", effect: "allow" })
    expect(a.request.body.temperature).toBe(0.2)
  })
  test("registers the context hook and the /assistant-setup command, which prompts the session", async () => {
    const f = fakeContext({ brainUrl: "https://brain.example", project: "persona-x" })
    await plugin.setup(f.ctx)
    expect(typeof f.hooks.context).toBe("function")
    const cmd = f.commands.find((c) => c.name === "assistant-setup")
    expect(cmd).toBeDefined()
    await cmd.execute({ sessionID: "ses_1", prompt: { text: "" }, delivery: "queue" })
    expect(f.prompts[0].sessionID).toBe("ses_1")
    expect(f.prompts[0].text).toContain('project "persona-x"')
  })
  test("registers Brain's /mcp with the bearer token unless disabled or already configured", async () => {
    process.env.BRAIN_TOKEN = "brn_test_token"
    try {
      const f = fakeContext({ brainUrl: "https://brain.example/" })
      await plugin.setup(f.ctx)
      expect(f.servers.get("brain")).toEqual({ type: "remote", url: "https://brain.example/mcp", headers: { Authorization: "Bearer brn_test_token" }, oauth: false })
      const off = fakeContext({ brainUrl: "https://brain.example", registerMcp: false })
      await plugin.setup(off.ctx)
      expect(off.servers.size).toBe(0)
      const mine = { type: "remote", url: "https://mine.example/mcp" }
      const kept = fakeContext({ brainUrl: "https://brain.example", __servers: { brain: mine } })
      await plugin.setup(kept.ctx)
      expect(kept.servers.get("brain")).toBe(mine)
      const named = fakeContext({ brainUrl: "https://brain.example", mcpServer: "brain-direct" })
      await plugin.setup(named.ctx)
      expect(named.servers.has("brain-direct")).toBe(true)
    } finally {
      delete process.env.BRAIN_TOKEN
    }
  })
  test("without a brainUrl: the agent and command exist, but no hook, no MCP server, nothing thrown", async () => {
    const f = fakeContext({})
    await plugin.setup(f.ctx)
    expect(f.agents.has("assistant")).toBe(true)
    expect(f.commands.some((c) => c.name === "assistant-setup")).toBe(true)
    expect(f.hooks.context).toBeUndefined()
    expect(f.servers.size).toBe(0)
  })
})
