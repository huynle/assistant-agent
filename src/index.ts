/**
 * The assistant plugin: defines the `assistant` agent in code, preloads its persona's core Brain entries into the system
 * prompt, finds or creates the session record, offers guided setup when the Brain is empty, and (optionally)
 * registers the Brain's own MCP endpoint so the agent has Brain tools. One `brn_` token per machine powers all of it.
 * Options: src/options.ts; README.md.
 */
// Types only, as in other OpenCode plugins: Plugin.define returns its argument.
import type { Plugin } from "@opencode/plugin"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createPreloader, loadForSession, resolveToken, withBrain } from "./core.ts"
import { resolveOptions } from "./options.ts"
import { loadTemplates, render, setupCommandText, type Template } from "./setup.ts"

type Context = Parameters<Plugin.Plugin["setup"]>[0]

export const AGENT_ID = "assistant"
const ROOT = join(import.meta.dir, "..")
/** Read once at startup; bundled with the package. */
export const PROMPT = readFileSync(join(ROOT, "prompt", "assistant.md"), "utf8")

const log = (message: string) => console.error(message)

async function safely(what: string, run: () => Promise<unknown>) {
  try {
    await run()
  } catch (err) {
    log(`assistant-plugin: ${what} failed (${err instanceof Error ? err.message : String(err)})`)
  }
}

export default {
  id: "assistant-agent",
  async setup(ctx: Context) {
    const opts = resolveOptions(ctx.options ?? {})

    // The agent itself. `update` creates it when missing; a user's agents/assistant.md or config `agents` entry
    // is applied later (config plugins run after package plugins) and overrides the fields it sets.
    await ctx.agent.transform((editor) => {
      editor.update(AGENT_ID, (agent) => {
        agent.name = "Assistant" as typeof agent.name
        agent.description =
          "Primary day-to-day assistant and proactive partner backed by Brain: learns the user's profile and work style, connects Brain context, suggests daily improvements, does research and automation, and delegates specialist work"
        agent.mode = "all"
        agent.system = PROMPT
        agent.request.body.temperature = 0.2
        agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
      })
    })

    const templates: Template[] = await loadTemplates(join(ROOT, "templates"), opts.brain).catch((err) => {
      log(`assistant-plugin: templates not loaded (${err})`)
      return []
    })

    await safely("/assistant-setup command", () =>
      ctx.command.transform((editor) => {
        editor.add({
          name: "assistant-setup",
          description: `set up the assistant persona in Brain (project ${opts.brain.project}) from the standard templates`,
          execute: async (input) => {
            await ctx.session.prompt({
              sessionID: input.sessionID,
              text: setupCommandText(opts.brain, templates, input.prompt?.text ?? ""),
              delivery: input.delivery,
            } as never)
          },
        })
      }),
    )

    if (!opts.brainUrl) {
      log("assistant-plugin: no brainUrl (option or BRAIN_URL); Brain preload and tools are off")
      return
    }
    const brainUrl = opts.brainUrl

    if (opts.registerMcp) {
      await safely("Brain MCP registration", async () => {
        const token = await resolveToken({ signal: AbortSignal.timeout(2000) })
        if (!token) return log("assistant-plugin: no Brain token; Brain MCP server not registered")
        await ctx.mcp.transform((editor) => {
          if (editor.get(opts.mcpServer)) return // a server configured under this name wins
          editor.set(opts.mcpServer, {
            type: "remote",
            url: `${brainUrl}/mcp`,
            headers: { Authorization: `Bearer ${token}` },
            oauth: false,
          } as never)
        })
      })
    }

    const preloader = createPreloader({
      log,
      agent: AGENT_ID,
      deadlineMs: opts.timeoutMs,
      maxChars: opts.maxChars,
      load: async (signal, input) => {
        const token = await resolveToken({ signal })
        if (!token) return undefined
        return withBrain({ url: brainUrl, token, timeoutMs: opts.timeoutMs, log, signal }, (c) =>
          loadForSession(c, { ...input, ignoreHints: opts.recordIgnoreDirs, write: true }, {
            log,
            brain: opts.brain,
            templates,
            recordTimeoutMs: Math.max(500, opts.timeoutMs - 1000),
          }),
        )
      },
      render: templates.length ? (loaded) => render(loaded, { brain: opts.brain, templates, maxChars: opts.maxChars }) : undefined,
      sessionInfo: async (sessionID, signal) => {
        const info = await ctx.session.get({ sessionID }, { signal })
        return { parentID: info.parentID, directory: info.location?.directory, created: info.time?.created }
      },
    })

    await ctx.session.hook("context", async (event) => {
      try {
        const text = await preloader.forSession(event.sessionID, event.agent, event.messages as never)
        if (text) event.system.push({ type: "text", text })
      } catch (err) {
        log(`assistant-plugin: ${err instanceof Error ? err.message : String(err)}`)
      }
    })
  },
} satisfies Plugin.Plugin
