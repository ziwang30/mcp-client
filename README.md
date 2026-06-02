# MCP Client

Connect to **any MCP server URL** (Streamable HTTP), inspect it, and call its tools.
Comes in two front-ends sharing one core:

- **CLI** (`cli.js`) — a terminal tool. No browser needed.
- **Web UI** (`server.js` + `public/`) — a browser app with OAuth sign-in.

> **Note:** This is a *manual* MCP client — it lets you connect to MCP servers and call
> their tools yourself. It does **not** include an AI/LLM. If you want an AI to drive these
> tools, plug the server into your own AI chat or agent (Claude, ChatGPT, etc.); this tool
> is for connecting to, inspecting, and testing MCP servers. You bring your own credentials
> (bearer token or OAuth sign-in) for any server that requires auth — nothing is bundled.

> Scope: targets **Streamable HTTP** servers (the current MCP standard, covering both
> JSON and SSE response modes). Legacy HTTP+SSE-transport servers are *detected and
> reported* but not driven.

## Install

```bash
cd mcp-client
npm install
```

Requires Node.js 18+ (uses the built-in `fetch`).

---

## CLI

### 1. Check a URL — is it Streamable HTTP? Does it need OAuth?

```bash
node cli.js check <url> [<url2> ...] [--file <list>] [--token <bearer>] [--json]
```

Probes the URL **without authenticating** and reports the two key facts. Pass several
URLs (or a `--file`) to check many at once — they run concurrently and you get a summary.

```text
$ node cli.js check https://mcp.deepwiki.com/mcp

  Reachable:        yes  (HTTP 200, text/event-stream)
  Streamable HTTP:  yes ✓
  OAuth required:   no  (open / no auth)
```

```text
$ node cli.js check https://api.githubcopilot.com/mcp/

  Reachable:        yes  (HTTP 401, text/plain)
  Streamable HTTP:  yes ✓
  OAuth required:   yes ✓  (OAuth 2.0 (Bearer))
    Authorization server: https://github.com/login/oauth
    Dynamic registration: not supported (bring your own client_id)
    Scopes: openid
```

**Check many at once:**

```text
$ node cli.js check https://mcp.deepwiki.com/mcp https://api.githubcopilot.com/mcp/ https://example.com
...per-URL blocks...

Summary
  streamable  oauth   url
  yes        no     https://mcp.deepwiki.com/mcp
  yes        yes    https://api.githubcopilot.com/mcp/
  no         ?      https://example.com

  2/3 are Streamable HTTP
```

Or from a file (one URL per line; blank lines and `#` comments ignored):

```bash
node cli.js check --file servers.txt
node cli.js check --file servers.txt --json    # JSON array, one object per URL
```

**CSV output** (for spreadsheets — one row per URL):

```bash
node cli.js check --file servers.txt --csv          # print CSV to the terminal
node cli.js check --file servers.txt --out results.csv   # write CSV to a file
```

`--out <path>` writes the output to a file (CSV by default, or JSON if you also pass
`--json`). The "Wrote N result(s)…" notice goes to stderr, so the file stays pure data.

Columns: `url, reachable, streamable_http, transport, oauth_required, auth_type,
authorization_server, dynamic_registration, scopes, http_status, errors`.

**Get it into Google Sheets:**
1. Run with `--out results.csv`.
2. In Google Sheets: **File → Import → Upload**, select `results.csv`, and choose how to
   insert (e.g. "Replace current sheet"). Columns split automatically.
   (Or just open the CSV and copy-paste into the sheet.)

- `--json` prints the full probe as JSON (a single object for one URL, an array for many;
  pipe into `jq`) and sets the **exit code**: `0` if *all* checked URLs are Streamable HTTP,
  `1` otherwise — useful in scripts.
- `--csv` emits CSV (header + one row per URL); same exit-code behavior.
- `--token` / `MCP_TOKEN` (applied to all URLs) lets you confirm a bearer token is accepted.

### 2. Connect and use the server (interactive REPL)

```bash
node cli.js <server-url> [--token <bearer>] [--json]
# or:  MCP_TOKEN=<bearer> node cli.js <server-url>
```

After connecting you get a prompt. Commands:

| Command | Description |
| --- | --- |
| `tools [filter]` | List tools (optionally filtered by substring) |
| `call <tool> [json]` | Call a tool. With no inline JSON it prompts for each argument (from the tool's schema). With inline JSON it uses that directly. |
| `schema <tool>` | Show a tool's input schema |
| `desc <tool>` | Show a tool's full description |
| `info` | Server name/version, protocol, capabilities |
| `refresh` | Reload the tool list |
| `json` | Toggle raw JSON-RPC output |
| `help` | Show commands |
| `quit` | Exit |

Example:

```text
$ node cli.js https://mcp.deepwiki.com/mcp
DeepWiki 2.14.3  · 2025-06-18
Transport: Streamable HTTP  · 3 tool(s)

mcp> call read_wiki_structure {"repoName":"modelcontextprotocol/modelcontextprotocol"}
Available pages for modelcontextprotocol/modelcontextprotocol:
- 1 Overview
- 2 Protocol Specification
  ...

mcp> call ask_question
  repoName* (string): modelcontextprotocol/modelcontextprotocol
  question* (string): What transports are supported?
  ...
```

**Auth on the CLI is bearer-token only** (works headless / over SSH). For OAuth sign-in,
use the web UI.

---

## Web UI

```bash
npm start            # -> http://localhost:4040  (set PORT to change)
```

1. Paste an MCP server URL (and an optional bearer token).
2. Click **Connect**. If the server requires OAuth, a **Sign in with OAuth** button
   appears and runs the full PKCE flow in a popup (with dynamic client registration, or
   bring-your-own `client_id` when the server doesn't support it).
3. Browse tools on the left; on the right, fill the form (auto-generated from each tool's
   `inputSchema`) and **Call**. Results render as text/images/audio/resources, with a
   collapsible raw JSON-RPC view.

---

## Project layout

| File | Purpose |
| --- | --- |
| `mcp-core.js` | Shared protocol logic: `McpConnection` (handshake, session, tool calls), `probe()` (the check), `discoverOAuth()`. |
| `cli.js` | Terminal client (`check` + REPL). |
| `server.js` | Express backend for the web UI + OAuth flow (port 4040). |
| `public/index.html` | Web UI. |

Both front-ends call into `mcp-core.js`, so the connection behavior is identical.
