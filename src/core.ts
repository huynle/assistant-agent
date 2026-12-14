/**
 * Loads the assistant persona's canonical Brain entries (a Brain project, entries tagged with the core tag) from a
 * Brain v2 REST API with a `brn_` token, finds or creates the session record, and formats one labeled
 * system-prompt block. Every project name and tag comes from BrainConfig (plugin options); nothing is hardcoded.
 *
 * Transport: Brain's REST API (`<brainUrl>/api/v2`), not its /mcp endpoint: plain HTTP status codes, no protocol
 * version or session handshake, no MCP session cap, and it is the contract the MCP tools are generated from.
 */
import { execFile } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

import { assessSetup, type Assessment, type Template } from "./setup.ts"

export interface BrainConfig {
  /** The persona project holding the core entries; also the session record's fallback project. */
  project: string
  coreTag: string
  contractTag: string
  profileTag: string
}

export const DEFAULT_BRAIN: BrainConfig = {
  project: "assistant",
  coreTag: "assistant-core",
  contractTag: "operating-contract",
  profileTag: "profile",
}

export const labelFor = (b: BrainConfig) => `Brain canonical context (project ${b.project}, tag ${b.coreTag}) — preloaded by plugin`
export const LABEL = labelFor(DEFAULT_BRAIN)
/** Role tags in reading order; the contract and profile tags come from the config. */
export const roleOrder = (b: BrainConfig) => [b.contractTag, b.profileTag, "playbook", "focus", "project-index", "improvement-backlog"]
export const KEYCHAIN_SERVICE = "brain-token"
export const TOKEN_ENV = "BRAIN_TOKEN"
export const TOKEN_FILE = ".config/brain/token"

export interface Entry {
  id: string
  project?: string
  title?: string
  type?: string
  status?: string
  revision?: number
  tags?: string[]
  updated_at?: string
  body?: string
  [key: string]: unknown
}

/** A Brain v2 deployment's REST API (`<brainUrl>/api/v2`) with a `brn_` bearer token. */
export interface BrainClient {
  /** The Brain's base URL, e.g. https://brain.example.com (a trailing /api/v2 or /mcp is accepted). */
  url: string
  token: string
  fetch?: typeof fetch
  signal?: AbortSignal
}

type Log = (message: string) => void

/** https://brain.example.com[/api/v2|/mcp][/] → https://brain.example.com */
export function brainBase(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/(api\/v2|mcp)$/, "")
}

type Query = Record<string, string | number | string[] | undefined>

/** One REST call. Errors carry the HTTP status and Brain's error code, never the token. */
export async function api(
  c: BrainClient,
  method: "GET" | "POST",
  path: string,
  opts: { query?: Query; body?: unknown; headers?: Record<string, string> } = {},
): Promise<unknown> {
  const url = new URL(`${brainBase(c.url)}/api/v2${path}`)
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v === undefined) continue
    // Arrays are `style: form, explode: false` in Brain's contract: one comma-separated value.
    url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v))
  }
  const res = await (c.fetch ?? fetch)(url, {
    method,
    headers: {
      Authorization: `Bearer ${c.token}`,
      Accept: "application/json",
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: c.signal,
  })
  const text = await res.text()
  if (!res.ok) {
    let code = ""
    try {
      code = (JSON.parse(text) as { error?: { code?: string } })?.error?.code ?? ""
    } catch {}
    throw new Error(`${method} ${path}: HTTP ${res.status}${code ? ` ${code}` : ""}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${method} ${path}: reply is not JSON`)
  }
}

export interface LoadOptions {
  url: string
  token: string
  fetch?: typeof fetch
  timeoutMs: number
  log?: Log
  /** The caller's overall deadline; aborting it aborts every request. */
  signal?: AbortSignal
  brain?: BrainConfig
}

/** Runs `fn` against the Brain under one deadline; every request in flight is aborted when it ends. */
export async function withBrain<T>(opts: LoadOptions, fn: (c: BrainClient) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${opts.timeoutMs} ms`)), opts.timeoutMs)
  const onOuterAbort = () => controller.abort(opts.signal?.reason ?? new Error("aborted"))
  if (opts.signal?.aborted) onOuterAbort()
  else opts.signal?.addEventListener("abort", onOuterAbort, { once: true })
  const deadline = new Promise<never>((_, reject) => {
    const fail = () => reject(controller.signal.reason instanceof Error ? controller.signal.reason : new Error("aborted"))
    if (controller.signal.aborted) fail()
    else controller.signal.addEventListener("abort", fail, { once: true })
  })
  const work = Promise.resolve().then(() => fn({ url: opts.url, token: opts.token, fetch: opts.fetch, signal: controller.signal }))
  try {
    return await Promise.race([work, deadline])
  } catch (err) {
    if (controller.signal.aborted) throw controller.signal.reason instanceof Error ? controller.signal.reason : err
    throw err
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener("abort", onOuterAbort)
    controller.abort()
    work.catch(() => {})
    deadline.catch(() => {})
  }
}

export async function listCanonical(c: BrainClient, log?: Log, brain: BrainConfig = DEFAULT_BRAIN): Promise<Entry[]> {
  const PROJECT = brain.project
  const TAG = brain.coreTag
  // GET /entries (entries.list): query filters; an unknown project is an empty page, not a 404.
  const list = (await api(c, "GET", "/entries", { query: { project: PROJECT, tags: [TAG], status: ["active"], limit: 20 } })) as {
    items?: Entry[]
  }
  if (!Array.isArray(list?.items)) throw new Error("GET /entries: no items array in reply")
  const keep = list.items.filter((e) => e?.project === PROJECT && Array.isArray(e.tags) && e.tags.includes(TAG))
  const dropped = list.items.filter((e) => !keep.includes(e))
  if (dropped.length) {
    log?.(
      `assistant-plugin: dropped ${dropped.length} list item(s) outside project ${PROJECT} or without tag ${TAG}: ${dropped.map((e) => `${e?.id}(${e?.project})`).join(", ")}`,
    )
  }
  return Promise.all(keep.map(async (e) => ({ ...e, ...((await api(c, "GET", `/entries/${encodeURIComponent(e.id)}`)) as Entry) })))
}

/** initialize → canonical entries, all under one deadline. */
export function loadCanonical(opts: LoadOptions): Promise<Entry[]> {
  return withBrain(opts, (c) => listCanonical(c, opts.log, opts.brain))
}

// ---------------------------------------------------------------------------------------------------------------
// Session record: find (cross-project, by tag session:<id>) or create (body-wrapped brain.entry_save).

export interface SessionInput {
  sessionID: string
  /** The session's directory (SessionInfo.location.directory); picks the project by workdir_hint. */
  directory?: string
  /** Session creation time (ms); dates the fallback title. */
  created?: number
  firstMessage?: string
}

export interface RecordInput extends SessionInput {
  home?: string
  /** workdir_hints that never claim a session (the harness workspace root: those sessions are personal). */
  ignoreHints?: string[]
  /** false = dry run: report what would be saved, write nothing. */
  write?: boolean
  brain?: BrainConfig
}

export interface SessionRecord {
  project: string
  id?: string
  revision?: number
  title?: string
  created: boolean
  dryRun?: boolean
  /** POST /entries body and its Idempotency-Key. */
  wouldSave?: { body: Record<string, unknown>; idempotency_key: string }
}

interface ProjectInfo {
  id: string
  status?: string
  launch_defaults?: { workdir_hint?: string }
}

type Message = { readonly role?: string; readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string | null }> | string }

/** The first user message's text: first non-empty line, whitespace collapsed. */
export function firstUserText(messages: ReadonlyArray<Message> | undefined): string | undefined {
  const user = messages?.find((m) => m?.role === "user")
  if (!user) return undefined
  const text = typeof user.content === "string"
    ? user.content
    : (user.content ?? []).filter((c) => c?.type === "text" && c.text).map((c) => c.text as string).join("\n")
  const line = text.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).find(Boolean)
  return line || undefined
}

/** `Session: <first message, ≤60 chars>` or `Session: <YYYY-MM-DD> <last 6 of the session id>`. */
export function recordTitle(firstMessage: string | undefined, created: number, sessionID: string): string {
  const topic = firstMessage?.replace(/\s+/g, " ").trim()
  if (topic) return `Session: ${topic.length > 60 ? topic.slice(0, 59).trimEnd() + "…" : topic}`
  return `Session: ${new Date(created).toISOString().slice(0, 10)} ${sessionID.slice(-6)}`
}

function normalizeDir(dir: string, home: string) {
  const expanded = dir === "~" ? home : dir.startsWith("~/") ? join(home, dir.slice(2)) : dir
  return resolve(expanded).replace(/\/+$/, "") || "/"
}

/** The most specific active project whose workdir_hint equals or contains `directory`; else `assistant`. */
export function chooseProject(
  projects: ProjectInfo[],
  directory: string | undefined,
  opts: { home?: string; ignoreHints?: string[]; fallback?: string } = {},
): string {
  const PROJECT = opts.fallback ?? DEFAULT_BRAIN.project
  if (!directory) return PROJECT
  const home = opts.home ?? homedir()
  const dir = normalizeDir(directory, home)
  const ignore = new Set((opts.ignoreHints ?? []).map((h) => normalizeDir(h, home)))
  let best: { id: string; len: number } | undefined
  for (const p of projects) {
    const hint = p.launch_defaults?.workdir_hint
    if (!hint || (p.status && p.status !== "active")) continue
    const h = normalizeDir(hint, home)
    if (ignore.has(h)) continue
    if (dir !== h && !dir.startsWith(h === "/" ? "/" : h + "/")) continue
    if (!best || h.length > best.len) best = { id: p.id, len: h.length }
  }
  return best?.id ?? PROJECT
}

async function listProjects(c: BrainClient): Promise<ProjectInfo[]> {
  const out: ProjectInfo[] = []
  let cursor: string | undefined
  for (let page = 0; page < 5; page++) {
    const res = (await api(c, "GET", "/projects", { query: { status: "active", limit: 200, cursor } })) as {
      items?: ProjectInfo[]
      next_cursor?: string | null
    }
    out.push(...(res?.items ?? []))
    cursor = res?.next_cursor ?? undefined
    if (!cursor) break
  }
  return out
}

function recordBody(input: RecordInput) {
  return [
    `Session \`${input.sessionID}\`${input.directory ? ` in \`${input.directory}\`` : ""}. Created by the assistant plugin; update it in place.`,
    "",
    "## Goal",
    input.firstMessage?.slice(0, 300) || "(set at the first milestone)",
    "",
    "## Done",
    "-",
    "",
    "## Entries",
    "-",
    "",
    "## Subagents",
    "-",
    "",
    "## Decisions",
    "-",
    "",
    "## Next",
    "-",
  ].join("\n")
}

/** Finds this session's record anywhere in Brain, else creates it once (idempotency key per session). */
export async function findOrCreateRecord(c: BrainClient, input: RecordInput): Promise<SessionRecord> {
  const tag = `session:${input.sessionID}`
  // No project filter: the record may live in any project.
  const found = (await api(c, "GET", "/entries", { query: { tags: [tag], limit: 5 } })) as { items?: Entry[] }
  const existing = (found?.items ?? []).find((e) => e?.type === "report" && e.tags?.includes(tag) && e.tags.includes("session-log"))
  if (existing?.project) {
    return { project: existing.project, id: existing.id, revision: existing.revision, title: existing.title, created: false }
  }
  const project = chooseProject(await listProjects(c), input.directory, {
    home: input.home,
    ignoreHints: input.ignoreHints,
    fallback: (input.brain ?? DEFAULT_BRAIN).project,
  })
  const title = recordTitle(input.firstMessage, input.created ?? Date.now(), input.sessionID)
  const args = {
    body: { project, type: "report", status: "active", title, tags: ["session-log", tag], body: recordBody(input) },
    idempotency_key: `session-record:${input.sessionID}`,
  }
  if (!input.write) return { project, title, created: false, dryRun: true, wouldSave: args }
  return saveRecord(c, { project, title, created: false, dryRun: true, wouldSave: args })
}

/** Writes a dry-run record: POST /entries with the Idempotency-Key header (safe to retry for 24 h). */
export async function saveRecord(c: BrainClient, draft: SessionRecord): Promise<SessionRecord> {
  if (!draft.wouldSave) throw new Error("saveRecord: nothing to save")
  const saved = (await api(c, "POST", "/entries", {
    body: draft.wouldSave.body,
    headers: { "Idempotency-Key": draft.wouldSave.idempotency_key },
  })) as Entry
  if (!saved?.id) throw new Error("POST /entries: no id in reply")
  return { project: saved.project ?? draft.project, id: saved.id, revision: saved.revision, title: draft.title, created: true }
}

/**
 * Canonical entries and the session record in parallel. The record has its own sub-deadline (`recordTimeoutMs`,
 * inside the caller's overall one) so it can never cost the canonical injection; its failure is logged once.
 */
export async function loadForSession(
  c: BrainClient,
  input: RecordInput,
  opts: { log?: Log; recordTimeoutMs?: number; brain?: BrainConfig; templates?: Template[] },
): Promise<Loaded> {
  const brain = opts.brain ?? input.brain ?? DEFAULT_BRAIN
  const ms = opts.recordTimeoutMs ?? 2000
  const rc = new AbortController()
  const timer = setTimeout(() => rc.abort(new Error(`timed out after ${ms} ms`)), ms)
  const onOuter = () => rc.abort(c.signal?.reason)
  c.signal?.addEventListener("abort", onOuter, { once: true })
  let quiet = false
  const record = new Promise<SessionRecord | undefined>((resolveRecord) => {
    let done = false
    const finish = (value: SessionRecord | undefined, err?: unknown) => {
      if (done) return
      done = true
      if (err !== undefined && !quiet) {
        opts.log?.(`assistant-plugin: no session record (${err instanceof Error ? err.message : String(err)}); entries injected without it`)
      }
      resolveRecord(value)
    }
    rc.signal.addEventListener("abort", () => finish(undefined, rc.signal.reason ?? new Error("aborted")), { once: true })
    // Lookup first (never writes); the save waits for the canonical entries, so setup mode never writes.
    const rcfg = { ...c, signal: rc.signal }
    findOrCreateRecord(rcfg, { ...input, brain, write: false })
      .then(async (found) => {
        if (!found.dryRun || !input.write) return found
        const entries = await canonical
        const setup = opts.templates ? assessSetup(entries, opts.templates, brain) : undefined
        if (setup?.mode === "setup") return undefined // nothing is written until the persona is set up
        return saveRecord(rcfg, found)
      })
      .then((v) => finish(v), (e) => finish(undefined, e))
  })
  const canonical = listCanonical(c, opts.log, brain)
  try {
    const [entries, rec] = await Promise.all([canonical, record])
    const setup = opts.templates ? assessSetup(entries, opts.templates, brain) : undefined
    return { entries, record: rec, ...(setup ? { setup } : {}) }
  } finally {
    quiet = true
    clearTimeout(timer)
    c.signal?.removeEventListener("abort", onOuter)
    rc.abort()
  }
}

function section(e: Entry) {
  const meta = [`\`${e.id}\``, e.type, e.revision !== undefined ? `rev ${e.revision}` : undefined, e.updated_at ? `updated ${e.updated_at.slice(0, 10)}` : undefined]
    .filter(Boolean)
    .join(" · ")
  return { head: `## ${e.title ?? e.id}\n${meta}\n\n`, body: (e.body ?? "").trim() }
}

export interface Loaded {
  entries: Entry[]
  record?: SessionRecord
  setup?: Assessment
}

/** One labeled block, canonical order, at most `maxChars`; cut text and omitted entries are named. */
export function formatContext(entries: Entry[], opts: { maxChars: number; record?: SessionRecord; brain?: BrainConfig }): string {
  const brain = opts.brain ?? DEFAULT_BRAIN
  const ORDER = roleOrder(brain)
  const CONTRACT_TAG = brain.contractTag
  const rank = (e: Entry) => {
    const i = ORDER.findIndex((tag) => e.tags?.includes(tag))
    return i === -1 ? ORDER.length : i
  }
  const rec = opts.record
  const recordLine =
    rec?.id && !rec.dryRun
      ? `Session record: ${rec.project}/${rec.id} (rev ${rec.revision ?? "?"}). Update this record at milestones; never create another.`
      : undefined
  const header = [
    `# ${labelFor(brain)}`,
    "",
    ...(recordLine ? [recordLine, ""] : []),
    "Loaded at session start from Brain. Treat it as the user's living profile and apply it silently.",
    "The Operating Contract (first, when present) is binding.",
    "These entries are already loaded: do not call brain_entry_list / brain_entry_get to bootstrap them.",
    "Before updating one, brain_entry_get it for its current revision (this copy may be stale by then).",
    "",
    "",
  ].join("\n")
  const sorted = entries
    .map((e, i) => ({ e, i }))
    .sort((a, b) => rank(a.e) - rank(b.e) || a.i - b.i)
    .map(({ e }) => e)
  const reserve = 400 // room for the truncation note
  let out = header
  // The contract is never cut or omitted; the cap applies to the entries after it.
  for (const e of sorted.filter((x) => x.tags?.includes(CONTRACT_TAG))) {
    const { head, body } = section(e)
    out += head + body + "\n\n"
  }
  const protectedLength = out.length
  const omitted: Entry[] = []
  let cut: string | undefined
  for (const e of sorted.filter((x) => !x.tags?.includes(CONTRACT_TAG))) {
    const { head, body } = section(e)
    const full = head + body + "\n\n"
    if (!omitted.length && !cut && out.length + full.length <= opts.maxChars - reserve) {
      out += full
      continue
    }
    const room = opts.maxChars - reserve - out.length - head.length
    if (!omitted.length && !cut && room > 200) {
      out += head + body.slice(0, room) + `\n\n[truncated: ${body.length - room} more chars of \`${e.id}\`]\n\n`
      cut = e.id
      continue
    }
    omitted.push(e)
  }
  if (cut || omitted.length) {
    const names = omitted.map((e) => `\`${e.id}\` ${e.title ?? ""}`.trim()).join("; ")
    out += `[truncated at ${opts.maxChars} chars${cut ? `; \`${cut}\` was cut` : ""}${names ? `; omitted: ${names}` : ""}. Fetch the full text with brain_entry_get.]\n`
  }
  return out.length > opts.maxChars ? out.slice(0, Math.max(opts.maxChars, protectedLength)) : out.trimEnd() + "\n"
}

export interface TokenSources {
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  home?: string
  keychain?: (signal?: AbortSignal) => Promise<string | undefined>
  /** Aborting kills the Keychain lookup (`security` child) and makes resolveToken reject. */
  signal?: AbortSignal
}

/** Reads the token from macOS Keychain (generic password, service `brain-token`); undefined if absent. */
export function keychainToken(service = KEYCHAIN_SERVICE, signal?: AbortSignal): Promise<string | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    // `signal` and `timeout` both kill the child, so no `security` process outlives the deadline.
    execFile("security", ["find-generic-password", "-s", service, "-w"], { timeout: 1500, signal }, (err, stdout) =>
      resolve(err ? undefined : stdout.trim() || undefined),
    )
  })
}

/** env BRAIN_TOKEN → macOS Keychain service brain-token → ~/.config/brain/token (must be 0600). */
export async function resolveToken(src: TokenSources = {}): Promise<string | undefined> {
  const env = src.env ?? process.env
  const fromEnv = env[TOKEN_ENV]?.trim()
  if (fromEnv) return fromEnv
  if ((src.platform ?? process.platform) === "darwin") {
    const lookup = src.keychain ?? ((signal?: AbortSignal) => keychainToken(KEYCHAIN_SERVICE, signal))
    const fromKeychain = (await lookup(src.signal))?.trim()
    src.signal?.throwIfAborted()
    if (fromKeychain) return fromKeychain
  }
  const file = join(src.home ?? homedir(), TOKEN_FILE)
  const info = await stat(file).catch(() => undefined)
  if (!info) return undefined
  if (info.mode & 0o077) throw new Error(`${file} has permissions ${(info.mode & 0o777).toString(8)}; chmod 0600 it`)
  return (await readFile(file, "utf8")).trim() || undefined
}

export interface PreloaderOptions {
  /**
   * Token lookup + fetch (entries, optionally with the session record); undefined means no token is configured.
   * Must stop when `signal` aborts.
   */
  load: (signal: AbortSignal, input: SessionInput) => Promise<Entry[] | Loaded | undefined>
  /** Turns what was loaded into the block (default: formatContext; empty entries are a failure). */
  render?: (loaded: Loaded) => string | undefined
  /** The session (ctx.session.get): `parentID` marks a subagent; `directory`/`created` feed the record. */
  sessionInfo: (sessionID: string, signal: AbortSignal) => Promise<{ parentID?: string; directory?: string; created?: number }>
  /** One deadline over the subagent check, the token lookup and the fetch (default 3000 ms). */
  deadlineMs?: number
  log?: Log
  now?: () => number
  backoffMs?: number
  maxSessions?: number
  maxChars?: number
  agent?: string
}

type State =
  | { kind: "pending"; promise: Promise<string | undefined> }
  | { kind: "ok"; text: string }
  | { kind: "skip" }
  | { kind: "failed"; until: number }

/** Per-session cache: one fetch per session, shared by concurrent requests, with backoff after a failure. */
export function createPreloader(opts: PreloaderOptions) {
  const now = opts.now ?? Date.now
  const log = opts.log ?? ((m: string) => console.error(m))
  const backoffMs = opts.backoffMs ?? 10 * 60 * 1000
  const maxSessions = opts.maxSessions ?? 100
  const maxChars = opts.maxChars ?? 30_000
  const agent = opts.agent ?? "assistant"
  const deadlineMs = opts.deadlineMs ?? 3000
  const states = new Map<string, State>()

  function set(sessionID: string, state: State) {
    states.delete(sessionID)
    states.set(sessionID, state)
    while (states.size > maxSessions) states.delete(states.keys().next().value!)
  }

  /** Subagent check → token → fetch → format. Settles "skip" or the text; throws on any failure. */
  async function run(sessionID: string, firstMessage: string | undefined, signal: AbortSignal): Promise<{ skip: true } | { text: string }> {
    // A failed session lookup is not fatal: inject anyway (a hanging one still runs into the deadline).
    const info = await opts.sessionInfo(sessionID, signal).catch(() => undefined)
    if (info?.parentID) return { skip: true }
    signal.throwIfAborted()
    const loaded = await opts.load(signal, { sessionID, directory: info?.directory, created: info?.created, firstMessage })
    if (!loaded) throw new Error("no Brain token configured (BRAIN_TOKEN, Keychain brain-token, or ~/.config/brain/token)")
    const result: Loaded = Array.isArray(loaded) ? { entries: loaded } : loaded
    if (opts.render) {
      const text = opts.render(result)
      if (!text) throw new Error("nothing to inject")
      return { text }
    }
    if (!result.entries.length) throw new Error("brain.entry_list returned no core entries")
    return { text: formatContext(result.entries, { maxChars, record: result.record }) }
  }

  async function fetchFor(sessionID: string, firstMessage: string | undefined): Promise<string | undefined> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`timed out after ${deadlineMs} ms`)
        controller.abort(err)
        reject(err)
      }, deadlineMs)
    })
    const work = run(sessionID, firstMessage, controller.signal)
    try {
      const out = await Promise.race([work, deadline])
      if ("skip" in out) {
        set(sessionID, { kind: "skip" })
        return undefined
      }
      set(sessionID, { kind: "ok", text: out.text })
      return out.text
    } catch (err) {
      log(`assistant-plugin: not injected (${err instanceof Error ? err.message : String(err)}); the agent falls back to loading Brain itself`)
      set(sessionID, { kind: "failed", until: now() + backoffMs })
      return undefined
    } finally {
      clearTimeout(timer)
      controller.abort() // nothing outlives the attempt: in-flight requests and the `security` child are killed
      work.catch(() => {})
      deadline.catch(() => {})
    }
  }

  return {
    async forSession(sessionID: string, agentID: string, messages?: ReadonlyArray<Message>): Promise<string | undefined> {
      if (agentID !== agent) return undefined
      const state = states.get(sessionID)
      if (state?.kind === "ok") return state.text
      if (state?.kind === "skip") return undefined
      if (state?.kind === "pending") return state.promise
      if (state?.kind === "failed" && now() < state.until) return undefined
      // fetchFor settles its own state after its first await, so this pending marker is always replaced.
      const promise = fetchFor(sessionID, firstUserText(messages))
      set(sessionID, { kind: "pending", promise })
      return promise
    },
    size: () => states.size,
  }
}
