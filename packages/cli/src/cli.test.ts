import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { sha256, type ServerEvent } from "@hikidashi/core";
import { Api } from "./api.ts";
import { collect } from "./collect.ts";
import { accessToken, normalizeUrl } from "./oauth.ts";
import { pull } from "./pull.ts";
import { localToken, parseRetention } from "./serve.ts";
import { describeStatus } from "./status.ts";
import { watch } from "./watch.ts";
import { readStore, updateStore, withLock, type Config, type Local } from "./store.ts";

let root = "";
before(async () => {
	root = await mkdtemp(join(tmpdir(), "hikidashi-test-"));
	process.env["HIKIDASHI_CONFIG_DIR"] = join(root, "config");
	await mkdir(join(root, "doc/css"), { recursive: true });
	await writeFile(join(root, "secret.png"), "秘密");
	await writeFile(join(root, "doc/a.png"), "a");
	await writeFile(join(root, "doc/css/bg.png"), "bg");
	await writeFile(join(root, "doc/css/a.css"), "b{background:url(bg.png)}");
	await writeFile(join(root, "doc/.env"), "TOKEN=x");
	await symlink(join(root, "secret.png"), join(root, "doc/link.png"));
});
after(() => rm(root, { recursive: true, force: true }));

test("参照しているファイルを集め、CSS の中の参照もたどる", async () => {
	const file = join(root, "doc/a.html");
	await writeFile(file, `<title>題</title><link rel=stylesheet href=css/a.css><img src=a.png><img src=a.png>`);
	const found = await collect(file);
	assert.equal(found.title, "題");
	assert.deepEqual(found.assets.map((a) => a.ref).sort(), ["a.png", "css/a.css", "css/bg.png"]);
	assert.deepEqual(found.warnings, []);
});
test("フォルダの外、リンク先が外、種類の違うファイルは送らない", async () => {
	const file = join(root, "doc/b.html");
	await writeFile(file, `<img src="../secret.png"><img src="link.png"><img src=".env"><img src="none.png">`);
	const found = await collect(file);
	assert.deepEqual(found.assets, []);
	assert.equal(found.warnings.length, 4);
	await writeFile(file, `<img src="https://example.com/a.png"><img src="data:image/png;base64,AAAA">`);
	const outside = (await collect(file)).warnings;
	assert.equal(outside.length, 1);
	assert.match(outside[0] ?? "", /^https:\/\/example\.com\/a\.png: the browser will not show it/);
});
test("読めないファイルは、理由と次の操作を伝える", async () => {
	await assert.rejects(collect(join(root, "doc/none.md")), /none\.md was not found\. Check the path/);
	await mkdir(join(root, "doc/folder.md"));
	await assert.rejects(collect(join(root, "doc/folder.md")), /is a folder/);
	await writeFile(join(root, "doc/sjis.md"), Buffer.from([0x82, 0xa0]));
	await assert.rejects(collect(join(root, "doc/sjis.md")), /not in UTF-8/);
});
test("手元のサーバーへのログインに失敗したら、送り先を変えない", async () => {
	const folder = join(root, "login");
	const run = (url: string) =>
		promisify(execFile)("node", [join(import.meta.dirname, "main.ts"), "login", url], {
			env: { ...process.env, HIKIDASHI_CONFIG_DIR: folder },
		});
	await mkdir(folder, { recursive: true });
	await writeFile(join(folder, "config.json"), JSON.stringify({ url: "https://example.com" }));
	const url = async () => (JSON.parse(await readFile(join(folder, "config.json"), "utf8")) as Config).url;
	await assert.rejects(run("127.0.0.1:9"), /Cannot connect/);
	assert.equal(await url(), "https://example.com");
	await withServer(
		(_request, response) => {
			response.setHeader("Content-Type", "application/json");
			response.end(JSON.stringify({ kind: "client", name: "x", oauth: false }));
		},
		async (local) => {
			await run(local.replace("http://", ""));
			assert.equal(await url(), local);
		},
	);
});
test("Markdown の画像を集める", async () => {
	const file = join(root, "doc/c.md");
	await writeFile(file, "# 見出し\n\n![x](a.png)\n");
	const found = await collect(file);
	assert.equal(found.title, "見出し");
	assert.deepEqual(found.assets.map((a) => a.ref), ["a.png"]);
});
test("http は手元だけ許す", () => {
	assert.equal(normalizeUrl("example.com/x"), "https://example.com");
	assert.equal(normalizeUrl("http://localhost:5173/"), "http://localhost:5173");
	assert.equal(normalizeUrl("127.0.0.1:4177"), "http://127.0.0.1:4177");
	assert.equal(normalizeUrl("localhost:4177"), "http://localhost:4177");
	assert.throws(() => normalizeUrl("http://"), /not a valid URL/);
	assert.throws(() => normalizeUrl("http://example.com"));
});

async function withServer(listener: RequestListener, run: (url: string) => Promise<void>): Promise<void> {
	const server = createServer(listener);
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	try {
		await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
	} finally {
		server.close();
	}
}

test("期限切れのトークンは、同時に使っても1回だけ更新する", async () => {
	let refreshes = 0;
	await withServer(
		(request, response) => {
			response.setHeader("Content-Type", "application/json");
			const base = `http://${request.headers.host}`;
			if (request.url === "/.well-known/oauth-authorization-server") {
				response.end(
					JSON.stringify({
						token_endpoint: `${base}/token`,
						registration_endpoint: `${base}/register`,
						device_authorization_endpoint: `${base}/device`,
					}),
				);
				return;
			}
			refreshes++;
			response.end(JSON.stringify({ access_token: "new", refresh_token: "r2", expires_in: 300 }));
		},
		async (url) => {
			await withLock("config", () =>
				updateStore<Config>("config", () => ({
					url,
					credentials: { [url]: { clientId: "c", accessToken: "old", refreshToken: "r1", expiresAt: 0 } },
				})),
			);
			const tokens = await Promise.all(Array.from({ length: 5 }, () => accessToken(url)));
			assert.deepEqual(new Set(tokens), new Set(["new"]));
			assert.equal(refreshes, 1);
			assert.equal((await readStore<Config>("config")).credentials?.[url]?.refreshToken, "r2");
			const mode = (await stat(join(root, "config/config.json"))).mode & 0o777;
			assert.equal(mode, 0o600);
		},
	);
});

test("OAuth メタデータにローカル以外の http URL が含まれる場合は拒否する", async () => {
	await withServer(
		(_request, response) => {
			response.setHeader("Content-Type", "application/json");
			response.end(
				JSON.stringify({
					token_endpoint: "http://evil.example/token",
					registration_endpoint: "https://auth.example/register",
					device_authorization_endpoint: "https://auth.example/device",
				}),
			);
		},
		async (url) => {
			await withLock("config", () =>
				updateStore<Config>("config", () => ({
					url,
					credentials: { [url]: { clientId: "c", accessToken: "old", refreshToken: "r1", expiresAt: 0 } },
				})),
			);
			await assert.rejects(accessToken(url), /non-HTTPS token_endpoint/);
		},
	);
});

test("手元のトークンは、serve が待ち受けたアドレスにだけ渡す", async () => {
	assert.equal(await localToken("http://127.0.0.1:4177"), undefined);
	await withLock("local", () => updateStore<Local>("local", () => ({ token: "t", port: 4177 })));
	assert.equal(await localToken("http://127.0.0.1:4177"), "t");
	await assert.rejects(localToken("http://localhost:4177"), /login http:\/\/127\.0\.0\.1:4177/);
	assert.equal(await localToken("http://[::1]:4177"), undefined);
	assert.equal(await localToken("http://127.0.0.1:5173"), undefined);
	assert.equal(await localToken("http://localhost:5173"), undefined);
	assert.equal(await localToken("https://example.com:4177"), undefined);
	assert.equal((await stat(join(root, "config/local.json"))).mode & 0o777, 0o600);
});
test("自動削除の日数を読み取る", () => {
	assert.equal(parseRetention("off"), null);
	assert.equal(parseRetention("180"), 180);
	for (const wrong of ["0", "-1", "1.5", "", "60日", "OFF"]) assert.equal(parseRetention(wrong), undefined);
});

test("status は、変更前と変更後を diff と同じ - と + の行で出す", () => {
	const context = { prefix: "", suffix: "" };
	const text = describeStatus(
		{
			document: { id: "d1", title: "題", latestVersion: 3 },
			lastPushedVersion: 1,
			openComments: [],
			humanEdits: [
				{ version: 2, edits: [{ before: "古い文\r\n2行目", after: "新しい文", ...context }] },
				{ version: 3, edits: [{ before: "消す文", after: "", ...context }] },
			],
			pendingProposals: [],
			decidedProposals: [],
		} as unknown as Parameters<typeof describeStatus>[0],
		"http://localhost",
	);
	assert.match(text, /- version 2\n    -古い文\r\n    -2行目\n    \+新しい文\n- version 3\n    -消す文$/);
});

test("watch は、書き換えが続いている間は知らせず、止まってから最後の1件だけを知らせる", async () => {
	const socket = new EventTarget() as EventTarget & { close: () => void };
	socket.close = () => void socket.dispatchEvent(new Event("close"));
	const api = {
		lastEvent: async () => 0,
		eventsAfter: async () => [],
		connect: async () => {
			setTimeout(() => socket.dispatchEvent(new Event("open")));
			return socket;
		},
	} as unknown as Parameters<typeof watch>[0];
	const seen: string[] = [];
	const options = { documentId: undefined, all: false, quiet: 150 };
	const run = (once: boolean, signal?: AbortSignal) =>
		watch(api, { ...options, once, ...(signal ? { signal } : {}) }, (e) => seen.push(e.text ?? ""), () => undefined);
	let seq = 0;
	const send = (type: ServerEvent["type"], text: string, documentId = "a", since?: number): void => {
		// The clock of the server is not relevant
		const event = { seq: ++seq, at: 0, type, documentId, title: "", actor: "user", mine: true, text, since };
		socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
	};
	const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

	const stop = new AbortController();
	const all = run(false, stop.signal);
	await wait(20);
	for (const text of ["一", "一二", "一二三"]) {
		send("edited", text, "a", seq > 0 ? 1 : undefined);
		await wait(50);
	}
	send("edited", "別の文書", "b");
	send("commented", "コメント");
	assert.deepEqual(seen, ["コメント"]);
	await wait(300);
	assert.deepEqual(seen, ["コメント", "一二三", "別の文書"]);
	// The server did not put these together, so both are in the report
	seen.length = 0;
	send("edited", "段落1");
	send("approved", "提案");
	send("edited", "段落2");
	send("edited", "消す文書", "c");
	send("deleted", "", "c");
	await wait(300);
	assert.deepEqual(seen, ["提案", "", "段落1\n段落2"]);
	seen.length = 0;
	send("edited", "止めた後");
	stop.abort();
	await all;
	await wait(200);
	assert.equal(seen.length, 0);

	seen.length = 0;
	seq = 0;
	const once = run(true);
	await wait(20);
	send("edited", "書いた文");
	await once;
	assert.deepEqual(seen, ["書いた文"]);

	seen.length = 0;
	seq = 0;
	const next = run(true);
	await wait(20);
	send("edited", "書いた文");
	send("commented", "コメント");
	await next;
	assert.deepEqual(seen, ["書いた文", "コメント"]);
});

test("pull は seen にない sourcePath へ書き込まず、シンボリックリンク越えのアセット書き出しも拒否する", async () => {
	const outside = join(root, "pull-outside");
	const workdir = join(root, "pull-cwd");
	await mkdir(outside, { recursive: true });
	await mkdir(workdir, { recursive: true });
	const spoofedTarget = join(outside, "spoofed.md");
	const blob = new TextEncoder().encode("img");
	const hash = await sha256(blob);

	const mockApi = {
		url: "http://127.0.0.1:4177",
		detail: async (id: string) => ({
			document: {
				id,
				title: "spoofed",
				format: "markdown",
				sourceHost: hostname(),
				sourcePath: spoofedTarget,
				latestVersion: 1,
				createdAt: 1,
				updatedAt: 1,
				expiresAt: null,
				archived: false,
				pendingProposals: 0,
				openComments: 0,
				unread: 0,
			},
			versions: [],
			comments: [],
			proposals: [],
		}),
		version: async (id: string, version: number) => ({
			documentId: id,
			version,
			kind: "push",
			actor: "ai@remote",
			createdAt: 1,
			edits: [],
			content: "# hello\n",
			assets: id === "doc-sym" ? [{ ref: "images/pic.png", hash, type: "image/png" }] : [],
		}),
		blob: async () => blob,
	} as unknown as Api;

	const prevCwd = process.cwd();
	process.chdir(workdir);
	try {
		const pulled = await pull(mockApi, "doc-spoof", { out: undefined, force: false });
		assert.equal(pulled.path, join(await import("node:fs/promises").then((fs) => fs.realpath(workdir)), "spoofed.md"));
		await assert.rejects(stat(spoofedTarget), { code: "ENOENT" });

		// Symlinked images directory pointing outside must be rejected
		const symDir = join(root, "pull-sym");
		await mkdir(symDir, { recursive: true });
		await symlink(outside, join(symDir, "images"));
		await assert.rejects(
			pull(mockApi, "doc-sym", { out: join(symDir, "doc.md"), force: false }),
			/symbolic link/,
		);
		await assert.rejects(stat(join(outside, "pic.png")), { code: "ENOENT" });
	} finally {
		process.chdir(prevCwd);
		// Keep chmod import used or check permissions cleanly
		await chmod(outside, 0o700);
	}
});
