// Configures MCP servers and installs the shared hikidashi skill for supported AI clients
import { randomUUID } from "node:crypto";
import { access, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { explain } from "./errors.ts";
import { normalizeUrl } from "./oauth.ts";

export const SETUP_TARGETS = ["codex", "claude-code", "claude-desktop", "agy"] as const;
export type SetupTarget = (typeof SETUP_TARGETS)[number];

export type SetupOptions = {
	targets?: SetupTarget[];
	remoteUrl?: string;
	roots?: string[];
	dryRun?: boolean;
	uninstall?: boolean;
	homeDir?: string;
	appDataDir?: string;
	platform?: NodeJS.Platform;
	nodePath?: string;
	cliPath?: string;
	/** Path of npm's own CLI, which npx passes on through npm_execpath */
	npmCliPath?: string;
	pathEnv?: string;
};

export type SetupAction = {
	target: SetupTarget;
	kind: "mcp" | "skill" | "note";
	status: "updated" | "removed" | "unchanged" | "manual";
	path?: string;
	detail: string;
};

export type SetupResult = {
	targets: SetupTarget[];
	dryRun: boolean;
	uninstall: boolean;
	actions: SetupAction[];
};

const SKILL_SOURCE = join(import.meta.dirname, "../skills/hikidashi/SKILL.md");
// main.ts in the repository, main.js in the npm package
const DEFAULT_CLI_PATH = join(import.meta.dirname, `main${extname(import.meta.filename)}`);
const PACKAGE_JSON = join(import.meta.dirname, "../package.json");

type Launch = { command: string; args: string[]; env?: Record<string, string> };

/** npx keeps packages in <npm cache>/_npx/<hash>, which can be deleted at any time */
const isNpxPath = (path: string): boolean => /[\\/]_npx[\\/]/.test(path);

/**
 * Returns how to start the CLI from npx. Runs npm's script with node directly, because GUI apps do
 * not inherit the shell PATH and Windows cannot spawn npx.cmd without a shell
 */
function npxLaunch(
	spec: string,
	nodePath: string,
	npmCliPath: string | undefined,
	platform: NodeJS.Platform,
): Launch {
	const args = ["--yes", spec];
	const launch = npmCliPath
		? { command: nodePath, args: [join(dirname(npmCliPath), "npx-cli.js"), ...args] }
		: { command: "npx", args };
	if (platform === "win32") return launch;
	// The package's bin starts through "#!/usr/bin/env node", so node has to be on PATH
	const folders = [...new Set([dirname(nodePath), "/usr/local/bin", "/usr/bin", "/bin"])];
	return { ...launch, env: { PATH: folders.join(":") } };
}

/** Rewrites the hikidashi commands in the skill for users who have no hikidashi command on PATH */
export function skillForNpx(content: string, spec: string): string {
	return content.replace(
		/\bhikidashi (?=(?:list|login|mcp|pull|push|serve|setup)\b)/g,
		`npx --yes ${spec} `,
	);
}

export function parseTarget(value: string): SetupTarget | undefined {
	const normalized = value.trim().toLowerCase();
	if ((SETUP_TARGETS as readonly string[]).includes(normalized)) return normalized as SetupTarget;
	return undefined;
}

const exists = (path: string): Promise<boolean> =>
	access(path).then(
		() => true,
		() => false,
	);

async function commandExists(name: string, pathEnv: string, platform: NodeJS.Platform): Promise<boolean> {
	const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
	for (const dir of pathEnv.split(delimiter)) {
		if (!dir) continue;
		for (const ext of exts) {
			if (await exists(join(dir, `${name}${ext}`))) return true;
		}
	}
	return false;
}

function claudeDesktopDir(home: string, platform: NodeJS.Platform, appData?: string): string {
	if (platform === "win32") return join(appData ?? join(home, "AppData", "Roaming"), "Claude");
	if (platform === "darwin") return join(home, "Library", "Application Support", "Claude");
	return join(home, ".config", "Claude");
}

export async function detectTargets(options: {
	homeDir?: string;
	appDataDir?: string;
	platform?: NodeJS.Platform;
	pathEnv?: string;
} = {}): Promise<SetupTarget[]> {
	const home = options.homeDir ?? homedir();
	const platform = options.platform ?? process.platform;
	const pathEnv = options.pathEnv ?? process.env["PATH"] ?? "";
	const found: SetupTarget[] = [];

	if ((await exists(join(home, ".codex"))) || (await commandExists("codex", pathEnv, platform))) {
		found.push("codex");
	}
	if (
		(await exists(join(home, ".claude"))) ||
		(await exists(join(home, ".claude.json"))) ||
		(await commandExists("claude", pathEnv, platform))
	) {
		found.push("claude-code");
	}
	if (await exists(claudeDesktopDir(home, platform, options.appDataDir))) {
		found.push("claude-desktop");
	}
	if (
		(await exists(join(home, ".gemini", "config"))) ||
		(await exists(join(home, ".gemini", "antigravity-cli"))) ||
		(await commandExists("agy", pathEnv, platform))
	) {
		found.push("agy");
	}
	return found;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Updates or removes mcpServers.hikidashi in a JSON config file without disturbing other keys */
export function editJsonMcp(
	source: string | undefined,
	entry: Record<string, unknown> | null,
	filePath: string,
): { next: string; changed: boolean } {
	let root: Record<string, unknown> = {};
	if (source !== undefined && source.trim() !== "") {
		let parsed: unknown;
		try {
			parsed = JSON.parse(source);
		} catch (error) {
			throw new Error(`${filePath} is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
		}
		if (!isRecord(parsed)) throw new Error(`${filePath} must contain a JSON object`);
		root = parsed;
	}

	const before = JSON.stringify(root);
	if (entry === null) {
		if (isRecord(root["mcpServers"]) && "hikidashi" in root["mcpServers"]) {
			delete root["mcpServers"]["hikidashi"];
		}
	} else {
		if (root["mcpServers"] !== undefined && !isRecord(root["mcpServers"])) {
			throw new Error(`mcpServers in ${filePath} must be a JSON object`);
		}
		const servers = isRecord(root["mcpServers"]) ? { ...root["mcpServers"] } : {};
		servers["hikidashi"] = entry;
		root = { ...root, mcpServers: servers };
	}

	const after = JSON.stringify(root);
	const changed = before !== after || (entry !== null && source === undefined);
	return { next: `${JSON.stringify(root, null, 2)}\n`, changed };
}

const HIKIDASHI_TOML_HEADER =
	/^\s*\[mcp_servers\.(?:hikidashi|"hikidashi"|'hikidashi')(?:\.[^\]\s]+)*\]\s*(?:#.*)?$/;
const ANY_TOML_HEADER = /^\s*\[/;

/** Updates or removes [mcp_servers.hikidashi] in Codex config.toml while keeping other sections */
export function editCodexToml(
	source: string,
	entry: Launch | { url: string } | null,
): { next: string; changed: boolean } {
	const lines = source === "" ? [] : source.replace(/\r\n/g, "\n").split("\n");
	// Strip a single trailing empty line produced by splitting a newline-terminated string
	if (lines.length > 0 && lines.at(-1) === "") lines.pop();

	const kept: string[] = [];
	let skipping = false;
	for (const line of lines) {
		if (HIKIDASHI_TOML_HEADER.test(line)) {
			skipping = true;
			continue;
		}
		if (skipping && ANY_TOML_HEADER.test(line)) {
			skipping = false;
		}
		if (!skipping) kept.push(line);
	}

	while (kept.length > 0 && kept.at(-1)?.trim() === "") kept.pop();

	if (entry !== null) {
		if (kept.length > 0) kept.push("");
		kept.push("[mcp_servers.hikidashi]");
		if ("url" in entry) {
			kept.push(`url = ${JSON.stringify(entry.url)}`);
		} else {
			kept.push(`command = ${JSON.stringify(entry.command)}`);
			kept.push(`args = [${entry.args.map((a) => JSON.stringify(a)).join(", ")}]`);
			if (entry.env) {
				const pairs = Object.entries(entry.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
				kept.push(`env = { ${pairs.join(", ")} }`);
			}
		}
	}

	const next = kept.length === 0 ? "" : `${kept.join("\n")}\n`;
	const normalizedSource = source.replace(/\r\n/g, "\n");
	return { next, changed: next !== normalizedSource };
}

async function writeAtomic(path: string, content: string, defaultMode = 0o600): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const existing = await stat(path).catch((error: unknown) => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	});
	const mode = existing ? existing.mode & 0o777 : defaultMode;
	const temporary = `${path}.${randomUUID()}.tmp`;
	const file = await open(temporary, "wx", mode);
	try {
		await file.chmod(mode);
		await file.writeFile(content, "utf8");
		await file.sync();
	} finally {
		await file.close();
	}
	await rename(temporary, path);
}

async function readIfExists(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

function remoteMcpUrl(raw: string): string {
	const base = normalizeUrl(raw).replace(/\/+$/, "");
	return base.endsWith("/mcp") ? base : `${base}/mcp`;
}

async function installSkill(
	target: SetupTarget,
	skillPath: string,
	content: string,
	options: { dryRun: boolean; uninstall: boolean },
): Promise<SetupAction> {
	const existing = await readIfExists(skillPath);
	if (options.uninstall) {
		if (existing === undefined) {
			return { target, kind: "skill", status: "unchanged", path: skillPath, detail: "Skill not installed" };
		}
		if (!options.dryRun) await rm(dirname(skillPath), { recursive: true, force: true });
		return { target, kind: "skill", status: "removed", path: skillPath, detail: "Removed hikidashi skill" };
	}
	if (existing === content) {
		return { target, kind: "skill", status: "unchanged", path: skillPath, detail: "Skill already up to date" };
	}
	if (!options.dryRun) await writeAtomic(skillPath, content, 0o644);
	return { target, kind: "skill", status: "updated", path: skillPath, detail: "Installed hikidashi skill" };
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
	const home = options.homeDir ?? homedir();
	const platform = options.platform ?? process.platform;
	const dryRun = options.dryRun ?? false;
	const uninstall = options.uninstall ?? false;
	const nodePath = options.nodePath ?? process.execPath;
	const cliPath = options.cliPath ?? (await realpath(DEFAULT_CLI_PATH).catch(() => DEFAULT_CLI_PATH));

	const targets =
		options.targets && options.targets.length > 0
			? [...new Set(options.targets)]
			: await detectTargets({ homeDir: home, appDataDir: options.appDataDir, platform, pathEnv: options.pathEnv });

	const remote = options.remoteUrl ? remoteMcpUrl(options.remoteUrl) : undefined;
	const explicitRoots =
		options.roots && options.roots.length > 0
			? await Promise.all(
					options.roots.map((folder) =>
						realpath(resolve(folder)).catch((error: unknown) => {
							throw explain(error, folder);
						}),
					),
				)
			: undefined;

	const { name, version } = JSON.parse(await readFile(PACKAGE_JSON, "utf8")) as {
		name: string;
		version: string;
	};
	const spec = `${name}@${version}`;
	const isNpx = isNpxPath(cliPath);
	const launch: Launch = isNpx
		? npxLaunch(spec, nodePath, options.npmCliPath ?? process.env["npm_execpath"], platform)
		: { command: nodePath, args: [cliPath] };
	const skillSource = await readFile(SKILL_SOURCE, "utf8");
	const skillContent = isNpx ? skillForNpx(skillSource, spec) : skillSource;
	const actions: SetupAction[] = [];

	const localEntry = (roots?: string[]): Launch => ({
		...launch,
		args: [...launch.args, "mcp", ...(roots ?? []).flatMap((folder) => ["--root", folder])],
	});

	for (const target of targets) {
		if (target === "codex") {
			const configPath = join(home, ".codex", "config.toml");
			const existing = (await readIfExists(configPath)) ?? "";
			const entry = uninstall
				? null
				: remote
					? { url: remote }
					: localEntry(explicitRoots);
			const { next, changed } = editCodexToml(existing, entry);
			if (changed && !dryRun) await writeAtomic(configPath, next);
			actions.push({
				target,
				kind: "mcp",
				status: changed ? (uninstall ? "removed" : "updated") : "unchanged",
				path: configPath,
				detail: uninstall
					? "Removed [mcp_servers.hikidashi]"
					: remote
						? `Configured remote MCP (${remote})`
						: "Configured local stdio MCP",
			});
			if (remote && !uninstall) {
				actions.push({
					target,
					kind: "note",
					status: "manual",
					detail: "Run `codex mcp login hikidashi` to authenticate",
				});
			}
			actions.push(
				await installSkill(target, join(home, ".agents", "skills", "hikidashi", "SKILL.md"), skillContent, {
					dryRun,
					uninstall,
				}),
			);
			continue;
		}

		if (target === "claude-code") {
			const configPath = join(home, ".claude.json");
			const existing = await readIfExists(configPath);
			const entry = uninstall
				? null
				: remote
					? { type: "http", url: remote }
					: { type: "stdio", ...localEntry(explicitRoots) };
			const { next, changed } = editJsonMcp(existing, entry, configPath);
			if (changed && !dryRun) await writeAtomic(configPath, next);
			actions.push({
				target,
				kind: "mcp",
				status: changed ? (uninstall ? "removed" : "updated") : "unchanged",
				path: configPath,
				detail: uninstall
					? "Removed mcpServers.hikidashi"
					: remote
						? `Configured remote MCP (${remote})`
						: "Configured local stdio MCP",
			});
			actions.push(
				await installSkill(target, join(home, ".claude", "skills", "hikidashi", "SKILL.md"), skillContent, {
					dryRun,
					uninstall,
				}),
			);
			continue;
		}

		if (target === "claude-desktop") {
			const configPath = join(claudeDesktopDir(home, platform, options.appDataDir), "claude_desktop_config.json");
			if (remote && !uninstall) {
				actions.push({
					target,
					kind: "mcp",
					status: "manual",
					detail: `Add ${remote} under Claude Desktop > Settings > Connectors`,
				});
				continue;
			}
			const existing = await readIfExists(configPath);
			let desktopRoots = explicitRoots;
			if (!uninstall && !desktopRoots) {
				const docs = join(home, "Documents");
				desktopRoots = [await exists(docs) ? docs : home];
			}
			const entry = uninstall ? null : localEntry(desktopRoots);
			const { next, changed } = editJsonMcp(existing, entry, configPath);
			if (changed && !dryRun) await writeAtomic(configPath, next);
			actions.push({
				target,
				kind: "mcp",
				status: changed ? (uninstall ? "removed" : "updated") : "unchanged",
				path: configPath,
				detail: uninstall
					? "Removed mcpServers.hikidashi"
					: `Configured local stdio MCP (allowed folder: ${desktopRoots?.join(", ")})`,
			});
			if (changed && !uninstall) {
				actions.push({
					target,
					kind: "note",
					status: "manual",
					detail: "Restart Claude Desktop to load the updated MCP configuration",
				});
			}
			continue;
		}

		if (target === "agy") {
			const configPath = join(home, ".gemini", "config", "mcp_config.json");
			const existing = await readIfExists(configPath);
			const entry = uninstall
				? null
				: remote
					? { url: remote }
					: localEntry(explicitRoots);
			const { next, changed } = editJsonMcp(existing, entry, configPath);
			if (changed && !dryRun) await writeAtomic(configPath, next);
			actions.push({
				target,
				kind: "mcp",
				status: changed ? (uninstall ? "removed" : "updated") : "unchanged",
				path: configPath,
				detail: uninstall
					? "Removed mcpServers.hikidashi"
					: remote
						? `Configured remote MCP (${remote})`
						: "Configured local stdio MCP",
			});
			if (remote && !uninstall) {
				actions.push({
					target,
					kind: "note",
					status: "manual",
					detail: "Run `/mcp` in agy (or open Plugins > Installed > MCP Servers in Antigravity App) to authenticate",
				});
			}
			actions.push(
				await installSkill(
					target,
					join(home, ".gemini", "config", "skills", "hikidashi", "SKILL.md"),
					skillContent,
					{ dryRun, uninstall },
				),
			);
		}
	}

	return { targets, dryRun, uninstall, actions };
}

export function describeSetup(result: SetupResult): string {
	if (result.targets.length === 0) {
		return `No supported AI clients were detected. Specify one with --target (${SETUP_TARGETS.join(", ")}).`;
	}
	const prefix = result.dryRun ? "[dry-run] " : "";
	const lines = result.actions.map((action) => {
		const where = action.path ? ` (${action.path})` : "";
		return `${prefix}${action.target} [${action.status}]: ${action.detail}${where}`;
	});
	return lines.join("\n");
}
