/**
 * Setup mode: the bundled standard templates (templates/*.md), what a Brain is missing, and the blocks and command
 * text that let the agent set a persona up with the user. The plugin itself never writes setup entries.
 */
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { formatContext, labelFor, type BrainConfig, type Entry, type Loaded } from "./core.ts"

export interface Template {
  file: string
  title: string
  type: string
  /** The tag that identifies this entry's role (the contract and profile tags come from the config). */
  role: string
  tags: string[]
  body: string
}

export interface Assessment {
  /** setup: nothing usable yet (no entries, or no contract or profile); partial: some missing; ready: all there. */
  mode: "setup" | "partial" | "ready"
  missing: Template[]
  reason: string
}

function fill(text: string, brain: BrainConfig) {
  return text
    .replaceAll("{coreTag}", brain.coreTag)
    .replaceAll("{contractTag}", brain.contractTag)
    .replaceAll("{profileTag}", brain.profileTag)
    .replaceAll("{project}", brain.project)
}

/** Parses `---` front matter (title, type, role, tags as a comma list) and resolves the config placeholders. */
export function parseTemplate(file: string, raw: string, brain: BrainConfig): Template {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) throw new Error(`${file}: no front matter`)
  const meta: Record<string, string> = {}
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":")
    if (i > 0) meta[line.slice(0, i).trim()] = fill(line.slice(i + 1).trim(), brain)
  }
  if (!meta.title || !meta.type || !meta.role || !meta.tags) throw new Error(`${file}: needs title, type, role and tags`)
  return {
    file,
    title: meta.title,
    type: meta.type,
    role: meta.role,
    tags: meta.tags.split(",").map((t) => t.trim()).filter(Boolean),
    body: fill(m[2], brain).trim(),
  }
}

/** The templates in file-name order. */
export async function loadTemplates(dir: string, brain: BrainConfig): Promise<Template[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()
  return Promise.all(files.map(async (f) => parseTemplate(f, await readFile(join(dir, f), "utf8"), brain)))
}

/** Which core entries exist, by role tag. Without the contract or the profile the persona is not usable yet. */
export function assessSetup(entries: Entry[], templates: Template[], brain: BrainConfig): Assessment {
  const has = (role: string) => entries.some((e) => e.tags?.includes(role))
  const missing = templates.filter((t) => !has(t.role))
  if (!entries.length) return { mode: "setup", missing, reason: `project "${brain.project}" has no active entries tagged ${brain.coreTag}` }
  const essential = [brain.contractTag, brain.profileTag].filter((r) => !has(r))
  if (essential.length) return { mode: "setup", missing, reason: `no active ${essential.join(" or ")} entry in project "${brain.project}"` }
  if (missing.length) return { mode: "partial", missing, reason: `${missing.length} core entr${missing.length === 1 ? "y is" : "ies are"} missing` }
  return { mode: "ready", missing: [], reason: "complete" }
}

const describe = (t: Template) => `- ${t.title} (type ${t.type}, tags ${t.tags.join(", ")})`

export function setupBlock(brain: BrainConfig, a: Assessment): string {
  return [
    `# Assistant setup mode (project "${brain.project}", tag ${brain.coreTag}) — injected by plugin`,
    "",
    `This Brain is not set up for the assistant yet: ${a.reason}.`,
    "Missing core entries:",
    ...a.missing.map(describe),
    "",
    "Tell the user in one or two lines and offer to set it up now (they can also run /assistant-setup).",
    "Setting up means: interview the user, draft the missing entries from the standard templates, show the drafts,",
    "and create the project and entries only after the user confirms. Never create them on your own.",
    "Until then, help with the request as usual, without a profile.",
  ].join("\n")
}

/** The block for what was loaded: setup mode, the normal block plus a missing list, or the normal block. */
export function render(loaded: Loaded, opts: { brain: BrainConfig; templates: Template[]; maxChars: number }): string {
  const a = loaded.setup ?? assessSetup(loaded.entries, opts.templates, opts.brain)
  if (a.mode === "setup") {
    const rest = loaded.entries.length
      ? "\n\n" + formatContext(loaded.entries, { maxChars: opts.maxChars, brain: opts.brain })
      : ""
    return setupBlock(opts.brain, a) + rest
  }
  const text = formatContext(loaded.entries, { maxChars: opts.maxChars, record: loaded.record, brain: opts.brain })
  if (a.mode === "ready") return text
  return [
    text.trimEnd(),
    "",
    "## Missing core entries",
    ...a.missing.map(describe),
    "Offer once to create them from the standard templates (/assistant-setup); create them only after the user confirms.",
    "",
  ].join("\n")
}

/** The /assistant-setup prompt: the config, the procedure, and every template. */
export function setupCommandText(brain: BrainConfig, templates: Template[], extra = ""): string {
  return [
    `Set up this Brain for the assistant persona: project "${brain.project}", core tag \`${brain.coreTag}\`.`,
    `The block "${labelFor(brain)}" or the setup-mode block tells you what exists; otherwise list the project's active entries tagged \`${brain.coreTag}\` first.`,
    "",
    "Use the Brain tools you have (for example brain_entry_list, brain_entry_get, brain_entry_save, brain_project_create).",
    "",
    "1. Find which of the entries below are missing (match by their role tag, not by title).",
    "2. Interview the user with the questions in the User Profile template, a few at a time. Skip what you already know.",
    "3. Draft every missing entry from its template: replace each <placeholder>, drop rows that do not apply, keep it short.",
    "4. Show all drafts together and ask for changes.",
    `5. Only after the user confirms: create project "${brain.project}" if it does not exist, then save each entry with`,
    "   brain_entry_save: the title, type and tags exactly as listed, status active.",
    "6. Report the new entry IDs. They load automatically from the next session on.",
    "Never create or change anything before step 5.",
    ...(extra.trim() ? ["", `The user added: ${extra.trim()}`] : []),
    "",
    "## Templates",
    ...templates.flatMap((t) => ["", `### ${t.title}`, `type: ${t.type} · tags: ${t.tags.join(", ")}`, "", t.body]),
  ].join("\n")
}
