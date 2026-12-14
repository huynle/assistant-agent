import type { Entry } from "../src/core.ts"

export const BRAIN_URL = "https://brain.test"
export const TOKEN = "brn_" + "x".repeat(43)

export interface FakeOptions {
  entries?: Entry[]
  /** Returned by every non-session list, whatever the filters (to test the client-side filter). */
  listExtra?: Entry[]
  records?: Entry[]
  projects?: { id: string; status?: string; launch_defaults?: { workdir_hint?: string } }[]
  pageSize?: number
  status?: number
  badJson?: boolean
  delayMs?: number
  saveError?: boolean
  saveDelayMs?: number
}

export interface Call {
  method: string
  path: string
  query: Record<string, string>
  headers: Headers
  body?: any
}

const strip = ({ body: _b, ...rest }: Entry) => rest

function wait(ms: number, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(new DOMException("aborted", "AbortError"))))
  })
}

/** A fake Brain v2 REST API (`/api/v2`): entries list/get/create and projects list. */
export function fakeBrain(o: FakeOptions = {}) {
  const calls: Call[] = []
  const json = (status: number, payload: unknown) => Response.json(payload, { status })
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }
    calls.push(call)
    if (o.delayMs) await wait(o.delayMs, init?.signal)
    if (o.status) return json(o.status, { error: { code: "unauthenticated", message: "missing, invalid, expired or revoked credential" } })
    if (o.badJson) return new Response("<html>oops</html>", { status: 200 })
    const p = url.pathname.replace(/^\/api\/v2/, "")
    if (call.method === "GET" && p === "/entries") {
      const tags = (call.query.tags ?? "").split(",").filter(Boolean)
      if (tags[0]?.startsWith("session:")) {
        return json(200, { items: (o.records ?? []).filter((r) => tags.every((t) => r.tags?.includes(t))).map(strip), next_cursor: null })
      }
      const items = (o.entries ?? [])
        .filter((e) => (!call.query.project || e.project === call.query.project) && tags.every((t) => e.tags?.includes(t)))
        .concat(o.listExtra ?? [])
      return json(200, { items: items.map(strip), next_cursor: null })
    }
    if (call.method === "GET" && p.startsWith("/entries/")) {
      const id = decodeURIComponent(p.slice("/entries/".length))
      const e = [...(o.entries ?? []), ...(o.listExtra ?? [])].find((x) => x.id === id)
      return e ? json(200, e) : json(404, { error: { code: "not_found" } })
    }
    if (call.method === "GET" && p === "/projects") {
      const all = o.projects ?? []
      const size = o.pageSize ?? 200
      const start = call.query.cursor ? Number(call.query.cursor) : 0
      const next = start + size < all.length ? String(start + size) : null
      return json(200, { items: all.slice(start, start + size), next_cursor: next })
    }
    if (call.method === "POST" && p === "/entries") {
      if (o.saveDelayMs) await wait(o.saveDelayMs, init?.signal)
      if (o.saveError) return json(403, { error: { code: "forbidden" } })
      return json(201, { id: "newrec01", revision: 1, ...call.body })
    }
    return json(404, { error: { code: "not_found" } })
  }
  return {
    calls,
    fetch: fetchImpl as typeof fetch,
    writes: () => calls.filter((c) => c.method !== "GET"),
  }
}
