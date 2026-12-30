# hikidashi

A co-writing workspace for Markdown and HTML in the multi-harness era. Multiple AI agents draft, comment, and propose edits while you stay in charge.

![hikidashi reviewing a Markdown report in the browser](assets/screenshot.png)

The name comes from the Japanese word for "drawer" (引き出し): any harness can drop drafts and comments into the drawer, and you pull them open in a browser to edit, decide, and hand the result back.

## Why hikidashi

Writing with AI rarely stays inside one chat window anymore. You might draft a report with Claude Code on a remote server, ask Codex to check the numbers locally, have another agent tighten the prose, and rewrite two paragraphs yourself.

Plain files and chat transcripts break down once more than one harness touches the same draft. You lose track of which agent suggested what, a stale re-push wipes out wording you fixed by hand, and opening an HTML report generated on a remote box takes more steps than reading it.

hikidashi puts one shared browser workspace between you and all of your agent harnesses. Agents connect over CLI or MCP, and every edit, comment, and proposal lands in one versioned document.

## Requirements

- Node.js 24 or later
- Optional: a Cloudflare account with Workers and Cloudflare Access for remote access across machines

## Quick start

```bash
npx @akchan/hikidashi setup
```

`setup` detects installed AI clients (Codex, Claude Code, Claude Desktop, and Antigravity), registers the local `hikidashi mcp` server, and installs the shared `hikidashi` skill (`SKILL.md`).

Then ask any configured agent to put a document in hikidashi, for example:

> "Put `report.md` in hikidashi so we can edit it together."

The agent checks whether a local server is running, starts `hikidashi serve` and hands you the one-time sign-in URL if not, pushes the file, and returns the browser URL. See Setup details below for setup flags, config paths, and global installs.

## Option 1: Deploy to Cloudflare Workers

Deploy hikidashi to Cloudflare Workers when your harnesses live on different machines, or when you want desktop and web clients to co-write without running Node.js locally.

1. Deploy `packages/server` with the Cloudflare CLI (`cf`, configured in `packages/server/cloudflare.config.ts`) and protect the hostname with Cloudflare Access (Managed OAuth and Device Authorization enabled). Restrict the Access policy to your own account. You can also set `HIKIDASHI_ALLOWED_EMAIL` at deploy time as a server-side email check, and `HIKIDASHI_NO_CDN=1` (or `--no-cdn` on `hikidashi serve`) to block external CDN scripts, styles, and fonts inside HTML documents.
2. Connect clients to `https://<your-worker-url>/mcp` (Streamable HTTP with OAuth, which includes `push_document` alongside the core review tools):
   - Claude Desktop and claude.ai: add `https://<your-worker-url>/mcp` under Settings > Connectors and complete OAuth sign-in.
   - Antigravity App: open Plugins > Installed > MCP Servers > Add > Add MCP server > `+ Custom`, enter `https://<your-worker-url>/mcp`, and sign in.
   - CLI clients (`codex`, `claude-code`, `agy`): run `hikidashi setup --remote https://<your-worker-url>`, or add the URL directly with `claude mcp add --transport http` or `codex mcp add --url`.
3. On remote servers where you also want `hikidashi push` and `push_file` for local images and CSS, sign in once with `hikidashi login https://<your-worker-url>`.

## Option 2: Run the local server and MCP server yourself

Use this path when you want to manage the local server or MCP entries by hand, for example to pick a port, adjust retention, or restrict `--root` folders.

1. Start the local server. It listens on `127.0.0.1:4177` by default and stores data in `~/.local/share/hikidashi/documents.db`.
   ```bash
   hikidashi serve --port 4177
   ```
   Open the printed one-time sign-in URL in your browser to authenticate and open the document list.
2. Push a document from the CLI, or register `hikidashi mcp` in your client. Both connect to the running local server automatically without `hikidashi login`.
   ```bash
   hikidashi push report.md --actor claude-code
   ```

Manual MCP configuration examples for a global install (replace `/absolute/path/to/node` and `/path/to/node_modules`, which `npm root -g` prints):

- Claude Code CLI:
  ```bash
  claude mcp add hikidashi -- node /path/to/node_modules/@akchan/hikidashi/dist/main.js mcp
  ```
- Codex CLI and Codex Desktop:
  ```bash
  codex mcp add hikidashi -- node /path/to/node_modules/@akchan/hikidashi/dist/main.js mcp
  ```
- Antigravity CLI, App, and IDE (`~/.gemini/config/mcp_config.json`):
  ```json
  {
    "mcpServers": {
      "hikidashi": {
        "command": "/absolute/path/to/node",
        "args": ["/path/to/node_modules/@akchan/hikidashi/dist/main.js", "mcp"]
      }
    }
  }
  ```
- Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows):
  ```json
  {
    "mcpServers": {
      "hikidashi": {
        "command": "/absolute/path/to/node",
        "args": [
          "/path/to/node_modules/@akchan/hikidashi/dist/main.js",
          "mcp",
          "--root",
          "/path/to/your/documents"
        ]
      }
    }
  }
  ```

Pass `--root <folder>` (repeatable) when you want to limit which folders `push_file` and `add_image` may read. When omitted, `hikidashi mcp` asks the client for workspace roots if supported, and falls back to the working directory otherwise.

## Setup details

Because `hikidashi mcp` resolves the server configuration on each tool call, you do not need to restart your agent client after starting `hikidashi serve`.

The registered MCP server and skill invoke hikidashi through `npx`, pinned to the version you ran. Run `npx @akchan/hikidashi@latest setup` when you want to update.

The commands in this README use `hikidashi <command>`. Install the package globally with `npm install -g @akchan/hikidashi` and re-run `hikidashi setup` if you want the MCP server to use the global copy. Otherwise, prefix commands with `npx @akchan/hikidashi`.

### `hikidashi setup` options

```bash
hikidashi setup                                      # Auto-detect installed clients
hikidashi setup --target codex --target claude-code  # Configure specific clients
hikidashi setup --target claude-desktop --root ~/Documents
hikidashi setup --remote https://<your-worker-url>   # Configure a remote /mcp URL instead
hikidashi setup --dry-run                            # Preview changes without writing files
hikidashi setup --uninstall                          # Remove hikidashi MCP entries and skills
```

Supported targets and the files `hikidashi setup` updates:

- `codex` (Codex CLI, Desktop, IDE): `~/.codex/config.toml` and `~/.agents/skills/hikidashi/SKILL.md`
- `claude-code` (Claude Code CLI): `~/.claude.json` and `~/.claude/skills/hikidashi/SKILL.md`
- `claude-desktop` (Claude Desktop): `claude_desktop_config.json` (MCP only)
- `agy` (Antigravity CLI, App, IDE): `~/.gemini/config/mcp_config.json` and `~/.gemini/config/skills/hikidashi/SKILL.md`

For GUI apps such as Claude Desktop and Antigravity App, `hikidashi setup` writes absolute paths to `node` and the script it runs (the CLI entry point, or `npx` when installed via `npx`). GUI apps often do not inherit shell `PATH` managers like nvm, mise, or Homebrew, so absolute paths keep them launching reliably.

## CLI reference

```
hikidashi login <URL>        Log in to a Cloudflare server (not needed for local serve)
hikidashi push <file>        Push a Markdown or HTML file with its images and CSS
hikidashi pull <document>    Download the latest content and images
hikidashi list               List documents and pending review counts
hikidashi status <document>  Show open comments, pending proposals, and user edits
hikidashi watch [document]   Stream new comments and decisions as they arrive
hikidashi export <document>  Export all versions, comments, and proposals as JSON
hikidashi mcp                Run as a stdio MCP server
hikidashi serve              Run the local Node.js server
hikidashi setup              Configure MCP and the hikidashi skill for AI clients
```

Set `HIKIDASHI_ACTOR` (or pass `--actor <name>`) when calling CLI commands directly. Over MCP, hikidashi reads the agent name from client metadata automatically. Set `HIKIDASHI_URL` to target a different server for a single command.

Documents expire 60 days after their last update by default. With `hikidashi serve`, change or disable retention using `--retention <days>` or `--retention off`.

## Project structure

- `packages/core`: shared schemas, diffing, conflict detection, proposal tracking, HTML/Markdown helpers, and MCP tool definitions
- `packages/server`: Cloudflare Worker, Durable Object storage, HTTP API, React UI (`ui/`), and the local Node.js adapter (`local/`)
- `packages/cli`: CLI commands, stdio MCP relay, `setup` installer, and the shared `SKILL.md`
- `sbom.cdx.json`: CycloneDX SBOM tracking all runtime and development dependencies, generated and verified by `scripts/sbom.ts`

## Development

To run hikidashi from a clone, install dependencies, build the local UI bundle, and pass commands after `--`:

```bash
npm install
npm run build:local
npm run hikidashi -- setup
```

Other scripts:

```bash
npm run dev       # Start the Cloudflare Worker dev server via cf dev
npm test          # Run unit and integration tests (core, CLI, Worker, local SQLite)
npm run check     # Check SBOM/licenses, formatting, linting, and TypeScript types
npm run sbom      # Regenerate sbom.cdx.json after dependency changes
npm run build:npm # Build the npm package into dist/npm
npm run pages     # Build the static GitHub Pages site from README.md into _site/
```

End-to-end browser tests run against either `cf dev` or `hikidashi serve`:

```bash
npm run e2e -w @hikidashi/server
npm run build:local && npm run e2e:local -w @hikidashi/server
```

## Scope and boundaries

hikidashi is built for one person co-writing documents and reports with multiple AI harnesses. Real-time multi-user editing with human co-authors is out of scope, and so are stateful web apps inside HTML previews.

- Previewed HTML pages run in a sandboxed iframe with an opaque origin and have no database or storage API.
- JavaScript inside an HTML document cannot upload files or make network requests because the iframe enforces `connect-src 'none'`. Updates and image attachments go through the CLI, MCP tools, or the review UI.
- Approved edits and browser changes live on the hikidashi server until an agent reads them back or you run `hikidashi pull`. That is intentional, because auto-overwriting local files breaks generated HTML and template-based reports.

## Contributing

If you would like to contribute, open an issue first to discuss what you want to change, then submit a pull request linked to that issue.

## License

[MIT](https://github.com/akchan/hikidashi/blob/main/LICENSE)
