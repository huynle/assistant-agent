/**
 * Plugin options (`{ "package": "<this package>", "options": { ... } }` in opencode.jsonc) with env fallbacks.
 * Nothing about a particular Brain, user or persona is built in: `brainUrl` is required.
 */
import { DEFAULT_BRAIN, brainBase, type BrainConfig } from "./core.ts"

export interface ResolvedOptions {
  /** Brain v2 base URL (options.brainUrl, env BRAIN_URL). Without it the plugin stays inert. */
  brainUrl?: string
  brain: BrainConfig
  /** Register Brain's /mcp as an MCP server for the agent's own Brain tools (default true). */
  registerMcp: boolean
  /** Name of that MCP server (default "brain"); a server already configured under this name wins. */
  mcpServer: string
  /** Folders whose project hint never claims a session record (e.g. a workspace root). `~` is expanded. */
  recordIgnoreDirs: string[]
  /** Overall deadline for the preload, in ms (default 3000). */
  timeoutMs: number
  /** Cap on the injected block, in characters (default 30000). */
  maxChars: number
}

type Env = Record<string, string | undefined>

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined)
const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d)
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : typeof v === "string" ? !/^(0|false|no|off)$/i.test(v) : d)

export function resolveOptions(options: Record<string, unknown> = {}, env: Env = process.env): ResolvedOptions {
  const url = str(options.brainUrl) ?? str(env.BRAIN_URL)
  return {
    brainUrl: url ? brainBase(url) : undefined,
    brain: {
      project: str(options.project) ?? str(env.ASSISTANT_PROJECT) ?? DEFAULT_BRAIN.project,
      coreTag: str(options.coreTag) ?? DEFAULT_BRAIN.coreTag,
      contractTag: str(options.contractTag) ?? DEFAULT_BRAIN.contractTag,
      profileTag: str(options.profileTag) ?? DEFAULT_BRAIN.profileTag,
    },
    registerMcp: bool(options.registerMcp ?? env.ASSISTANT_REGISTER_MCP, true),
    mcpServer: str(options.mcpServer) ?? "brain",
    recordIgnoreDirs: Array.isArray(options.recordIgnoreDirs) ? options.recordIgnoreDirs.filter((d): d is string => typeof d === "string") : [],
    timeoutMs: num(options.timeoutMs, 3000),
    maxChars: num(options.maxChars, 30_000),
  }
}
