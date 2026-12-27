#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { BROWSER, UNTITLED, actorSchema } from "@hikidashi/core";
import { documentId } from "@hikidashi/core/mcp";
import { Api } from "./api.ts";
import { explain } from "./errors.ts";
import { serveMcp } from "./mcp.ts";
import { isLocal, login, normalizeUrl } from "./oauth.ts";
import { exportHistory, pull } from "./pull.ts";
import { ConflictError, describeLost, push } from "./push.ts";
import { DEFAULT_PORT, parseRetention, runServe } from "./serve.ts";
import { describeSetup, parseTarget, runSetup, SETUP_TARGETS, type SetupTarget } from "./setup.ts";
import { describeStatus } from "./status.ts";
import { readStore, updateStore, withLock, type Config, type Local, type Seen } from "./store.ts";
import { describeEvent, watch } from "./watch.ts";

const USAGE = `Usage:
  hikidashi login <URL>        Log in to a Cloudflare server (not needed for hikidashi serve)
  hikidashi push <file>        Push a document with the images and CSS it uses, and print its URL
  hikidashi pull <document>    Write the content and images to files
  hikidashi list               List the documents and what is pending in each
  hikidashi status <document>  Show open comments, pending proposals, and edits made by the user
  hikidashi watch [document]   Keep printing new comments and decisions, one per line
  hikidashi export <document>  Write all versions, comments, and proposals to a JSON file
  hikidashi mcp                Run as an MCP server over stdio
  hikidashi serve              Run the server on this computer, without Cloudflare
  hikidashi setup              Configure MCP and the hikidashi skill for AI clients

<document> is an ID, a URL, or the path of a file you have pushed.

Options:
  --actor <name>      Who is making the change, such as claude-code. You can also set
                      HIKIDASHI_ACTOR
  --base <version>    push: the version on the server that you have already merged
  --discard-user-edits
                      push: allow the push to undo what the user wrote in the browser. Push
                      without it first, and add it only when all the places that are listed are
                      changes the user asked for
  --out <path>        pull, export: where to write
  --force             pull: overwrite the files even if they have local changes
  --all               watch: include what AIs do
  --once              watch: exit after one event
  --root <folder>     mcp, setup: a folder whose files may be sent. Can be repeated. Defaults to
                      the client workspace or current folder
  --target <client>   setup: client to configure (${SETUP_TARGETS.join(", ")}). Can be repeated.
                      Defaults to auto-detecting installed clients
  --remote <URL>      setup: configure a remote Cloudflare Workers /mcp URL instead of local stdio
  --dry-run           setup: print changes without modifying any files
  --uninstall         setup: remove hikidashi MCP entries and installed skills
  --json              Print the result as JSON
  --port <number>     serve: port to listen on. Defaults to ${DEFAULT_PORT}
  --retention <days>  serve: delete documents this many days after their last update, or off to
                      keep them. The setting is remembered (60 days at first)
  --reset-auth        serve: invalidate every browser login and the CLI token, and create a new token
  --no-cdn            serve: disallow external CDN scripts, styles, and fonts in HTML documents

Set HIKIDASHI_URL to use a different server for one command.`;

const DAY = 24 * 60 * 60 * 1000;
const out = (line: string): void => void process.stdout.write(`${line}\n`);
const note = (line: string): void => void process.stderr.write(`${line}\n`);

class UsageError extends Error {}

function actorName(value: string | undefined): string {
	const name = value ?? process.env["HIKIDASHI_ACTOR"];
	if (!name) throw new UsageError("Specify who is making the change with --actor or HIKIDASHI_ACTOR");
	const actor = `${name}@${hostname()}`;
	if (!actorSchema.safeParse(actor).success) {
		throw new UsageError("The name can contain only letters, digits, and . _ -");
	}
	return actor;
}

async function serverUrl(): Promise<string> {
	const configured = process.env["HIKIDASHI_URL"] ?? (await readStore<Config>("config")).url;
	if (configured) return normalizeUrl(configured);
	const local = await readStore<Local>("local");
	if (local.port !== undefined) return `http://127.0.0.1:${local.port}`;
	throw new UsageError(
		"No server is set. Start hikidashi serve, or log in to a Cloudflare server with: hikidashi login <URL>",
	);
}

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Resolves an ID, a URL, or the path of a pushed file to a document ID */
async function resolveDocument(url: string, value: string): Promise<string> {
	if (/^https?:/.test(value)) return documentId(value);
	const path = await realpath(resolve(value)).catch(() => resolve(value));
	return (await readStore<Seen>("seen"))[url]?.[path]?.id ?? value;
}

async function main(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			actor: { type: "string" },
			base: { type: "string" },
			"discard-user-edits": { type: "boolean", default: false },
			out: { type: "string" },
			force: { type: "boolean", default: false },
			all: { type: "boolean", default: false },
			once: { type: "boolean", default: false },
			root: { type: "string", multiple: true },
			target: { type: "string", multiple: true },
			remote: { type: "string" },
			"dry-run": { type: "boolean", default: false },
			uninstall: { type: "boolean", default: false },
			json: { type: "boolean", default: false },
			port: { type: "string" },
			retention: { type: "string" },
			"reset-auth": { type: "boolean", default: false },
			"no-cdn": { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	const [command, target, ...rest] = positionals;
	if (values.help || command === undefined) {
		out(USAGE);
		return;
	}
	if (rest.length > 0) throw new UsageError("Too many arguments");

	if (command === "login") {
		if (!target) throw new UsageError("Specify a URL");
		const url = normalizeUrl(target);
		if (!isLocal(url)) await login(url, note);
		const me = await new Api(url, `login@${hostname()}`).me();
		// Change the destination only after confirming that the server can be used
		if (isLocal(url)) {
			await withLock("config", () => updateStore<Config>("config", (c) => ({ ...c, url })));
		}
		if (!me.oauth && !isLocal(url)) {
			note("Warning: The Cloudflare Access JWT has no oauth claim, so the server cannot tell the CLI from a browser");
		}
		out(`Logged in to ${url}`);
		return;
	}
	if (command === "serve") {
		if (target) throw new UsageError("Too many arguments");
		const port = Number(values.port ?? DEFAULT_PORT);
		if (!(Number.isInteger(port) && port > 0 && port < 65536)) {
			throw new UsageError("--port must be a number from 1 to 65535");
		}
		const retentionDays = values.retention === undefined ? undefined : parseRetention(values.retention);
		if (values.retention !== undefined && retentionDays === undefined) {
			throw new UsageError("--retention must be a number of days (1 or more) or off");
		}
		if (
			!(await runServe(
				{ port, retentionDays, resetAuth: values["reset-auth"], noCdn: values["no-cdn"] },
				out,
			))
		)
			process.exitCode = 1;
		return;
	}
	if (command === "push") {
		if (!target) throw new UsageError("Specify a file");
		const base = values.base === undefined ? undefined : Number(values.base);
		if (base !== undefined && !(Number.isInteger(base) && base > 0)) {
			throw new UsageError("--base must be a version number");
		}
		const api = new Api(await serverUrl(), actorName(values.actor));
		const options = { base, discardUserEdits: values["discard-user-edits"] };
		const { result, replaced } = await push(api, target, options, (w) => note(`Warning: ${w}`)).catch(
			(error: unknown) => {
				if (values.json && error instanceof ConflictError) {
					const { refusal, path, seen, images } = error.remote;
					const { error: reason, id, currentVersion } = refusal;
					const lost = refusal.error === "user_edits" ? { edits: refusal.edits, images } : {};
					out(JSON.stringify({ error: reason, id, currentVersion, baseVersion: seen, savedTo: path, ...lost }));
				}
				throw error;
			},
		);
		if (values.json) out(JSON.stringify(result));
		else {
			if (result.unchanged) note(`No changes (version ${result.version})`);
			if (result.discarded) {
				note("The push undid these edits of the user:");
				for (const line of describeLost(replaced ?? 0, result.discarded)) note(line);
			}
			out(result.url);
		}
		return;
	}
	if (command === "list") {
		const api = new Api(await serverUrl(), actorName(values.actor));
		const documents = await api.documents();
		if (values.json) {
			out(JSON.stringify(documents));
			return;
		}
		for (const d of documents) {
			const isExpiring = d.expiresAt !== null && Math.ceil((d.expiresAt - Date.now()) / DAY) <= 7;
			const expiry = isExpiring ? `\tdeletes on ${new Date(d.expiresAt ?? 0).toLocaleDateString("en-US")}` : "";
			const source = d.sourceHost ? `${d.sourceHost}:${d.sourcePath}` : BROWSER;
			const counts = `${count(d.pendingProposals, "proposal")}\t${count(d.openComments, "comment")}`;
			out(`${d.id}\tv${d.latestVersion}\t${counts}\t${d.title || UNTITLED}\t${source}${expiry}`);
		}
		return;
	}
	if (command === "mcp") {
		if (target) throw new UsageError("Too many arguments");
		const actor = values.actor ?? process.env["HIKIDASHI_ACTOR"];
		if (actor) actorName(actor);
		await serveMcp(serverUrl, actor, values.root, note);
		return;
	}
	if (command === "setup") {
		if (target) throw new UsageError("Too many arguments");
		const parsedTargets: SetupTarget[] = [];
		for (const raw of values.target ?? []) {
			const parsed = parseTarget(raw);
			if (!parsed) {
				throw new UsageError(`Unknown target: ${raw}. Use one of: ${SETUP_TARGETS.join(", ")}`);
			}
			parsedTargets.push(parsed);
		}
		const result = await runSetup({
			targets: parsedTargets.length > 0 ? parsedTargets : undefined,
			remoteUrl: values.remote,
			roots: values.root,
			dryRun: values["dry-run"],
			uninstall: values.uninstall,
		});
		out(values.json ? JSON.stringify(result) : describeSetup(result));
		return;
	}
	if (command === "watch") {
		const api = new Api(await serverUrl(), actorName(values.actor));
		await watch(
			api,
			{
				documentId: target && (await resolveDocument(api.url, target)),
				all: values.all,
				once: values.once,
			},
			(event) => out(values.json ? JSON.stringify(event) : describeEvent(event)),
			note,
		);
		return;
	}
	if (command === "status" || command === "pull" || command === "export") {
		if (!target) throw new UsageError("Specify a document");
		const api = new Api(await serverUrl(), actorName(values.actor));
		const id = await resolveDocument(api.url, target);
		if (command === "status") {
			const status = await api.status(id);
			out(values.json ? JSON.stringify(status) : describeStatus(status, api.url));
		} else if (command === "pull") {
			const pulled = await pull(api, id, { out: values.out, force: values.force });
			if (values.json) out(JSON.stringify(pulled));
			else {
				if (pulled.unchanged) note(`No changes (version ${pulled.version})`);
				out(pulled.path);
			}
		} else out(await exportHistory(api, id, values.out ?? `${id}.json`));
		return;
	}
	throw new UsageError(`Unknown command: ${command}`);
}

try {
	await main(process.argv.slice(2));
} catch (thrown) {
	const error = explain(thrown);
	const message = error instanceof Error ? error.message : String(error);
	const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : "";
	note(`${message}${cause}`);
	const isUsage =
		error instanceof UsageError ||
		(error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"));
	if (isUsage) note(`\n${USAGE}`);
	process.exitCode = isUsage ? 2 : error instanceof ConflictError ? 3 : 1;
}
