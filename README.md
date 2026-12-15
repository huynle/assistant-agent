# assistant (OpenCode plugin)

An OpenCode plugin that defines a Brain-backed day-to-day `assistant` agent. On each top-level `assistant` session it:

- **preloads the persona's core entries** from a [Brain v2](#brain) project into the system prompt: Operating Contract first (never truncated), then User Profile, Working Patterns, Active Focus, Project Index, Improvement Backlog;
- **finds or creates the session record** (one `report` tagged `session-log` + `session:<id>`, created once with an idempotency key) and names it in the block;
- **enters setup mode** when the persona isn't set up yet, and offers `/assistant-setup`, which interviews you and creates the entries from bundled templates **only after you confirm**;
- optionally **registers your Brain's MCP endpoint** so the agent has Brain tools too.

Everything is configuration: any Brain, any user, any persona. Nothing is written without a Brain token, and nothing at all in setup mode.

## Install

```jsonc
// opencode.jsonc
{
  "plugins": [
    { "package": "@huynle/assistant", "options": { "brainUrl": "https://brain.example.com" } }
    // local checkout: { "package": "/path/to/assistant-agent", "options": { ... } }
  ]
}
```

Then store a Brain token (below) and restart OpenCode. Run `opencode run --agent assistant "hi"` to check.

## Options

| Option | Env fallback | Default | |
|---|---|---|---|
| `brainUrl` | `BRAIN_URL` | **required** | Your Brain's base URL. Without it the agent still exists, but nothing is preloaded and no Brain tools are registered. |
| `project` | `ASSISTANT_PROJECT` | `assistant` | The persona project holding the core entries; also the session record's fallback project. |
| `coreTag` | | `assistant-core` | Tag on every core entry (everything with it is injected, so tag nothing else with it). |
| `contractTag` | | `operating-contract` | Role tag of the Operating Contract (placed first, never truncated). |
| `profileTag` | | `profile` | Role tag of the User Profile. |
| `registerMcp` | `ASSISTANT_REGISTER_MCP` | `true` | Register `<brainUrl>/mcp` as an MCP server with the same token. |
| `mcpServer` | | `brain` | Name of that server. A server you already configured under this name wins. |
| `recordIgnoreDirs` | | `[]` | Folders whose Brain project hint must not claim a session record (e.g. a workspace root that is itself a Brain project). `~` is expanded. |
| `timeoutMs` | | `3000` | One deadline for the whole preload (session lookup, token, fetch, record). |
| `maxChars` | | `30000` | Cap on the injected block. |

Core entries are found by **tag**, never by title or ID. The other role tags are fixed: `playbook`, `focus`, `project-index`, `improvement-backlog`.

The session record goes to the most specific Brain project whose `launch_defaults.workdir_hint` contains the session's folder, else to `project`.

## Brain

### Token

The plugin needs a `brn_` bearer token for your Brain. It looks in this order:

1. env `BRAIN_TOKEN`
2. macOS Keychain, generic password, service `brain-token`
3. file `~/.config/brain/token`, refused unless its mode is `0600`

Get one from your Brain:

- **Web app:** sign in, open **Tenancy → Tokens → New token**. Pick a name, the scopes and an expiry (default 90 days; the maximum is the server's `BRAIN_TOKEN_MAX_TTL`). The secret is shown once. A token minted while signed in to the browser cannot outlive the browser session's token, so for a long-lived one ask your Brain's operator.
- **API:** `POST /api/v2/tokens` with an existing token (`{"name": "...", "scopes": [...], "expires_at": "..."}`).
- **Operator CLI** (on the Brain server): `brain token create --tenant <tenant-id> --name <name> --principal <your-principal-id> --scope <scope> ...`.

Scopes: `entries:read` and `projects:read` to preload; add `entries:write` for the session record and for setup. The agent's own Brain tools can do whatever the token's scopes allow.

Store it in one place, per machine:

**macOS** (Keychain; prompts for the token, so it never lands in shell history):

```bash
security add-generic-password -U -a "$USER" -s brain-token -w
```

**Linux** (or macOS without Keychain): a file only you can read. The plugin refuses it unless its mode is `0600`.

```bash
mkdir -p ~/.config/brain && install -m 600 /dev/null ~/.config/brain/token
$EDITOR ~/.config/brain/token        # paste the brn_ token, save
```

**CI, containers, services**: the environment variable `BRAIN_TOKEN` (it wins over the other two).

Check it: `BRAIN_URL=https://brain.example.com bun scripts/probe.ts` from a checkout prints the core entries it finds (IDs and titles only) and writes nothing.

Never commit it. A 401 in the log (`assistant-plugin: not injected (... HTTP 401 ...)`) means the token expired or was revoked.

### Transport

The plugin's own calls use Brain's **REST API** (`<brainUrl>/api/v2`): `GET /entries` (filters as query parameters; arrays comma-separated), `GET /entries/{id}`, `GET /projects`, `POST /entries` with an `Idempotency-Key` header. REST is used rather than `/mcp` because it is the contract the MCP tools are generated from, it answers with plain HTTP status codes, and it needs no protocol-version or session handshake.

The agent's tools come from `<brainUrl>/mcp` (when `registerMcp` is on), registered as MCP server `brain`. OpenCode names MCP tools `<server>_<tool>` with non-alphanumerics replaced by `_`, so Brain's `brain.entry_list` becomes **`brain_brain_entry_list`**, `brain.entry_save` becomes `brain_brain_entry_save`, and so on. Brain's MCP tools take query parameters as top-level arguments and the JSON request as `body` (`{"entryId": "…", "body": {…}}`).

**Already have Brain tools?** If another MCP server (for example a gateway) already gives the agent Brain tools, set `"registerMcp": false` so the agent doesn't see two sets. The plugin's own preload and session record still go straight to `brainUrl`.

## Setup mode and templates

If the persona project has no active core entries, or no contract or profile, the block says so and lists what is missing. `/assistant-setup` (optionally with extra instructions) asks the agent to interview you, draft the missing entries from `templates/`, show them, and save them only after you confirm. If only some entries are missing, the normal block is injected with a "Missing core entries" list.

The templates are generic: `{coreTag}`, `{contractTag}` and `{profileTag}` are replaced from your options. The Operating Contract template ends with a "Personal rules" section for your own machines, services and devices: they belong in your Brain, not in this package.

## Personas and users

- **A persona** is a Brain project with its own core entries. v1: one persona per OpenCode config (`project` option or `ASSISTANT_PROJECT`).
- **Another user** uses their own Brain URL and token, or another tenant on the same Brain.

**Planned: per-session switch** (not built). `/assistant-persona <project>` would store the choice for the current session (in the plugin's per-session state, keyed by session ID), drop the cached block, and make the next request load that project's core entries; the session record would stay where it is. `/assistant-persona` without an argument would list projects that have entries tagged with the core tag. Open questions: whether the choice should survive a restart (session metadata), and whether a switch mid-session should be noted in the record.

## Precedence

`ctx.agent.transform` with `editor.update("assistant", …)` creates the agent when missing. Package plugins activate before OpenCode's config plugins, so an `agents/assistant.md` or an `agents.assistant` config entry on the machine is applied **after** this plugin: it replaces the prompt, description and mode it sets and adds its permissions. Remove a local `agents/assistant.md` to use the package's prompt.

## Robustness

One deadline (`timeoutMs`) covers everything; on any failure nothing is injected, one line is logged, and that session waits 10 minutes before retrying. The prompt tells the agent to load Brain itself when the block is missing. The session record has its own sub-deadline: if it fails, the entries are still injected without the record line.

## Requirements

OpenCode 2 (plugins run on Bun) and a Brain v2 server you can reach with a token. Nothing else: the package has no runtime dependencies.

## Development

```bash
bun install
bun test               # unit tests (fake Brain)
bun run typecheck
bun run check:publish  # published files: fails on IPs, user@host, owner names, entry IDs, or words in .publish-denylist
bun run check:history  # the same over every tracked file of every commit
BRAIN_URL=https://brain.example.com bun scripts/probe.ts [--project p] [--session id] [--write]
```

`.publish-denylist` (untracked) holds your own private words (machine names, hosts) for the publish check. CI writes it from the repository secret `PUBLISH_DENYLIST`.

## Releasing

Releases are published by GitHub Actions (`.github/workflows/release.yml`) with npm trusted publishing: no token, no
browser approval, and npm adds provenance. Bump `version` in `package.json` on `main`, then push a matching tag:

```bash
git tag v0.1.2 && git push origin v0.1.2
```

The workflow refuses a tag that doesn't match `package.json` or isn't on `main`, and skips a version already on npm.
A tag with a `-` (`v0.2.0-rc.1`) publishes under the `next` dist-tag. `ci.yml` runs the tests and both checks on
every push and pull request.
