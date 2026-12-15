import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { scanHistory, scanRepo, scanText } from "../scripts/check-publish-safety.ts"

const ROOT = join(import.meta.dir, "..")

describe("publish safety", () => {
  test("every tracked file, in every commit, has no findings", async () => {
    const findings = await scanHistory(ROOT)
    expect(findings.map((f) => `${f.commit} ${f.file}:${f.line} ${f.rule}`)).toEqual([])
  })
  test("the shipped files have no findings", async () => {
    const findings = await scanRepo(ROOT)
    expect(findings.map((f) => `${f.file}:${f.line} ${f.rule}`)).toEqual([])
  })
  // Fixtures are assembled at runtime so this file itself contains no IP, address or owner name.
  const ip = ["10", "0", "0", "1"].join(".")
  const owner = "Hu" + "y"
  const scope = "hu" + "ynle"
  test("flags IPs, user@host, private names and entry-ID-shaped tokens in prompt/templates", () => {
    const hits = (text: string, scope: "prompt" | "source" = "prompt", deny: string[] = []) =>
      scanText(text, { file: "x.md", scope, deny }).map((f) => f.rule)
    expect(hits(`connect to ${ip}`)).toContain("ipv4")
    expect(hits(["ssh admin", "box.lan"].join("@"))).toContain("user-at-host")
    expect(hits(`ask ${owner} first`)).toContain("owner-name")
    expect(hits(`see ${scope}/some-repo`)).toContain("owner-name")
    expect(hits("entry [[ab12cd34]] here")).toContain("entry-id")
    expect(hits("on host secretbox", "prompt", ["secretbox"])).toContain("denylist")
    expect(hits("plain words only, version 2.0 and utf8")).toEqual([])
    expect(hits("const x = 'ab12cd34'", "source")).toEqual([]) // entry-ID rule is for prompt/templates only
    expect(scanText(`{ "package": "@${scope}/assistant" }`, { file: "README.md", scope: "source", deny: [] })).toEqual([])
    expect(scanText(`see ${scope}/some-repo`, { file: "README.md", scope: "source", deny: [] }).map((f) => f.rule)).toContain("owner-name")
    // Workflows may name the package and its own repository (trusted publishing is tied to them), nothing else.
    const wf = ".github/workflows/release.yml"
    expect(scanText(`# publishes @${scope}/assistant from ${scope}/assistant-agent`, { file: wf, scope: "source", deny: [] })).toEqual([])
    expect(scanText(`# see ${scope}/some-repo`, { file: wf, scope: "source", deny: [] }).map((f) => f.rule)).toContain("owner-name")
    expect(scanText(`see ${scope}/assistant-agent`, { file: "src/x.ts", scope: "source", deny: [] }).map((f) => f.rule)).toContain("owner-name")
  })
})
