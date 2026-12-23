import {
	sha256,
	type Comment,
	type DocumentDetail,
	type DocumentStatus,
	type Proposal,
} from "@hikidashi/core";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { app } from "../src/app.ts";

const local = { ...env, LOCAL_DEV: "1" } as Env;
const AI = "claude-code@server1";
/** actor が null ならブラウザからの操作 */
const call = (method: string, path: string, body?: unknown, actor: string | null = null) =>
	app.request(
		`http://localhost${path}`,
		{
			method,
			headers: {
				...(actor === null ? {} : { "X-Hikidashi-Actor": actor }),
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		},
		local,
	);
const CONTENT = "<p>一つ目の文。</p><p>二つ目の文。</p>";
const create = async (content = CONTENT) => {
	const sourcePath = `/tmp/${crypto.randomUUID()}.html`;
	const push = (body: string, baseVersion: number | null) =>
		call(
			"POST",
			"/api/push",
			{
				sourceHost: "server1",
				sourcePath,
				title: "題",
				format: "html",
				content: body,
				assets: [],
				baseVersion,
			},
			AI,
		);
	const { id } = await (await push(content, null)).json<{ id: string }>();
	return { id, push };
};
const detail = async (id: string) =>
	(await call("GET", `/api/documents/${id}`)).json<DocumentDetail>();
const latest = async (id: string) => {
	const { document } = await detail(id);
	const response = await call("GET", `/api/documents/${id}/versions/${document.latestVersion}`);
	return response.json<{ content: string; assets: { ref: string; hash: string }[] }>();
};
const edit = (before: string, after: string) => ({ before, after, prefix: "", suffix: "" });
const propose = async (id: string, body: unknown) => {
	const response = await call("POST", `/api/documents/${id}/proposals`, body, AI);
	return { status: response.status, body: await response.json<Proposal & { error?: string }>() };
};
const decide = (id: string, decision: string, actor: string | null = null) =>
	call("POST", `/api/proposals/${id}/decision`, { decision }, actor);

describe("提案", () => {
	it("承認するまで本文は変わらず、承認すると新しい版になる", async () => {
		const { id } = await create();
		const { body: p } = await propose(id, {
			edit: edit("二つ目", "2番目"),
			reason: "表記をそろえる",
		});
		expect(p).toMatchObject({ status: "pending", author: AI, mine: false, baseVersion: 1 });
		expect((await latest(id)).content).toBe(CONTENT);
		expect((await decide(p.id, "approved")).status).toBe(200);
		expect((await latest(id)).content).toBe("<p>一つ目の文。</p><p>2番目の文。</p>");
		const after = await detail(id);
		expect(after.versions[0]).toMatchObject({ version: 2, kind: "proposal", actor: "自分" });
		expect(after.proposals[0]).toMatchObject({ status: "approved", resultVersion: 2 });
		expect((await decide(p.id, "rejected")).status).toBe(409);
	});
	it("CLI や AI からは承認も拒否もできない", async () => {
		const { id } = await create();
		const { body: p } = await propose(id, { edit: edit("二つ目", "x") });
		expect((await decide(p.id, "approved", AI)).status).toBe(403);
		expect((await decide(p.id, "rejected", AI)).status).toBe(403);
		expect((await detail(id)).proposals[0]?.status).toBe("pending");
	});
	it("対象が見つからない、または1つに決まらない提案は受け付けない", async () => {
		const { id } = await create();
		expect((await propose(id, { edit: edit("ない文", "x") })).status).toBe(422);
		const many = await propose(id, { edit: edit("つ目の文", "x") });
		expect(many.status).toBe(422);
		expect(many.body.error).toContain("2か所");
		expect((await propose(id, { reason: "中身なし" })).status).toBe(400);
	});
	it("ほかの箇所が変わっても承認でき、対象が消えたら承認できない", async () => {
		const { id, push } = await create();
		const { body: a } = await propose(id, { edit: edit("二つ目", "2番目") });
		const { body: b } = await propose(id, { edit: edit("一つ目", "1番目") });
		await push("<h1>題</h1><p>二つ目の文。</p>", 1);
		expect((await decide(a.id, "approved")).status).toBe(200);
		expect((await latest(id)).content).toBe("<h1>題</h1><p>2番目の文。</p>");
		expect((await decide(b.id, "approved")).status).toBe(409);
		expect((await decide(b.id, "rejected")).status).toBe(200);
	});
	it("画像の差し替えを提案できる", async () => {
		const upload = async (text: string) => {
			const data = new TextEncoder().encode(text + crypto.randomUUID());
			const hash = await sha256(data);
			await app.request(`http://localhost/api/blobs/${hash}`, { method: "PUT", body: data }, local);
			return { ref: "a.png", hash, type: "image/png" };
		};
		const [before, after] = [await upload("前"), await upload("後")];
		const response = await call(
			"POST",
			"/api/push",
			{
				sourceHost: "s",
				sourcePath: `/${crypto.randomUUID()}.html`,
				title: "図",
				format: "html",
				content: '<img src="a.png">',
				assets: [before],
				baseVersion: null,
			},
			AI,
		);
		const { id } = await response.json<{ id: string }>();
		const { body: p } = await propose(id, { assets: [after], reason: "解像度を上げる" });
		await decide(p.id, "approved");
		expect((await latest(id)).assets).toEqual([after]);
	});
});

describe("自分の書き換え", () => {
	it("AI には、最後の push より後の書き換えと判断が伝わる", async () => {
		const { id, push } = await create();
		const { body: p } = await propose(id, { edit: edit("一つ目", "1番目") });
		await decide(p.id, "rejected");
		const saved = await call("POST", `/api/documents/${id}/edits`, {
			edits: [edit("二つ目の文", "直した文")],
		});
		expect(await saved.json()).toEqual({ version: 2 });
		const status = async () =>
			(await call("GET", `/api/documents/${id}/status`, undefined, AI)).json<DocumentStatus>();
		expect(await status()).toMatchObject({
			lastPushedVersion: 1,
			humanEdits: [{ version: 2, edits: [{ before: "二つ目の文", after: "直した文" }] }],
			decidedProposals: [{ id: p.id, status: "rejected" }],
		});
		// 書き換えを知らないままの push は拒否する
		expect((await push("<p>上書き</p>", 1)).status).toBe(409);
		await push("<p>一つ目の文。</p><p>直した文。</p><p>追加。</p>", 2);
		expect(await status()).toMatchObject({ lastPushedVersion: 3, humanEdits: [] });
	});
	it("AI からの書き換えは拒否する", async () => {
		const { id } = await create();
		const response = await call(
			"POST",
			`/api/documents/${id}/edits`,
			{ edits: [edit("二つ目", "x")] },
			AI,
		);
		expect(response.status).toBe(403);
	});
});

describe("コメント", () => {
	it("コメント、返信、解決、未読の件数", async () => {
		const { id } = await create();
		const anchor = { quote: "二つ目の文", prefix: "一つ目の文。", suffix: "。" };
		const mine = await (
			await call("POST", `/api/documents/${id}/comments`, { body: "根拠は？", anchor })
		).json<Comment>();
		expect(mine).toMatchObject({ author: "自分", mine: true, version: 1, anchor });
		expect((await detail(id)).document).toMatchObject({ openComments: 1, unread: 0 });
		await call("POST", `/api/comments/${mine.id}/replies`, { body: "追記しました" }, AI);
		expect((await detail(id)).document.unread).toBe(1);
		await call("POST", `/api/documents/${id}/read`);
		expect((await detail(id)).document.unread).toBe(0);
		expect(
			(await call("PUT", `/api/comments/${mine.id}/resolved`, { resolved: true }, AI)).status,
		).toBe(403);
		await call("PUT", `/api/comments/${mine.id}/resolved`, { resolved: true });
		const after = await detail(id);
		expect(after.document.openComments).toBe(0);
		expect(after.comments[0]?.replies).toMatchObject([{ author: AI, body: "追記しました" }]);
		expect((await call("POST", `/api/documents/${id}/comments`, { body: " " })).status).toBe(400);
		expect((await call("POST", "/api/documents/none/comments", { body: "x" })).status).toBe(404);
	});
});

it("アーカイブ、取り出す、削除", async () => {
	const { id, push } = await create();
	expect((await call("DELETE", `/api/documents/${id}`, undefined, AI)).status).toBe(403);
	await call("PUT", `/api/documents/${id}/archived`, { archived: true });
	expect((await detail(id)).document.archived).toBe(true);
	await push("<p>更新</p>", 1);
	expect((await detail(id)).document.archived).toBe(false);
	expect((await call("DELETE", `/api/documents/${id}`)).status).toBe(200);
	expect((await call("GET", `/api/documents/${id}`)).status).toBe(404);
});

it("取りこぼした知らせを、番号の続きから読める", async () => {
	const { last } = await (await call("GET", "/api/events/log")).json<{ last: number }>();
	const { id } = await create();
	await call("POST", `/api/documents/${id}/comments`, { body: "確認して" });
	const log = await (
		await call("GET", `/api/events/log?after=${last}`)
	).json<{ events: unknown[] }>();
	expect(log.events).toMatchObject([
		{ type: "pushed", documentId: id, mine: false },
		{ type: "commented", documentId: id, mine: true, text: "確認して" },
	]);
});

it("/mcp は識別名のないリクエストを拒否し、付いていれば道具を返す", async () => {
	const message = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
	expect((await call("POST", "/mcp", message)).status).toBe(400);
	const response = await app.request(
		"http://localhost/mcp",
		{
			method: "POST",
			headers: {
				"X-Hikidashi-Actor": AI,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2025-06-18",
			},
			body: JSON.stringify(message),
		},
		local,
	);
	const text = await response.text();
	expect(response.status).toBe(200);
	for (const name of ["propose_edits", "push_document", "get_status"]) expect(text).toContain(name);
	expect(text).not.toContain("push_file");
	expect(text).not.toContain("approve");
});

it("ブラウザで文書を作り、書いた見出しが題名になり、AI が提案できる", async () => {
	expect((await call("POST", "/api/documents", undefined, AI)).status).toBe(403);
	const response = await call("POST", "/api/documents");
	expect(response.status).toBe(201);
	const { id } = await response.json<{ id: string }>();
	expect((await detail(id)).document).toMatchObject({ title: "無題", format: "markdown" });
	const save = (before: string, after: string) =>
		call("POST", `/api/documents/${id}/edits`, { edits: [{ before, after, at: 0 }] });
	expect((await save("", "最初の行\n\n本文。\n")).status).toBe(200);
	expect((await detail(id)).document.title).toBe("最初の行");
	expect((await save("最初の行", "# 見出し")).status).toBe(200);
	expect((await detail(id)).document.title).toBe("見出し");
	const edit = { before: "本文。", after: "直した本文。" };
	expect((await call("POST", `/api/documents/${id}/proposals`, { edit }, AI)).status).toBe(200);
	const status = await (await call("GET", `/api/documents/${id}/status`)).json<DocumentStatus>();
	expect(status.humanEdits.map((h) => h.version)).toEqual([2, 3]);
});

it("自分の書き換えを提案にすると、承認するまで本文は変わらない", async () => {
	const { id } = await create();
	const edits = [
		{ before: "一つ目の文。", after: "最初の文。" },
		{ before: "二つ目の文。", after: "次の文。" },
	];
	const path = `/api/documents/${id}/suggestions`;
	expect((await call("POST", path, { edits }, AI)).status).toBe(403);
	const wrong = [...edits, { before: "ない文。", after: "x" }];
	expect((await call("POST", path, { edits: wrong })).status).toBe(409);
	expect((await detail(id)).proposals).toEqual([]);
	expect((await call("POST", path, { edits })).status).toBe(200);
	const now = await detail(id);
	expect(now.document).toMatchObject({ latestVersion: 1, pendingProposals: 2, unread: 0 });
	expect(now.proposals.every((p) => p.mine)).toBe(true);
});
