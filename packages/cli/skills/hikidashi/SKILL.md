---
name: hikidashi
description: >-
  Send HTML or Markdown files to hikidashi for browser review, check open
  comments and user edits, propose text revisions, and reply to comments. Use
  when the user asks to review a draft, report, or document in the browser,
  check hikidashi feedback, or apply review comments.
---

# hikidashi

Use hikidashi to send Markdown or HTML documents to the user's browser for review and to read back comments, direct edits, and proposal decisions.

## 1. Make sure a server is running

Before pushing or reading documents, verify that hikidashi can reach a server by calling `list_documents` (or running `hikidashi list`).

If `list_documents` fails because no server is configured or the local server is not running:

1. Start the local server in the background:
   ```bash
   hikidashi serve
   ```
   Wait until it prints `Listening on http://127.0.0.1:<port>` and the one-time sign-in URL.
2. Give the one-time sign-in URL to the user so they can click it in their browser to sign in.
3. Proceed directly with `push_file` or other MCP tools. `hikidashi mcp` automatically detects the running local server from `local.json` on the next tool call without needing `hikidashi login` or restarting the MCP client.
4. If the current environment cannot keep a background server running (for example, a restricted sandbox without local network access), ask the user to run `hikidashi serve` in a terminal and open the printed sign-in URL in their browser.

If the user is already logged in to a remote Cloudflare Workers instance, do not overwrite their server configuration with a local URL unless they ask to switch.

## 2. Send a document for review

- Prefer the MCP tool `push_file` when working with local files (or `push_document` when connected to a remote `/mcp` endpoint). If MCP is unavailable, run `hikidashi push <file> --actor <your-name>`.
- Always share the returned document URL with the user.
- If `push_file` reports that a file is outside the allowed folders, ask the user to re-run `hikidashi setup --root <folder>` (or pass `--root` to `hikidashi mcp`).

## 3. Read review results and respond

- Call `get_status` to check `open_comments`, `human_edits`, and `decided_proposals`.
- Approved proposals and edits made by the user in the browser exist only on the server. Before modifying a local file and pushing again, read the latest version with `read_document` (or `hikidashi pull --out <path>`) and merge the user's changes yourself. A push that would undo user edits is refused unless `discard_user_edits` is explicitly set after the user asks to overwrite them.
- For targeted wording revisions on an existing document, use `propose_edits` instead of replacing the whole file. Only the user can approve or reject proposals in the browser.
- After addressing a comment, reply briefly with `reply_comment` explaining what changed.
