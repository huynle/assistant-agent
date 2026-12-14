#!/usr/bin/env bun
/**
 * Live check against a real Brain, with the same options and token lookup as the plugin. Prints only IDs, titles,
 * sizes and what would be written; never the token or entry bodies. Writes nothing unless --write.
 *
 *   BRAIN_URL=https://brain.example.com bun scripts/probe.ts [--project <p>] [--session <id>] [--dir <path>]
 *                                                              [--message "<first message>"] [--write]
 */
import { assessSetup, loadTemplates, render } from "../src/setup.ts"
import { findOrCreateRecord, listCanonical, resolveToken, withBrain } from "../src/core.ts"
import { resolveOptions } from "../src/options.ts"
import { join } from "node:path"

const argv = process.argv.slice(2)
const arg = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined)
const opts = resolveOptions({ ...(arg("--project") ? { project: arg("--project") } : {}), ...(arg("--url") ? { brainUrl: arg("--url") } : {}) })
if (!opts.brainUrl) {
  console.error("set BRAIN_URL (or --url)")
  process.exit(2)
}
const token = await resolveToken()
if (!token) {
  console.error("no Brain token: set BRAIN_TOKEN, Keychain service brain-token, or ~/.config/brain/token (0600)")
  process.exit(2)
}
const templates = await loadTemplates(join(import.meta.dir, "..", "templates"), opts.brain)
const t0 = Date.now()
const entries = await withBrain({ url: opts.brainUrl, token, timeoutMs: 5000 }, (c) => listCanonical(c, console.error, opts.brain))
const a = assessSetup(entries, templates, opts.brain)
const text = render({ entries, setup: a }, { brain: opts.brain, templates, maxChars: opts.maxChars })
console.log(`ok in ${Date.now() - t0} ms: project ${opts.brain.project}, ${entries.length} core entries, mode ${a.mode}, block ${text.length} chars`)
console.log(`block starts: ${text.split("\n")[0]}`)
for (const e of entries) console.log(`- ${e.id} ${e.title} [${(e.tags ?? []).filter((t) => t !== opts.brain.coreTag && t !== "keep").join(",")}]`)
if (a.missing.length) console.log(`missing: ${a.missing.map((m) => m.title).join(", ")}`)

const sessionID = arg("--session")
if (sessionID) {
  const rec = await withBrain({ url: opts.brainUrl, token, timeoutMs: 5000 }, async (c) => {
    const found = await findOrCreateRecord(c, { sessionID, directory: arg("--dir") ?? process.cwd(), firstMessage: arg("--message"), ignoreHints: opts.recordIgnoreDirs, brain: opts.brain, write: false })
    if (!found.dryRun || !argv.includes("--write")) return found
    if (a.mode === "setup") throw new Error("setup mode: the plugin would not write a record")
    const { saveRecord } = await import("../src/core.ts")
    return saveRecord(c, found)
  })
  if (rec.dryRun) console.log(`record: none found; WOULD create in ${rec.project}: "${rec.title}" (dry run, nothing written${a.mode === "setup" ? "; the plugin writes nothing in setup mode" : ""})`)
  else console.log(`record: ${rec.created ? "created" : "found"} ${rec.project}/${rec.id} (rev ${rec.revision})`)
}
