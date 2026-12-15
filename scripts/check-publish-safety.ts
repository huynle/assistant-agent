#!/usr/bin/env bun
/**
 * Fails when the files this package publishes contain private details: IP addresses, user@host addresses, the
 * owner's names, Brain entry IDs in the prompt or templates, or any word from a local, uncommitted denylist
 * (`.publish-denylist`, one word per line: your machine names, hosts, device paths).
 * Run: bun scripts/check-publish-safety.ts             (the files npm publishes)
 *      bun scripts/check-publish-safety.ts --history   (every tracked file in every commit: the public repo)
 */
import { execFileSync } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"

export interface Finding {
  file: string
  line: number
  rule: string
  text: string
}

/** package.json legitimately names the author, the npm scope and the repository; it gets only the other rules. */
const METADATA = "package.json"
/** The package's own install name may appear in the README's install snippet; nothing else of the owner's. */
// Assembled at runtime so this file does not trip its own rule.
const OWNER = "hu" + "ynle"
const PACKAGE_NAME = new RegExp(`@${OWNER}/assistant\\b`, "g")
/** Workflows may also name the repository itself (npm trusted publishing is bound to it). */
const REPO_NAME = new RegExp(`\\b${OWNER}/assistant-agent\\b`, "g")
const isWorkflow = (file: string) => file.startsWith(".github/workflows/")
const OWNER_RULE = new RegExp(`${OWNER}|\\bhu${"y"}\\b`, "i")

/** Words that are not entry IDs although they are 8 lowercase alphanumerics with a digit. */
const NOT_IDS = new Set(["utf8mb4", "sha256", "base64", "x86_64", "ipv4", "oauth2", "http2", "html5", "es2022", "2fa"])

export function scanText(text: string, opts: { file: string; scope: "prompt" | "source"; deny: string[] }): Finding[] {
  const out: Finding[] = []
  const lines = text.split(/\r?\n/)
  lines.forEach((raw, i) => {
    const line =
      opts.file === "README.md" ? raw.replace(PACKAGE_NAME, "")
      : isWorkflow(opts.file) ? raw.replace(PACKAGE_NAME, "").replace(REPO_NAME, "")
      : raw
    const hit = (rule: string) => out.push({ file: opts.file, line: i + 1, rule, text: raw.trim().slice(0, 120) })
    if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(line)) hit("ipv4")
    if (/\b[a-z0-9._-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/i.test(line)) hit("user-at-host")
    if (opts.file !== METADATA && OWNER_RULE.test(line)) hit("owner-name")
    if (opts.scope === "prompt") {
      for (const m of line.matchAll(/(?<![\w/.-])([a-z0-9]{8})(?![\w/.-])/g)) {
        const w = m[1]
        if (/\d/.test(w) && /[a-z]/.test(w) && !NOT_IDS.has(w)) {
          hit("entry-id")
          break
        }
      }
    }
    for (const d of opts.deny) if (d && line.toLowerCase().includes(d.toLowerCase())) hit("denylist")
  })
  return out
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...(await walk(p)))
    else out.push(p)
  }
  return out
}

async function denylist(root: string) {
  return (await readFile(join(root, ".publish-denylist"), "utf8").catch(() => ""))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
}

const scopeOf = (rel: string) => (rel.startsWith("prompt/") || rel.startsWith("templates/") ? "prompt" : "source")
const BINARY = /\.(lockb|png|jpe?g|gif|ico|woff2?)$/

/** Every tracked file of every commit reachable from any ref (what a public repo exposes). */
export async function scanHistory(root: string): Promise<(Finding & { commit: string })[]> {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 << 20 })
  const deny = await denylist(root)
  const out: (Finding & { commit: string })[] = []
  const seen = new Set<string>()
  for (const commit of git("rev-list", "--all").split("\n").filter(Boolean)) {
    const message = git("log", "-1", "--format=%B", commit)
    for (const f of scanText(message, { file: "(commit message)", scope: "source", deny })) out.push({ ...f, commit: commit.slice(0, 7) })
    for (const line of git("ls-tree", "-r", commit).split("\n").filter(Boolean)) {
      const [meta, rel] = line.split("\t")
      const blob = meta.split(" ")[2]
      if (seen.has(`${blob}:${rel}`) || rel === "LICENSE" || rel === "bun.lock" || BINARY.test(rel)) continue
      seen.add(`${blob}:${rel}`)
      const text = git("cat-file", "-p", blob)
      for (const f of scanText(text, { file: rel, scope: scopeOf(rel), deny })) out.push({ ...f, commit: commit.slice(0, 7) })
    }
  }
  return out
}

/** The published files (package.json "files" plus package.json). */
export async function scanRepo(root: string): Promise<Finding[]> {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { files?: string[] }
  const deny = await denylist(root)
  const files = new Set<string>([join(root, "package.json")])
  for (const f of pkg.files ?? []) {
    const p = join(root, f)
    const st = await readdir(p).then(() => "dir", () => "file")
    for (const x of st === "dir" ? await walk(p) : [p]) files.add(x)
  }
  const findings: Finding[] = []
  for (const f of files) {
    const rel = relative(root, f)
    if (rel === "LICENSE") continue // the copyright line names the author by design
    const text = await readFile(f, "utf8").catch(() => undefined)
    if (text === undefined) continue
    findings.push(...scanText(text, { file: rel, scope: scopeOf(rel), deny }))
  }
  return findings
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..")
  const history = process.argv.includes("--history")
  const findings: (Finding & { commit?: string })[] = history ? await scanHistory(root) : await scanRepo(root)
  for (const f of findings) console.error(`${f.commit ? f.commit + " " : ""}${f.file}:${f.line} [${f.rule}] ${f.text}`)
  const what = history ? "git history" : "published files"
  console.log(findings.length ? `publish safety (${what}): ${findings.length} finding(s)` : `publish safety (${what}): clean`)
  process.exit(findings.length ? 1 : 0)
}
