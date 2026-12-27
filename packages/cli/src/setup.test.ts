import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { detectTargets, editCodexToml, editJsonMcp, runSetup } from "./setup.ts";

let root = "";
before(async () => {
	root = await mkdtemp(join(tmpdir(), "hikidashi-setup-test-"));
});
after(() => rm(root, { recursive: true, force: true }));

const exists = (path: string): Promise<boolean> =>
	access(path).then(
		() => true,
		() => false,
	);

test("editCodexToml preserves comments and other servers, updates idempotently, and uninstalls cleanly", () => {
	const initial = `# User settings
model = "gpt-5"

[mcp_servers.other]
url = "https://other.example/mcp"
`;
	const added = editCodexToml(initial, { command: "/usr/local/bin/node", args: ["/app/main.ts", "mcp"] });
	assert.equal(added.changed, true);
	assert.match(added.next, /# User settings/);
	assert.match(added.next, /\[mcp_servers\.other\]/);
	assert.match(added.next, /\[mcp_servers\.hikidashi\]\ncommand = "\/usr\/local\/bin\/node"\nargs = \["\/app\/main\.ts", "mcp"\]/);

	const second = editCodexToml(added.next, { command: "/usr/local/bin/node", args: ["/app/main.ts", "mcp"] });
	assert.equal(second.changed, false);

	const remote = editCodexToml(added.next, { url: "https://hikidashi.example.workers.dev/mcp" });
	assert.equal(remote.changed, true);
	assert.match(remote.next, /url = "https:\/\/hikidashi\.example\.workers\.dev\/mcp"/);
	assert.doesNotMatch(remote.next, /command =/);

	const removed = editCodexToml(remote.next, null);
	assert.equal(removed.changed, true);
	assert.doesNotMatch(removed.next, /hikidashi/);
	assert.match(removed.next, /\[mcp_servers\.other\]/);
});

test("editJsonMcp preserves unrelated keys and rejects malformed JSON", () => {
	const initial = JSON.stringify({ theme: "dark", mcpServers: { keep: { command: "echo" } } });
	const updated = editJsonMcp(initial, { command: "/bin/node", args: ["/cli.ts", "mcp"] }, "test.json");
	assert.equal(updated.changed, true);
	const parsed = JSON.parse(updated.next) as { theme: string; mcpServers: Record<string, unknown> };
	assert.equal(parsed.theme, "dark");
	assert.deepEqual(parsed.mcpServers["keep"], { command: "echo" });
	assert.deepEqual(parsed.mcpServers["hikidashi"], { command: "/bin/node", args: ["/cli.ts", "mcp"] });

	const again = editJsonMcp(updated.next, { command: "/bin/node", args: ["/cli.ts", "mcp"] }, "test.json");
	assert.equal(again.changed, false);

	const removed = editJsonMcp(updated.next, null, "test.json");
	assert.equal(removed.changed, true);
	const afterRemove = JSON.parse(removed.next) as { mcpServers: Record<string, unknown> };
	assert.equal("hikidashi" in afterRemove.mcpServers, false);
	assert.deepEqual(afterRemove.mcpServers["keep"], { command: "echo" });

	assert.throws(() => editJsonMcp("{not-json", { url: "https://x" }, "bad.json"), /not valid JSON/);
});

test("detectTargets finds installed clients from config folders and PATH", async () => {
	const home = join(root, "detect-home");
	const bin = join(root, "detect-bin");
	await mkdir(join(home, ".codex"), { recursive: true });
	await mkdir(join(home, "Library", "Application Support", "Claude"), { recursive: true });
	await mkdir(join(home, ".gemini", "config"), { recursive: true });
	await mkdir(bin, { recursive: true });
	await writeFile(join(bin, "claude"), "");

	const targets = await detectTargets({ homeDir: home, platform: "darwin", pathEnv: bin });
	assert.deepEqual(targets, ["codex", "claude-code", "claude-desktop", "agy"]);
});

test("runSetup configures all 4 targets locally, supports dry-run, remote, and uninstall", async () => {
	const home = join(root, "setup-home");
	const docs = join(home, "Documents");
	await mkdir(docs, { recursive: true });
	await mkdir(join(home, ".codex"), { recursive: true });
	await mkdir(join(home, ".claude"), { recursive: true });
	await mkdir(join(home, "Library", "Application Support", "Claude"), { recursive: true });
	await mkdir(join(home, ".gemini", "config"), { recursive: true });

	const base = {
		homeDir: home,
		platform: "darwin" as const,
		nodePath: "/opt/node/bin/node",
		cliPath: "/opt/hikidashi/main.ts",
		pathEnv: "",
	};

	// Dry run touches nothing
	const dry = await runSetup({ ...base, dryRun: true });
	assert.deepEqual(dry.targets, ["codex", "claude-code", "claude-desktop", "agy"]);
	assert.equal(await exists(join(home, ".codex", "config.toml")), false);
	assert.equal(await exists(join(home, ".claude.json")), false);
	assert.equal(await exists(join(home, ".gemini", "config", "mcp_config.json")), false);

	// Real local run
	const local = await runSetup(base);
	assert.ok(local.actions.some((a) => a.target === "claude-desktop" && a.kind === "note"));

	const codexToml = await readFile(join(home, ".codex", "config.toml"), "utf8");
	assert.match(codexToml, /command = "\/opt\/node\/bin\/node"/);
	assert.equal(await exists(join(home, ".agents", "skills", "hikidashi", "SKILL.md")), true);

	const claudeJson = JSON.parse(await readFile(join(home, ".claude.json"), "utf8")) as {
		mcpServers: { hikidashi: { command: string; args: string[] } };
	};
	assert.equal(claudeJson.mcpServers.hikidashi.command, "/opt/node/bin/node");
	assert.deepEqual(claudeJson.mcpServers.hikidashi.args, ["/opt/hikidashi/main.ts", "mcp"]);
	assert.equal(await exists(join(home, ".claude", "skills", "hikidashi", "SKILL.md")), true);

	const desktopJson = JSON.parse(
		await readFile(join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"), "utf8"),
	) as { mcpServers: { hikidashi: { args: string[] } } };
	assert.deepEqual(desktopJson.mcpServers.hikidashi.args, [
		"/opt/hikidashi/main.ts",
		"mcp",
		"--root",
		docs,
	]);

	const agyJson = JSON.parse(await readFile(join(home, ".gemini", "config", "mcp_config.json"), "utf8")) as {
		mcpServers: { hikidashi: { command: string; args: string[] } };
	};
	assert.equal(agyJson.mcpServers.hikidashi.command, "/opt/node/bin/node");
	assert.equal(await exists(join(home, ".gemini", "config", "skills", "hikidashi", "SKILL.md")), true);

	// Idempotent re-run reports unchanged for MCP and skills
	const second = await runSetup(base);
	assert.equal(
		second.actions.every((a) => a.status === "unchanged"),
		true,
	);

	// Remote mode configures /mcp URLs and gives manual Connectors instruction for Claude Desktop
	const remote = await runSetup({ ...base, remoteUrl: "https://notes.example.workers.dev" });
	assert.match(
		await readFile(join(home, ".codex", "config.toml"), "utf8"),
		/url = "https:\/\/notes\.example\.workers\.dev\/mcp"/,
	);
	assert.ok(
		remote.actions.some(
			(a) => a.target === "claude-desktop" && a.status === "manual" && a.detail.includes("/mcp"),
		),
	);

	// Uninstall removes hikidashi entries and skills
	await runSetup({ ...base, uninstall: true });
	assert.doesNotMatch(await readFile(join(home, ".codex", "config.toml"), "utf8"), /hikidashi/);
	assert.equal(await exists(join(home, ".agents", "skills", "hikidashi", "SKILL.md")), false);
	assert.equal(await exists(join(home, ".claude", "skills", "hikidashi", "SKILL.md")), false);
	assert.equal(await exists(join(home, ".gemini", "config", "skills", "hikidashi", "SKILL.md")), false);
});

test("hikidashi mcp starts before login and picks up server config dynamically", async () => {
	const configFolder = join(root, "mcp-lazy-config");
	await mkdir(configFolder, { recursive: true });

	const childEnv: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "HIKIDASHI_URL") childEnv[key] = value;
	}
	childEnv["HIKIDASHI_CONFIG_DIR"] = configFolder;

	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [join(import.meta.dirname, "main.ts"), "mcp"],
		env: childEnv,
	});

	const client = new Client({ name: "setup-test-agent", version: "1.0.0" });
	await client.connect(transport);
	try {
		const tools = await client.listTools();
		assert.ok(tools.tools.some((tool) => tool.name === "push_file"));

		const beforeLogin = await client.callTool({ name: "list_documents", arguments: {} });
		assert.equal(beforeLogin.isError, true);

		// Start a mock server and write only local.json (as hikidashi serve does, without hikidashi login)
		let seenAuth = "";
		const mock = createServer((req, res) => {
			seenAuth = req.headers.authorization ?? "";
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ documents: [] }));
		});
		await new Promise<void>((done) => mock.listen(0, "127.0.0.1", done));
		try {
			const port = (mock.address() as AddressInfo).port;
			await writeFile(
				join(configFolder, "local.json"),
				JSON.stringify({ token: "local-secret-token", port }),
			);
			const afterServe = await client.callTool({ name: "list_documents", arguments: {} });
			assert.notEqual(afterServe.isError, true);
			assert.equal(seenAuth, "Bearer local-secret-token");
		} finally {
			mock.close();
		}
	} finally {
		await client.close();
	}
});
