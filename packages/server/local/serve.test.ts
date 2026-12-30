import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, mock, test } from "node:test";
import type { DocumentDetail, DocumentSummary, Me } from "@hikidashi/core";
import { Documents } from "../src/documents.ts";
import { serve, type LocalServer, type ServeOptions } from "./serve.ts";
import { storageOf } from "./storage.ts";

const DAY = 24 * 60 * 60 * 1000;
const TOKEN = "cli-token";
const CLI = { Authorization: `Bearer ${TOKEN}`, "X-Hikidashi-Actor": "claude-code@mac" };
let root = "";
before(async () => {
	root = await mkdtemp(join(tmpdir(), "hikidashi-serve-"));
	await mkdir(join(root, "ui/assets"), { recursive: true });
	await writeFile(join(root, "ui/index.html"), "<title>hikidashi</title>");
	await writeFile(join(root, "ui/assets/a.js"), "1");
	await writeFile(join(root, "secret.txt"), "秘密");
});
after(() => rm(root, { recursive: true, force: true }));

const start = async (
	folder: string,
	options: Partial<ServeOptions> = {},
): Promise<LocalServer | undefined> =>
	serve({
		folder: join(root, folder),
		port: 0,
		token: TOKEN,
		ui: join(root, "ui"),
		confirmDeletion: () => assert.fail("確認は要らないはず"),
		...options,
	});
/** Starts a server, runs the test, and always shuts it down */
async function using(
	folder: string,
	options: Partial<ServeOptions>,
	run: (server: LocalServer) => Promise<void>,
): Promise<void> {
	const server = await start(folder, options);
	assert.ok(server);
	try {
		await run(server);
	} finally {
		await server.close();
	}
}
async function login(server: LocalServer): Promise<string> {
	const response = await fetch(server.loginUrl(), { redirect: "manual" });
	assert.equal(response.status, 303);
	const cookie = response.headers.get("Set-Cookie") ?? "";
	assert.match(cookie, /; HttpOnly; SameSite=Lax$/);
	return cookie.split(";")[0] ?? "";
}
const status = async (url: string, headers: Record<string, string> = {}, method = "GET") =>
	(await fetch(url, { headers, method })).status;
async function push(server: LocalServer, path = "/tmp/a.md"): Promise<string> {
	const response = await fetch(`${server.url}/api/push`, {
		method: "POST",
		headers: { ...CLI, "Content-Type": "application/json" },
		body: JSON.stringify({
			sourceHost: "mac",
			sourcePath: path,
			title: "題",
			format: "markdown",
			content: "本文。\n",
			assets: [],
			baseVersion: null,
		}),
	});
	assert.equal(response.status, 201);
	return ((await response.json()) as { id: string }).id;
}
const list = async (server: LocalServer): Promise<DocumentSummary[]> => {
	const response = await fetch(`${server.url}/api/documents`, { headers: CLI });
	return ((await response.json()) as { documents: DocumentSummary[] }).documents;
};
/** Makes the documents of a stopped server older by the given number of days */
function age(folder: string, days: number): void {
	const db = new DatabaseSync(join(root, folder, "documents.db"));
	db.prepare("UPDATE documents SET updated_at = ?").run(Date.now() - days * DAY);
	db.close();
}

test("Cookie はブラウザ、トークンは CLI とみなし、どちらもなければ拒否する", () =>
	using("auth", {}, async (server) => {
		const me = `${server.url}/api/me`;
		const Cookie = await login(server);
		const kind = async (headers: Record<string, string>) =>
			((await (await fetch(me, { headers })).json()) as Me).kind;
		assert.equal(await kind({ Cookie }), "browser");
		assert.equal(await kind(CLI), "client");
		const actor = { "X-Hikidashi-Actor": "claude-code@mac" };
		assert.equal(await kind({ Cookie, ...actor }), "client");
		assert.equal(await kind({ Cookie, ...CLI }), "client");
		// Omitting the actor name does not make it a browser
		const { Authorization } = CLI;
		assert.equal(await status(me, { Authorization }), 400);
		assert.equal(await status(me, { Authorization, Cookie }), 400);
		assert.equal(await status(me), 401);
		assert.equal(await status(me, actor), 401);
		assert.equal(await status(me, { Cookie: `${Cookie}x` }), 401);
		assert.equal(await status(me, { ...CLI, Authorization: "Bearer x" }), 401);
		assert.equal(await status(me, { Cookie, ...CLI, Authorization: "Bearer x" }), 401);
		assert.equal(await status(`${server.url}/mcp`, { Cookie, Origin: server.url }, "POST"), 400);
		assert.equal(await status(`${server.url}/api/documents`, CLI, "POST"), 403);
		assert.equal(await status(`${server.url}/api/documents`, { Cookie }, "POST"), 403);
		assert.equal(
			await status(`${server.url}/api/documents`, { Cookie, Origin: server.url }, "POST"),
			201,
		);
	}));

test("ログイン用の URL は1回だけ使え、10分で切れ、新しく出すと前のものは使えない", () =>
	using("login", {}, async (server) => {
		const used = server.loginUrl();
		assert.equal(await status(used, {}, "HEAD"), 401);
		assert.equal((await fetch(used, { redirect: "manual" })).status, 303);
		assert.equal((await fetch(used, { redirect: "manual" })).status, 403);
		const replaced = server.loginUrl();
		const expired = server.loginUrl();
		assert.equal((await fetch(replaced, { redirect: "manual" })).status, 403);
		const now = Date.now();
		mock.timers.enable({ apis: ["Date"], now: now + 11 * 60 * 1000 });
		try {
			assert.equal((await fetch(expired, { redirect: "manual" })).status, 403);
		} finally {
			mock.timers.reset();
		}
		assert.equal((await fetch(`${server.url}/login`, { redirect: "manual" })).status, 403);
	}));

test("ログイン済みなら、使えない URL でも一覧へ移す。新しいログインは作らない", () =>
	using("login-again", {}, async (server) => {
		const used = server.loginUrl();
		const first = await fetch(used, { redirect: "manual" });
		const Cookie = first.headers.get("Set-Cookie")?.split(";")[0] ?? "";
		for (const url of [used, `${server.url}/login?code=x`, `${server.url}/login`]) {
			const again = await fetch(url, { headers: { Cookie }, redirect: "manual" });
			assert.equal(again.status, 303);
			assert.equal(again.headers.get("Location"), "/");
			assert.equal(again.headers.get("Set-Cookie"), null);
			assert.equal(await status(url, { Cookie: `${Cookie}x` }), 403);
		}
	}));

test("ログインは再起動しても残り、90日使わないか、無効にすると切れる", async () => {
	let Cookie = "";
	await using("session", {}, async (server) => {
		Cookie = await login(server);
	});
	await using("session", {}, async (server) => {
		const me = `${server.url}/api/me`;
		assert.equal(await status(me, { Cookie }), 200);
		const now = Date.now();
		try {
			// Each use extends the session, so with regular use it lasts beyond 90 days
			mock.timers.enable({ apis: ["Date"], now: now + 60 * DAY });
			assert.equal(await status(me, { Cookie }), 200);
			mock.timers.setTime(now + 120 * DAY);
			assert.equal(await status(me, { Cookie }), 200);
			mock.timers.setTime(now + 211 * DAY);
			assert.equal(await status(me, { Cookie }), 401);
		} finally {
			mock.timers.reset();
		}
		assert.equal(await status(me, { Cookie }), 200);
	});
	await using("session", { resetSessions: true }, async (server) => {
		assert.equal(await status(`${server.url}/api/me`, { Cookie }), 401);
	});
});

test("別のポートや、localhost 以外の名前からの操作を拒否する", () =>
	using("origin", {}, async (server) => {
		const Cookie = await login(server);
		const url = `${server.url}/api/documents`;
		assert.equal(await status(url, { Cookie, Origin: "http://localhost:1" }, "POST"), 403);
		assert.equal(await status(url, { Cookie, Origin: "null" }, "POST"), 403);
		assert.equal(await status(url, { Cookie, Origin: server.url }, "POST"), 201);
		const withHost = (path: string) =>
			new Promise<number | undefined>((done, fail) => {
				httpRequest(
					{ port: server.port, host: "127.0.0.1", path, headers: { ...CLI, Host: "evil.example" } },
					(response) => {
						response.resume();
						done(response.statusCode);
					},
				)
					.on("error", fail)
					.end();
			});
		assert.equal(await withHost("/api/documents"), 403);
		assert.equal(await withHost(new URL(server.loginUrl()).pathname), 403);
	}));

/** Only the Node.js WebSocket lets you set headers */
const connect = (server: LocalServer, headers: Record<string, string>): WebSocket =>
	new WebSocket(`${server.url.replace("http", "ws")}/api/events`, {
		headers,
	} as unknown as string[]);

test("WebSocket も認証し、更新を知らせる", () =>
	using("events", {}, async (server) => {
		const Cookie = await login(server);
		const opens = (headers: Record<string, string>) =>
			new Promise<boolean>((done) => {
				const socket = connect(server, headers);
				socket.addEventListener("open", () => {
					done(true);
					socket.close();
				});
				socket.addEventListener("error", () => done(false));
			});
		assert.equal(await opens({}), false);
		assert.equal(await opens({ Cookie, Origin: "http://localhost:1" }), false);
		assert.equal(await opens({ Cookie, Origin: server.url }), true);
		assert.equal(await status(`${server.url}/api/events`, CLI), 426);

		const socket = connect(server, CLI);
		await new Promise((done) => socket.addEventListener("open", done, { once: true }));
		const received = new Promise<string>((done) =>
			socket.addEventListener("message", (m) => done(String(m.data)), { once: true }),
		);
		const id = await push(server);
		const event = JSON.parse(await received) as { type: string; documentId: string };
		assert.deepEqual([event.type, event.documentId], ["pushed", id]);
		socket.close();
	}));

test("画面のファイルだけを返し、ログインしていなければ方法を見せる", () =>
	using("ui", {}, async (server) => {
		const Cookie = await login(server);
		const get = (path: string) => fetch(server.url + path, { headers: { Cookie } });
		const page = await get("/d/abc");
		assert.equal(await page.text(), "<title>hikidashi</title>");
		assert.match(page.headers.get("Content-Security-Policy") ?? "", /default-src 'self'/);
		const script = await get("/assets/a.js");
		assert.match(script.headers.get("Content-Type") ?? "", /^text\/javascript/);
		assert.match(script.headers.get("Cache-Control") ?? "", /immutable/);
		for (const path of ["/..%2fsecret.txt", "/%2e%2e/secret.txt", "/assets/..%5c..%5csecret.txt"]) {
			assert.doesNotMatch(await (await get(path)).text(), /秘密/);
		}
		const anonymous = await fetch(server.url, { headers: { Accept: "text/html" } });
		assert.equal(anonymous.status, 401);
		assert.match(
			await anonymous.text(),
			/lang="en"[\s\S]*You need to log in \(401\)[\s\S]*Press Enter/,
		);
		const inJapanese = { Accept: "text/html", "Accept-Language": "fr, ja;q=0.9, en;q=0.8" };
		assert.match(
			await (await fetch(server.url, { headers: inJapanese })).text(),
			new RegExp(`lang="ja"[\\s\\S]*Enter キー[\\s\\S]*serve --port ${server.port}<`),
		);
	}));

test("文書は再起動しても残り、同じデータで2つは動かせない", async () => {
	let id = "";
	await mkdir(join(root, "data"), { recursive: true, mode: 0o755 });
	await using("data", {}, async (server) => {
		id = await push(server);
		await assert.rejects(start("data"), /already running/);
		assert.equal((await stat(join(root, "data"))).mode & 0o777, 0o700);
	});
	await using("data", {}, async (server) => {
		assert.deepEqual(
			(await list(server)).map((d) => d.id),
			[id],
		);
	});
});

test("自動削除の日数は次の起動でも残り、off なら消さない", async () => {
	await using("retention", {}, async (server) => {
		assert.equal(server.retentionDays, 60);
		await push(server);
		const [document] = await list(server);
		assert.equal((document?.expiresAt ?? 0) - (document?.updatedAt ?? 0), 60 * DAY);
	});
	age("retention", 100);
	// Expired documents are kept if the server starts with a longer retention
	await using("retention", { retentionDays: null }, async (server) => {
		assert.equal((await list(server))[0]?.expiresAt, null);
	});
	await using("retention", {}, async (server) => {
		assert.equal(server.retentionDays, null);
		assert.equal((await list(server)).length, 1);
	});
	const asked: number[] = [];
	const answer = (isAllowed: boolean) => async (count: number) => {
		asked.push(count);
		return isAllowed;
	};
	assert.equal(
		await start("retention", { retentionDays: 90, confirmDeletion: answer(false) }),
		undefined,
	);
	await using("retention", {}, async (server) => {
		assert.equal(server.retentionDays, null);
		assert.equal((await list(server)).length, 1);
	});
	await using("retention", { retentionDays: 101 }, async (server) => {
		assert.equal((await list(server)).length, 1);
	});
	await using("retention", { retentionDays: 90, confirmDeletion: answer(true) }, async (server) => {
		assert.deepEqual(await list(server), []);
	});
	assert.deepEqual(asked, [1, 1]);
	await using("retention", {}, async (server) => assert.equal(server.retentionDays, 90));
});

test("承認の途中で失敗したら、版も提案も元のまま残る", async () => {
	const storage = storageOf(new DatabaseSync(":memory:"));
	let isBroken = false;
	const documents = new Documents(
		{
			sql: {
				exec: (query, ...bindings) => {
					if (isBroken && query.startsWith("UPDATE proposals SET status")) throw new Error("故障");
					return storage.sql.exec(query, ...bindings);
				},
			},
			transactionSync: storage.transactionSync,
			setAlarm: () => undefined,
			broadcast: () => undefined,
		},
		60,
	);
	const me: Me = { kind: "browser", name: "local", oauth: false };
	const { id } = await documents.create(me);
	const edit = { before: "", after: "本文。", prefix: "", suffix: "", at: 0 };
	const proposed = await documents.propose(id, { edit, assets: [], reason: "" }, me);
	assert.ok(proposed.ok);
	const state = () => {
		const { document, proposals } = documents.detail(id) as DocumentDetail;
		return [document.latestVersion, proposals[0]?.status];
	};
	isBroken = true;
	await assert.rejects(documents.decide(proposed.value.id, "approved", me), /故障/);
	assert.deepEqual(state(), [1, "pending"]);
	isBroken = false;
	assert.ok((await documents.decide(proposed.value.id, "approved", me)).ok);
	assert.deepEqual(state(), [2, "approved"]);
});

test("日本語で保存していた名前を、言語によらない値に直す", () => {
	const storage = storageOf(new DatabaseSync(":memory:"));
	const open = () =>
		new Documents({ ...storage, setAlarm: () => undefined, broadcast: () => undefined }, 60);
	open();
	const { sql } = storage;
	sql.exec("DELETE FROM migrations WHERE name = 'names'");
	sql.exec(
		"INSERT INTO documents (id, source_host, source_path, title, format, latest_version, created_at, updated_at) VALUES ('a', 'ブラウザで作成', 'a.md', '無題', 'markdown', 1, 1, 1), ('b', 'server1', '/b.md', '無題', 'markdown', 1, 1, 1)",
	);
	sql.exec("INSERT INTO versions VALUES ('a', 1, '自分', 'create', '[]', '自分', 1, 0)");
	sql.exec("INSERT INTO comments VALUES ('c', 'a', 1, NULL, '自分', '自分', 1, 1, NULL)");
	const event = { at: 1, type: "commented", documentId: "a", actor: "自分", text: "自分" };
	sql.exec("INSERT INTO events (document_id, at, data) VALUES ('a', 1, ?)", JSON.stringify(event));
	const documents = open();
	const { document, versions, comments } = documents.detail("a") as DocumentDetail;
	assert.deepEqual([document.title, document.sourceHost], ["", ""]);
	assert.equal(versions[0]?.actor, "user");
	assert.deepEqual([comments[0]?.author, comments[0]?.body], ["user", "自分"]);
	const [stored] = documents.events(0).events;
	assert.deepEqual([stored?.actor, stored?.text], ["user", "自分"]);
	assert.equal(documents.detail("b")?.document.title, "無題");
});
