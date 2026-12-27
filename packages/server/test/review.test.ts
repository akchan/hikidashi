import {
	documentDetailSchema,
	sha256,
	toBase64,
	type Comment,
	type DocumentDetail,
	type DocumentStatus,
	type PushRequest,
	type PushResult,
	type Proposal,
	type ServerEvent,
	type UserEdits,
	type Version,
} from "@hikidashi/core";
import { describe, expect, it } from "vite-plus/test";
import { request, sql } from "./target.ts";

const AI = "claude-code@server1";
/** If actor is null, the request comes from a browser */
const call = (method: string, path: string, body?: unknown, actor: string | null = null) =>
	request(`${path}`, {
		method,
		headers: {
			...(actor === null ? {} : { "X-Hikidashi-Actor": actor }),
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
const CONTENT = "<p>一つ目の文。</p><p>二つ目の文。</p>";
const create = async (content = CONTENT) => {
	const sourcePath = `/tmp/${crypto.randomUUID()}.html`;
	const push = (body: string, baseVersion: number | null, more: Partial<PushRequest> = {}) =>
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
				...more,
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
const reopen = (id: string, actor: string | null = null) =>
	call("POST", `/api/proposals/${id}/reopen`, undefined, actor);
const upload = async (text: string) => {
	const data = new TextEncoder().encode(text + crypto.randomUUID());
	const hash = await sha256(data);
	await request(`/api/blobs/${hash}`, { method: "PUT", body: data });
	return { ref: "a.png", hash, type: "image/png" };
};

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
		expect(after.versions[0]).toMatchObject({ version: 2, kind: "proposal", actor: "user" });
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
		expect(many.body.error).toContain("2 times");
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
		expect((await reopen(p.id)).status).toBe(200);
		expect((await latest(id)).assets).toEqual([before]);
		expect((await decide(p.id, "approved")).status).toBe(200);
		expect((await latest(id)).assets).toEqual([after]);
	});
});

describe("承認と拒否の取り消し", () => {
	const WORDS = "<p>甲と乙と丙。</p>";
	const three = async () => {
		const { id, push } = await create(WORDS);
		const ids: string[] = [];
		for (const [before, after] of [
			["甲", "一"],
			["乙", ""],
			["丙", "三"],
		] as const) {
			ids.push((await propose(id, { edit: edit(before, after) })).body.id);
		}
		return { id, push, ids };
	};
	it("続けて決めた3件を、どの順でも元に戻せる", async () => {
		for (const order of [
			[2, 1, 0],
			[0, 1, 2],
			[1, 2, 0],
		]) {
			const { id, ids } = await three();
			for (const p of ids) expect((await decide(p, "approved")).status).toBe(200);
			expect((await latest(id)).content).toBe("<p>一とと三。</p>");
			for (const i of order) expect((await reopen(ids[i] ?? "")).status).toBe(200);
			expect((await latest(id)).content).toBe(WORDS);
			const now = await detail(id);
			expect(now.versions[0]).toMatchObject({ version: 7, kind: "undo", actor: "user" });
			expect(now.proposals.map((p) => [p.status, p.decidedAt, p.resultVersion])).toEqual(
				Array.from({ length: 3 }, () => ["pending", null, null]),
			);
			for (const p of ids) expect((await decide(p, "approved")).status).toBe(200);
			expect((await latest(id)).content).toBe("<p>一とと三。</p>");
		}
	});
	it("拒否を取り消すと、その間に本文がずれていても承認できる", async () => {
		const { id, push, ids } = await three();
		const [a = "", b = ""] = ids;
		expect((await decide(b, "rejected")).status).toBe(200);
		expect((await decide(a, "approved")).status).toBe(200);
		await push("<h1>乙</h1><p>一と乙と丙。</p>", 2);
		expect((await reopen(b)).status).toBe(200);
		expect((await detail(id)).document).toMatchObject({ latestVersion: 3, pendingProposals: 2 });
		expect((await decide(b, "approved")).status).toBe(200);
		expect((await latest(id)).content).toBe("<h1>乙</h1><p>一とと丙。</p>");
	});
	it("承認のあとのほかの変更は残し、同じ箇所が変わっていれば断る", async () => {
		const { id, push, ids } = await three();
		const [a = "", , c = ""] = ids;
		await decide(a, "approved");
		await decide(c, "approved");
		await call("POST", `/api/documents/${id}/edits`, { edits: [edit("三。", "三つ。")] });
		await push("<h1>題</h1><p>壱と乙と三つ。</p>", 4);
		const changed = await reopen(a);
		expect(changed.status).toBe(409);
		expect(await changed.json()).toMatchObject({ code: "cannot_undo" });
		expect((await detail(id)).proposals[0]?.status).toBe("approved");
		await push("<h1>題</h1><p>一と乙と三つ。</p>", 5);
		expect((await reopen(c)).status).toBe(200);
		expect((await latest(id)).content).toBe("<h1>題</h1><p>一と乙と丙つ。</p>");
	});
	const PARTS = "<p>一。二。三。四。</p>";
	const approveAll = async (edits: Array<ReturnType<typeof edit>>) => {
		const { id } = await create(PARTS);
		const ids: string[] = [];
		for (const e of edits) ids.push((await propose(id, { edit: e })).body.id);
		for (const p of ids) expect((await decide(p, "approved")).status).toBe(200);
		return { id, ids };
	};
	it("隣り合う削除は、どの順で戻しても元の並びになる", async () => {
		const deletions = [edit("二。", ""), edit("三。", "")];
		for (const edits of [deletions, deletions.toReversed()]) {
			for (const order of [
				[0, 1],
				[1, 0],
			]) {
				const { id, ids } = await approveAll(edits);
				expect((await latest(id)).content).toBe("<p>一。四。</p>");
				for (const i of order) expect((await reopen(ids[i] ?? "")).status).toBe(200);
				expect((await latest(id)).content).toBe(PARTS);
			}
		}
	});
	it("削除を戻しても、隣に加えた文は元の側に残る", async () => {
		const cut = edit("二。", "");
		const right = await approveAll([cut, edit("三。", "新。三。")]);
		await reopen(right.ids[0] ?? "");
		expect((await latest(right.id)).content).toBe("<p>一。二。新。三。四。</p>");
		const left = await approveAll([cut, edit("一。", "一。新。")]);
		await reopen(left.ids[0] ?? "");
		expect((await latest(left.id)).content).toBe("<p>一。新。二。三。四。</p>");
	});
	it("承認した文の中の直しを先に戻せば、もとの承認も戻せる", async () => {
		const { id, ids } = await approveAll([edit("二。", "約3割の二。")]);
		const { body: inner } = await propose(id, { edit: edit("約3割", "32%") });
		await decide(inner.id, "approved");
		expect((await reopen(ids[0] ?? "")).status).toBe(409);
		expect((await reopen(inner.id)).status).toBe(200);
		expect((await reopen(ids[0] ?? "")).status).toBe(200);
		expect((await latest(id)).content).toBe(PARTS);
	});
	it("戻して対象の文がなくなった提案は、ほかの箇所の同じ文に付かない", async () => {
		const { id } = await create("<p>売上は伸びた。</p><p>目標は約3割の増加。</p>");
		const { body: outer } = await propose(id, { edit: edit("売上は伸びた", "売上は約3割伸びた") });
		await decide(outer.id, "approved");
		const inner = { before: "約3割", after: "32%", prefix: "売上は", suffix: "伸びた" };
		const { body: p } = await propose(id, { edit: inner });
		await reopen(outer.id);
		expect((await decide(p.id, "approved")).status).toBe(409);
		// It can be approved again once its text is back
		await decide(outer.id, "approved");
		expect((await decide(p.id, "approved")).status).toBe(200);
		expect((await latest(id)).content).toBe("<p>売上は32%伸びた。</p><p>目標は約3割の増加。</p>");
	});
	it("書き換えや push で対象の文がなくなった提案も、ほかの箇所の同じ文に付かない", async () => {
		const text = (one: string) => `<p>第1節の${one}</p><p>第2節の値は10だった。</p>`;
		const target = { before: "値は10", after: "値は99", prefix: "第1節の", suffix: "だった。" };
		for (const how of ["edits", "push"]) {
			const { id, push } = await create(text("値は10だった。"));
			const { body: p } = await propose(id, { edit: target });
			if (how === "push") await push(text("話は削除した。"), 1);
			else {
				const edits = [{ ...target, before: "値は10だった", after: "話は削除した", suffix: "。" }];
				await call("POST", `/api/documents/${id}/edits`, { edits });
			}
			expect((await latest(id)).content).toBe(text("話は削除した。"));
			expect((await decide(p.id, "approved")).status).toBe(409);
			expect((await latest(id)).content).toBe(text("話は削除した。"));
		}
	});
	it("削除を承認したあとに隣の文が push で消えても、戻した文は隣の文の間に入る", async () => {
		const [a, b, c, d] = [
			"感度は92%だった。",
			"特異度は88%だった。",
			"同意は文書で得た。",
			"合併症はなかった。",
		];
		const { id, push } = await create(`<p>${a}${b}${c}${d}</p>`);
		const { body: p } = await propose(id, { edit: edit(b, "") });
		await decide(p.id, "approved");
		await push(`<p>${a}${d}</p>`, 2);
		expect((await reopen(p.id)).status).toBe(200);
		expect((await latest(id)).content).toBe(`<p>${a}${b}${d}</p>`);
	});
	it("加えた文を戻してから隣の削除を戻しても、もう一度承認すれば元の位置に入る", async () => {
		const { id } = await create("<p>準備。撮影。解析。以上。</p>");
		const added = { before: "", after: "追加。", prefix: "解析。", suffix: "以上。" };
		const ids: string[] = [];
		for (const e of [edit("撮影。", ""), edit("解析。", ""), added])
			ids.push((await propose(id, { edit: e })).body.id);
		const [x = "", y = "", z = ""] = ids;
		for (const p of [x, z, y]) await decide(p, "approved");
		for (const p of [z, x]) expect((await reopen(p)).status).toBe(200);
		await decide(z, "approved");
		expect((await latest(id)).content).toBe("<p>準備。撮影。追加。以上。</p>");
	});
	it("AI の提案は、未処理の提案と重なるとエラーになり、離れていれば作れる", async () => {
		const { id } = await create("<p>甲の値は10で、乙の値は20だった。</p>");
		const suggested = await call("POST", `/api/documents/${id}/suggestions`, {
			edits: [edit("値は10", "値は11")],
		});
		expect(suggested.status).toBe(200);
		const rival = await propose(id, { edit: edit("甲の値は10で", "甲の値は12で") });
		expect(rival.status).toBe(409);
		expect(rival.body).toMatchObject({ code: "proposal_conflict" });
		expect(rival.body.error).toContain("by user");
		expect((await propose(id, { edit: edit("20", "21") })).status).toBe(200);
		// Its own proposals count as well
		expect((await propose(id, { edit: edit("は20だ", "は22だ") })).status).toBe(409);
		// The user can propose an alternative
		const other = { edits: [edit("値は20", "値は23")] };
		expect((await call("POST", `/api/documents/${id}/suggestions`, other)).status).toBe(200);
		// Once the user has decided, the place is free again
		const { proposals } = await detail(id);
		expect(proposals).toHaveLength(3);
		await decide(proposals.find((p) => p.edit?.before.includes("10"))?.id ?? "", "rejected");
		for (const p of proposals) await decide(p.id, "rejected");
		expect((await propose(id, { edit: edit("甲の値は10で", "甲の値は12で") })).status).toBe(200);
	});
	it("画像の差し替えも、同じ画像への提案があればエラーになる", async () => {
		const { id } = await create('<img src="a.png"><p>文。</p>');
		const body = async (text: string) => ({ edit: null, assets: [await upload(text)] });
		expect((await propose(id, await body("1"))).status).toBe(200);
		expect((await propose(id, await body("2"))).status).toBe(409);
		expect((await propose(id, { edit: edit("文。", "別の文。") })).status).toBe(200);
	});
	const decideAll = async (
		id: string,
		ids: string[],
		decision: string,
		actor: string | null = null,
	) => {
		const response = await call("POST", `/api/documents/${id}/decisions`, { ids, decision }, actor);
		const body = await response.json<{ done: string[]; skipped: string[] }>();
		return { status: response.status, body };
	};
	it("いくつもの提案をまとめて承認し、まとめて戻せる", async () => {
		const { id } = await create(PARTS);
		const ids: string[] = [];
		for (const e of [
			edit("一。", "壱。"),
			edit("二。", ""),
			edit("三。", "三。新。"),
			edit("四。", ""),
		])
			ids.push((await propose(id, { edit: e })).body.id);
		const [a = "", b = "", c = "", d = ""] = ids;
		expect((await decideAll(id, [a, b, c], "approved")).body).toEqual({
			done: [a, b, c],
			skipped: [],
		});
		expect((await latest(id)).content).toBe("<p>壱。三。新。四。</p>");
		const before = await detail(id);
		expect(before.document.latestVersion).toBe(4);
		expect(before.proposals.find((p) => p.id === d)?.status).toBe("pending");
		// Deciding again changes nothing
		expect((await decideAll(id, [a, b, c], "approved")).body).toEqual({
			done: [],
			skipped: [],
		});
		const undone = await decideAll(id, [a, b, c], "pending");
		expect(undone.body.done.toSorted()).toEqual([a, b, c].toSorted());
		expect((await latest(id)).content).toBe(PARTS);
		expect((await detail(id)).proposals.every((p) => p.status === "pending")).toBe(true);
		await decideAll(id, ids, "rejected");
		expect((await latest(id)).content).toBe(PARTS);
		expect((await detail(id)).proposals.every((p) => p.status === "rejected")).toBe(true);
		await decideAll(id, [b], "pending");
		expect((await decideAll(id, ids, "approved")).body).toEqual({ done: [b], skipped: [] });
	});
	it("まとめて承認しても、重なる提案と承認できない提案は未処理のまま残る", async () => {
		const { id } = await create(PARTS);
		const add = async (before: string, after: string) => {
			const edits = [edit(before, after)];
			const response = await call("POST", `/api/documents/${id}/suggestions`, { edits });
			const [made] = await response.json<Proposal[]>();
			return made?.id ?? "";
		};
		const [one, other, free] = [
			await add("二。", "弐。"),
			await add("二。", "両。"),
			await add("四。", "肆。"),
		];
		const result = await decideAll(id, [one, other, free], "approved");
		expect(result.body).toEqual({ done: [free], skipped: [one, other] });
		expect((await latest(id)).content).toBe("<p>一。二。三。肆。</p>");
		expect((await decideAll(id, [one], "approved")).body.done).toEqual([one]);
		expect((await decideAll(id, [other], "approved")).body.skipped).toEqual([other]);
		expect((await decideAll(id, [other], "rejected")).body.done).toEqual([other]);
	});
	it("同じ行がいくつもあっても、提案は指した行だけを変え、重なりも見分ける", async () => {
		const text = "# 題\n\n- 未定\n- 未定\n- 未定\n\n終わり\n";
		const { id } = await create(text);
		const add = (after: string) => ({
			edits: [{ before: "- 未定\n", after, prefix: "# 題\n\n", suffix: "- 未定\n- 未定" }],
		});
		const ids: string[] = [];
		for (const after of ["- 設計\n", "- 実装\n"]) {
			const response = await call("POST", `/api/documents/${id}/suggestions`, add(after));
			ids.push(...(await response.json<Proposal[]>()).map((p) => p.id));
		}
		const [one = "", other = ""] = ids;
		const [e] = add("- 試験\n").edits;
		expect((await propose(id, { edit: e })).status).toBe(409);
		expect((await decideAll(id, ids, "approved")).body).toEqual({
			done: [],
			skipped: [one, other],
		});
		await decideAll(id, [one], "approved");
		expect((await decideAll(id, [other], "approved")).body.skipped).toEqual([other]);
		expect((await latest(id)).content).toBe(text.replace("- 未定", "- 設計"));
	});
	it("まとめての承認も、ブラウザの本人だけが、その文書の提案にだけできる", async () => {
		const { id } = await create(PARTS);
		const { body: p } = await propose(id, { edit: edit("二。", "") });
		expect((await decideAll(id, [p.id], "approved", AI)).status).toBe(403);
		const { id: another } = await create(PARTS);
		expect((await decideAll(another, [p.id], "approved")).status).toBe(404);
		expect((await decideAll(id, [p.id, "none"], "approved")).status).toBe(404);
		expect((await decideAll(id, [], "approved")).status).toBe(400);
		expect((await latest(id)).content).toBe(PARTS);
	});
	it("加えた見出しを戻すと、文書名も戻る", async () => {
		const response = await call(
			"POST",
			"/api/push",
			{
				sourceHost: "server1",
				sourcePath: `/tmp/${crypto.randomUUID()}/memo.md`,
				title: "memo.md",
				format: "markdown",
				content: "本文だけ。\n",
				assets: [],
				baseVersion: null,
			},
			AI,
		);
		const { id } = await response.json<{ id: string }>();
		const { body: p } = await propose(id, { edit: edit("本文だけ。", "# 新しい題\n\n本文だけ。") });
		await decide(p.id, "approved");
		expect((await detail(id)).document.title).toBe("新しい題");
		await reopen(p.id);
		expect((await detail(id)).document.title).toBe("memo.md");
	});
	it("AI からは取り消せず、人の書き換えとしても伝えない", async () => {
		const { id, ids } = await three();
		const [a = ""] = ids;
		await decide(a, "approved");
		expect((await reopen(a, AI)).status).toBe(403);
		expect((await reopen(a)).status).toBe(200);
		expect((await reopen(a)).status).toBe(200);
		expect((await reopen("pない")).status).toBe(404);
		const status = await (await call("GET", `/api/documents/${id}/status`)).json<DocumentStatus>();
		expect(status).toMatchObject({ humanEdits: [], decidedProposals: [] });
		expect(status.pendingProposals).toHaveLength(3);
	});
	it("画像を加えた承認を取り消すと、その画像も外れる", async () => {
		const { id } = await create();
		const image = await upload("図");
		const added = edit("</p><p>", '</p><img src="a.png"><p>');
		const { body: p } = await propose(id, { edit: added, assets: [image] });
		await decide(p.id, "approved");
		expect((await latest(id)).assets).toEqual([image]);
		await reopen(p.id);
		expect(await latest(id)).toMatchObject({ content: CONTENT, assets: [] });
		expect((await decide(p.id, "approved")).status).toBe(200);
		expect((await latest(id)).assets).toEqual([image]);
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
		// A push that does not know about the edit is rejected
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
		expect(mine).toMatchObject({ author: "user", mine: true, version: 1, anchor });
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
		// An AI that did not receive the response sends the same reply again
		const again = { body: "追記しました" };
		await call("PUT", `/api/comments/${mine.id}/resolved`, { resolved: false });
		const { id: first } = after.comments[0]?.replies[0] ?? {};
		const repeated = await call("POST", `/api/comments/${mine.id}/replies`, again, AI);
		expect(await repeated.json()).toMatchObject({ id: first });
		expect((await detail(id)).comments[0]?.replies).toHaveLength(1);
		await call("PUT", `/api/comments/${mine.id}/resolved`, { resolved: true });
		// A reply to a resolved comment makes it open again. Unread items are found by time, so do not
		// reply in the same millisecond as the reading above
		await new Promise((done) => setTimeout(done, 5));
		await call("POST", `/api/comments/${mine.id}/replies`, { body: "もう一か所直しました" }, AI);
		expect((await detail(id)).document).toMatchObject({ openComments: 1, unread: 1 });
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
	const response = await request("/mcp", {
		method: "POST",
		headers: {
			"X-Hikidashi-Actor": AI,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2025-06-18",
		},
		body: JSON.stringify(message),
	});
	const text = await response.text();
	expect(response.status).toBe(200);
	for (const name of ["propose_edits", "push_document", "get_status"]) expect(text).toContain(name);
	expect(text).not.toContain("push_file");
	expect(text).not.toMatch(/"name":"[^"]*(approve|reject|decide|undo)/);
});

it("ブラウザで文書を作り、書いた見出しが題名になり、AI が提案できる", async () => {
	expect((await call("POST", "/api/documents", undefined, AI)).status).toBe(403);
	const response = await call("POST", "/api/documents");
	expect(response.status).toBe(201);
	const { id } = await response.json<{ id: string }>();
	expect((await detail(id)).document).toMatchObject({
		title: "",
		sourceHost: "",
		format: "markdown",
	});
	const save = (before: string, after: string) =>
		call("POST", `/api/documents/${id}/edits`, { edits: [{ before, after, at: 0 }] });
	expect((await save("", "最初の行\n\n本文。\n")).status).toBe(200);
	expect((await detail(id)).document.title).toBe("最初の行");
	expect((await save("最初の行", "# 見出し")).status).toBe(200);
	expect((await detail(id)).document.title).toBe("見出し");
	const edit = { before: "本文。", after: "直した本文。" };
	expect((await call("POST", `/api/documents/${id}/proposals`, { edit }, AI)).status).toBe(200);
	const status = await (await call("GET", `/api/documents/${id}/status`)).json<DocumentStatus>();
	expect(status.humanEdits.map((h) => h.version)).toEqual([3]);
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

const markdown = async (content: string) => {
	const sourcePath = `/tmp/${crypto.randomUUID()}.md`;
	const push = (body: string, baseVersion: number | null, more: Partial<PushRequest> = {}) =>
		call(
			"POST",
			"/api/push",
			{
				sourceHost: "server1",
				sourcePath,
				title: "題",
				format: "markdown",
				content: body,
				assets: [],
				baseVersion,
				...more,
			},
			AI,
		);
	const { id } = await (await push(content, null)).json<{ id: string }>();
	return { id, push };
};
const suggest = (id: string, before: string, after: string) =>
	call("POST", `/api/documents/${id}/suggestions`, { edits: [{ before, after }] });

it("AI が push しても、人が提案モードで加えた文の位置を見失わない", async () => {
	const { id, push } = await markdown("期間9か月とする。\n予算は上限とする。\n");
	await suggest(id, "予算は上限とする。", "予算は上限とする。（予備費を含む）");
	await push("期間は9か月とする。\n予算は上限とする。\n", 1);
	const [proposal] = (await detail(id)).proposals;
	expect(proposal?.edit).toMatchObject({ before: "", after: "（予備費を含む）" });
	expect((await decide(proposal?.id ?? "", "approved")).status).toBe(200);
	expect((await latest(id)).content).toBe(
		"期間は9か月とする。\n予算は上限とする。（予備費を含む）\n",
	);
});

it("同じ位置に加えた提案は、承認した順によらず、新しいものが前になる", async () => {
	for (const order of [
		[0, 1],
		[1, 0],
	]) {
		const { id } = await markdown("項目一\n");
		await suggest(id, "項目一", "項目一漢字");
		await suggest(id, "項目一", "項目一Z");
		const { proposals } = await detail(id);
		expect(proposals.map((p) => p.edit?.after)).toEqual(["漢字", "Z"]);
		for (const i of order) {
			expect((await decide(proposals[i]?.id ?? "", "approved")).status).toBe(200);
		}
		expect((await latest(id)).content).toBe("項目一Z漢字\n");
	}
});

it("人の書き換えを消す push は拒否し、その箇所を返す。許可すれば受け付ける", async () => {
	const base = "# 題\n\n一つ目の文。\n\n二つ目の文。\n\n三つ目の文。\n";
	const { id, push } = await markdown(base);
	const save = (before: string, after: string) =>
		call("POST", `/api/documents/${id}/edits`, { edits: [edit(before, after)] });
	expect((await save("一つ目の文。", "人が直した文。")).status).toBe(200);
	await suggest(id, "二つ目の文。", "二つ目の文を人が提案で直した。");
	const [own] = (await detail(id)).proposals;
	expect((await decide(own?.id ?? "", "approved")).status).toBe(200);
	const stale = `${base}\nAIが加えた文。\n`;
	const refused = await push(stale, 3);
	expect(refused.status).toBe(409);
	const refusal = await refused.json<UserEdits>();
	expect(refusal).toMatchObject({ error: "user_edits", id, currentVersion: 3, images: [] });
	expect(refusal.edits).toMatchObject([
		{ version: 2, line: 3, oldText: "一つ目の", newText: "人が直した", after: expect.any(String) },
		{ version: 3, line: 5 },
	]);
	expect((await detail(id)).document.latestVersion).toBe(3);

	const { content } = await latest(id);
	expect((await push(`${content}\nAIが加えた文。\n`, 3)).status).toBe(200);
	// Edits from before the last push count as well, because a file can be regenerated from an old source
	expect((await push(stale, 4)).status).toBe(409);
	const forced = await push(stale, 4, { discardUserEdits: true });
	const { discarded } = await forced.json<PushResult>();
	expect(discarded?.edits.map((e) => e.line)).toEqual([3, 5]);
	// Once they are gone, they do not come up again
	expect((await push(`${stale}\nさらに加えた文。\n`, 5)).status).toBe(200);
});

it("AI の提案の承認と、取り消した書き換えは、push の拒否の理由にしない", async () => {
	const base = "一つ目の文。\n\n二つ目の文。\n";
	const { id, push } = await markdown(base);
	const ai = await propose(id, { edit: edit("一つ目", "最初") });
	await decide(ai.body.id, "approved");
	await suggest(id, "二つ目の文。", "人の文。");
	const own = (await detail(id)).proposals.find((p) => p.mine);
	await decide(own?.id ?? "", "approved");
	expect((await push(`${base}\n加えた文。\n`, 3)).status).toBe(409);
	await reopen(own?.id ?? "");
	expect((await push(`${base}\n加えた文。\n`, 4)).status).toBe(200);
});

it("人が差し替えた画像を元に戻す push は拒否する", async () => {
	const [old, replaced] = [await upload("古い図"), await upload("人の図")];
	const cases = [
		{ source: "img/a.png", ref: "img/a.png" },
		{ source: "img/R&amp;D%281%29.png", ref: "img/R&D(1).png" },
	];
	for (const { source, ref } of cases) {
		const sourcePath = `/tmp/${crypto.randomUUID()}.html`;
		const push = (content: string, hashes: Record<string, string>, baseVersion: number | null) => {
			const body = { sourceHost: "server1", sourcePath, title: "題", format: "html", content };
			const assets = Object.entries(hashes).map(([name, hash]) => ({ ...old, ref: name, hash }));
			return call("POST", "/api/push", { ...body, assets, baseVersion }, AI);
		};
		const content = `<p>文</p><img src="${source}">`;
		const { id } = await (await push(content, { [ref]: old.hash }, null)).json<{ id: string }>();
		const input = { edits: [], assets: [{ ...replaced, ref }] };
		expect((await call("POST", `/api/documents/${id}/edits`, input)).status).toBe(200);
		const next = content.replace("文", "新しい文");
		// The same picture in another place does not make up for it
		const others: Array<Record<string, string>> = [{}, { "img/b.png": replaced.hash }];
		for (const more of others) {
			const refused = await push(next, { [ref]: old.hash, ...more }, 2);
			expect(refused.status).toBe(409);
			expect(await refused.json()).toMatchObject({ error: "user_edits", edits: [], images: [ref] });
		}
		const renamed = next.replace(source, "img/new.png");
		expect((await push(renamed, { "img/new.png": replaced.hash }, 2)).status).toBe(200);
		// It is still the user's image under the new name
		const stale = await push(next, { [ref]: old.hash }, 3);
		expect(await stale.json()).toMatchObject({ error: "user_edits", images: ["img/new.png"] });
	}
});

it("人が動かして差し替えた埋め込み画像は、push で参照名が変わっても同じ画像として扱う", async () => {
	const [old, mine] = [await upload("古い図"), await upload("人の図".repeat(3000))];
	const refOf = (hash: string) => `hikidashi-blob:${hash},image/png,`;
	const { id, push } = await create("<p>文</p>");
	const [ref, renamed] = [refOf(old.hash), refOf(mine.hash)];
	const [one, two] = [`<img src="${ref}">`, "<p>前</p>\n<p>後</p>\n"];
	expect((await push(`${one}\n${two}`, 1, { assets: [{ ...old, ref }] })).status).toBe(200);
	const save = (edits: Array<{ before: string; after: string }>, assets: unknown[]) =>
		call("POST", `/api/documents/${id}/edits`, { edits, assets });
	const moved = [edit(`${one}\n`, ""), edit("<p>後</p>\n", `<p>後</p>\n${one}\n${one}\n`)];
	expect((await save(moved, [])).status).toBe(200);
	expect((await save([], [{ ...mine, ref }])).status).toBe(200);
	const pulled = (await latest(id)).content.replaceAll(ref, renamed);
	const assets = [{ ...mine, ref: renamed }];
	const next = `${pulled}<p>加えた文</p>\n`;
	// Both places have to show the user's image
	const partly = next.replace(renamed, ref);
	const refused = await push(partly, 4, { assets: [...assets, { ...old, ref }] });
	expect(await refused.json()).toMatchObject({ error: "user_edits", edits: [], images: [ref] });
	expect((await push(next, 4, { assets })).status).toBe(200);
	const again = await push(partly, 5, { assets: [...assets, { ...old, ref }] });
	expect(await again.json()).toMatchObject({ error: "user_edits", images: [renamed] });
	const stale = await push(`${one}\n${two}`, 5, { assets: [{ ...old, ref }] });
	const { edits } = await stale.json<UserEdits>();
	expect(edits.some((e) => e.newText.includes(renamed))).toBe(true);
});

it("人の画像の名前を振り直し、元の名前に新しい画像を置く push は受け付ける", async () => {
	const [old, mine, fresh] = [await upload("一"), await upload("人"), await upload("新")];
	const { id, push } = await create("<p>文</p>");
	const content = '<img src="img/1.png">';
	expect((await push(content, 1, { assets: [{ ...old, ref: "img/1.png" }] })).status).toBe(200);
	const input = { edits: [], assets: [{ ...mine, ref: "img/1.png" }] };
	expect((await call("POST", `/api/documents/${id}/edits`, input)).status).toBe(200);
	const second = { ...mine, ref: "img/2.png" };
	const next = `${content}<img src="img/2.png">`;
	const stale = await push(next, 3, { assets: [{ ...old, ref: "img/1.png" }, second] });
	expect(stale.status).toBe(409);
	const renumbered = await push(next, 3, { assets: [{ ...fresh, ref: "img/1.png" }, second] });
	expect(renumbered.status).toBe(200);
});

it("人が小さい画像に差し替えたあと、本文に埋め込んだまま push できる", async () => {
	const [old, small] = [await upload("古い図"), await upload("小さい図")];
	const ref = `hikidashi-blob:${old.hash},image/png,`;
	const { id, push } = await create("<p>文</p>");
	const content = `<p>文</p><img src="${ref}">`;
	expect((await push(content, 1, { assets: [{ ...old, ref }] })).status).toBe(200);
	const input = { edits: [], assets: [{ ...small, ref }] };
	expect((await call("POST", `/api/documents/${id}/edits`, input)).status).toBe(200);
	const blob = await call("GET", `/api/blobs/${small.hash}`);
	const data = toBase64(new Uint8Array(await blob.arrayBuffer()));
	const next = `<p>新しい文</p><img src="data:image/png;base64,${data}">`;
	expect((await push(next.replace(data, "AAAA"), 3)).status).toBe(409);
	expect((await push(next, 3)).status).toBe(200);
	// It is no longer among the assets of the version, but it is still the user's image
	const stale = await push(content, 4, { assets: [{ ...old, ref }] });
	expect(await stale.json()).toMatchObject({
		error: "user_edits",
		images: [`data:image/png;base64,${data}`],
	});
});

it("CRLF の Markdown は LF にそろえ、HTML はそのまま保存する", async () => {
	const { id, push } = await markdown("一行目。\r\n二行目。\r\n");
	expect((await latest(id)).content).toBe("一行目。\n二行目。\n");
	const again = await push("一行目。\r\n二行目。\r\n", 1);
	expect(await again.json()).toMatchObject({ version: 1, unchanged: true });
	const html = await create("<p>一</p>\r\n<p>二</p>");
	expect((await latest(html.id)).content).toBe("<p>一</p>\r\n<p>二</p>");
});

const tool = async (name: string, args: Record<string, unknown>) => {
	const response = await request("/mcp", {
		method: "POST",
		headers: {
			"X-Hikidashi-Actor": AI,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2025-06-18",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
	const text = await response.text();
	const data = JSON.parse(text.replace(/^[\s\S]*?^data: /m, "")) as {
		result?: { isError?: boolean; content: Array<{ text: string }> };
		error?: { message: string };
	};
	return {
		isError: data.error !== undefined || data.result?.isError === true,
		text: data.error?.message ?? data.result?.content[0]?.text ?? "",
	};
};

it("/mcp の push_document は、人の書き換えを消す本文を断り、戻す箇所を返す", async () => {
	const name = `${crypto.randomUUID()}.md`;
	const input = { name, format: "markdown", content: "# 題\n\n古い文。\n" };
	const { id } = JSON.parse((await tool("push_document", input)).text) as { id: string };
	const edits = [edit("古い文。", "人が直した文。")];
	await call("POST", `/api/documents/${id}/edits`, { edits });
	const stale = { ...input, content: `${input.content}\n加えた文。\n`, base_version: 2 };
	const refused = await tool("push_document", stale);
	expect(refused.isError).toBe(true);
	expect(refused.text).toMatch(
		/which you can read with read_document, and then push again with base_version set to 2\./,
	);
	const { human_edits } = JSON.parse(refused.text.slice(refused.text.indexOf("{")));
	expect(human_edits).toMatchObject([
		{ version: 2, line: 3, old_text: "古い", new_text: "人が直した" },
	]);
	const pushed = await tool("push_document", { ...stale, discard_user_edits: true });
	expect(JSON.parse(pushed.text)).toMatchObject({
		version: 3,
		discarded: { edits: [{ line: 3 }] },
	});
});

it("/mcp は、表示できない画像を warnings で知らせ、人が加えた画像を引き継ぐ", async () => {
	const name = `${crypto.randomUUID()}.html`;
	const png = "data:image/png;base64,AAAA";
	const content = `<h1>題</h1><img src="${png}"><img src="img/a.png"><img src="https://example.com/b.png">`;
	const push = async (body: string, version?: number) => {
		const input = { name, format: "html", content: body, base_version: version };
		const { isError, text } = await tool("push_document", input);
		expect(isError).toBe(false);
		return JSON.parse(text) as { id: string; version: number; warnings: string[] };
	};
	const { id, warnings } = await push(content);
	expect(warnings).toEqual([
		expect.stringMatching(/^img\/a\.png: .*data URIs/),
		expect.stringMatching(/^https:\/\/example\.com\/b\.png: /),
	]);
	const asset = await upload("図");
	const added = { before: "<h1>題</h1>", after: `<h1>題</h1><img src="${asset.ref}">` };
	await call("POST", `/api/documents/${id}/edits`, { edits: [added], assets: [asset] });
	const next = await push(`<h1>新しい題</h1><img src="${asset.ref}">`, 2);
	expect(next).toMatchObject({ version: 3, warnings: [] });
	const saved = await (await call("GET", `/api/documents/${id}/versions/3`)).json<Version>();
	expect(saved.assets).toEqual([asset]);

	const text = await tool("push_document", {
		name: `${name}.md`,
		format: "markdown",
		content: "![図](fig.png)\n",
	});
	expect(JSON.parse(text.text)).toMatchObject({ warnings: [expect.stringMatching(/^fig\.png: /)] });
});

it("/mcp は、4MB を超える本文を受け付け、知らない引数と決まらない引用を断る", async () => {
	const name = `${crypto.randomUUID()}.md`;
	const large = "長い本文。\r\n".repeat(320_000);
	const pushed = await tool("push_document", { name, format: "markdown", content: large });
	expect(pushed.isError).toBe(false);
	const { id, warnings } = JSON.parse(pushed.text) as { id: string; warnings: string[] };
	expect(warnings).toEqual([expect.stringContaining("LF")]);

	const unknown = await tool("read_document", { document: id, nextOffsetChars: 5 });
	expect(unknown.isError).toBe(true);
	expect(unknown.text).toContain("Unknown argument: nextOffsetChars");
	expect(unknown.text).toContain("offset_chars");

	const { id: small } = await markdown("# 費用\n\n東の費用。西の費用。\n");
	const many = await tool("add_comment", { document: small, body: "？", quote: "の費用" });
	expect(many.isError).toBe(true);
	expect(many.text).toContain("2 times");
	const one = { document: small, body: "？", quote: "の費用", before: "西" };
	const commented = await tool("add_comment", one);
	expect(JSON.parse(commented.text)).toEqual({
		id: expect.any(String) as string,
		version: 1,
		quote: "の費用",
		before: "費用東の費用。西",
		after: "。",
	});
	expect((await tool("add_comment", { document: small, body: " \n" })).isError).toBe(true);
	expect((await detail(small)).comments[0]?.anchor?.prefix).toBe("費用東の費用。西");
	expect((await tool("add_comment", { ...one, quote: "# 費用" })).isError).toBe(true);
});

describe("続けて行った書き換えを1つの版にまとめる", () => {
	const save = async (id: string, before: string, after: string, at?: number) => {
		const edits = [{ before, after, ...(at === undefined ? {} : { at }) }];
		const response = await call("POST", `/api/documents/${id}/edits`, { edits });
		expect(response.status).toBe(200);
		return (await response.json<{ version: number }>()).version;
	};
	const numbers = async (id: string) => (await detail(id)).versions.map((v) => v.version);
	const events = async (id: string) => {
		const response = await call("GET", "/api/events/log?after=0");
		const { events: all } = await response.json<{ events: ServerEvent[] }>();
		return all.filter((e) => e.documentId === id && e.type === "edited");
	};

	it("版の番号は進み、途中の版は残らない。差分と通知は全部の書き換えを含む", async () => {
		const { id, push } = await create();
		expect(await save(id, "一つ目", "最初")).toBe(2);
		expect(await save(id, "最初の文", "最初の長い文")).toBe(3);
		expect(await save(id, "二つ目", "次")).toBe(4);
		const { versions } = await detail(id);
		expect(versions.map((v) => v.version)).toEqual([4, 1]);
		expect(versions[0]?.edits).toMatchObject([
			{ before: "一つ目の文", after: "最初の長い文" },
			{ before: "二つ目", after: "次" },
		]);
		expect((await events(id)).map((e) => e.text)).toEqual([
			"一つ目の文 → 最初の長い文\n二つ目 → 次",
		]);
		// Says which of the earlier events it replaces
		const [event] = await events(id);
		expect(event?.since).toBe((event?.seq ?? 0) - 2);
		expect((await call("GET", `/api/documents/${id}/versions/3`)).status).toBe(404);
		// The numbers that are missing do not get in the way of protecting the user's edits
		const refused = await push(CONTENT, 4);
		expect(refused.status).toBe(409);
		expect(await refused.json<UserEdits>()).toMatchObject({ error: "user_edits" });
	});

	it("元に戻した書き換えは、AIに伝えない", async () => {
		const { id } = await create();
		await save(id, "一つ目", "最初");
		await save(id, "最初", "一つ目");
		const read = await call("GET", `/api/documents/${id}/status`);
		expect((await read.json<DocumentStatus>()).humanEdits).toEqual([]);
	});

	it("同じ要求をもう一度受け取っても、1回だけ保存する", async () => {
		const { id } = await create();
		for (const [path, count] of [
			["edits", 1],
			["suggestions", 2],
		] as const) {
			const body = {
				request: crypto.randomUUID(),
				edits: [{ before: "一つ目", after: "一つ目A" }],
			};
			const send = async () => (await call("POST", `/api/documents/${id}/${path}`, body)).json();
			expect(await send()).toEqual(await send());
			const { versions, proposals, document } = await detail(id);
			expect([document.latestVersion, versions.length]).toEqual([2, 2]);
			expect(proposals).toHaveLength(count - 1);
		}
		const read = await call("GET", `/api/documents/${id}/versions/2`);
		expect((await read.json<{ content: string }>()).content.match(/A/g)).toHaveLength(1);
	});

	it("応答のなかった提案は、あとから送った提案に置き換わる", async () => {
		const { id } = await create();
		const send = async (body: object) =>
			(await call("POST", `/api/documents/${id}/suggestions`, body)).status;
		const first = { request: "r1", edits: [edit("一つ目", "一つ目お")] };
		expect(await send(first)).toBe(200);
		const replaces = ["r1", "r2"];
		expect(await send({ request: "r3", edits: [edit("一つ目", "一つ目を")], replaces })).toBe(200);
		// The earlier requests may still arrive
		expect(await send(first)).toBe(200);
		expect(await send({ ...first, request: "r2" })).toBe(200);
		const { proposals } = await detail(id);
		expect(proposals.map((p) => p.edit?.after)).toEqual(["を"]);
		// A decision of the user stays
		await call("POST", `/api/proposals/${proposals[0]?.id}/decision`, { decision: "rejected" });
		const edits = [edit("一つ目", "一つ目を"), edit("二つ目", "次")];
		const next = { request: "r4", edits, replaces: ["r3"] };
		expect(await send(next)).toBe(200);
		expect((await detail(id)).proposals).toHaveLength(2);
	});

	it("lost を付けた書き換えは、前後の文が合う場所にだけ入る", async () => {
		const { id } = await create();
		const send = (more: object) => {
			const edits = [{ ...edit("一つ目", "最初"), prefix: "別の前文", ...more }];
			return call("POST", `/api/documents/${id}/edits`, { edits });
		};
		expect((await send({ lost: true })).status).toBe(409);
		expect((await send({})).status).toBe(200);
	});

	it("まとめた書き換えが1回の上限より長くても読み出せる", async () => {
		const { id } = await create();
		await save(id, "一つ目", `一つ目${"あ".repeat(150_000)}`);
		await save(id, "一つ目", `一つ目${"い".repeat(150_000)}`);
		const { versions } = await detail(id);
		expect(versions.map((v) => v.version)).toEqual([3, 1]);
		expect(versions[0]?.edits[0]?.after.length).toBeGreaterThan(300_000);
		const read = await call("GET", `/api/documents/${id}`);
		expect(documentDetailSchema.safeParse(await read.json()).success).toBe(true);
	});

	it("内容の変わらない push が返した版は残す", async () => {
		const { id, push } = await create();
		await save(id, "一つ目", "最初");
		await save(id, "最初", "一つ目");
		const same = await push(CONTENT, 1);
		expect(await same.json()).toMatchObject({ version: 3, unchanged: true });
		await save(id, "一つ目", "初回");
		expect(await numbers(id)).toEqual([4, 3, 1]);
	});

	it("AIが見た版、古い版、ほかの操作が間に入った版は残す", async () => {
		const { id, push } = await create();
		await save(id, "一つ目", "最初");
		await call("GET", `/api/documents/${id}/status`, undefined, AI);
		await save(id, "最初", "はじめ");
		expect(await numbers(id)).toEqual([3, 2, 1]);
		// The AI can still push based on what it saw, and is told about the conflict
		expect((await push(CONTENT, 2)).status).toBe(409);
		await save(id, "はじめ", "初回");
		// The refusal told the AI about version 3
		expect(await numbers(id)).toEqual([4, 3, 2, 1]);
		await sql("UPDATE versions SET created_at = created_at - 600000 WHERE document_id = ?", id);
		await save(id, "初回", "第一");
		expect(await numbers(id)).toEqual([5, 4, 3, 2, 1]);
		const { body } = await propose(id, { edit: edit("二つ目", "次") });
		await call("POST", `/api/proposals/${body.id}/decision`, { decision: "approved" });
		await save(id, "第一", "最初");
		expect(await numbers(id)).toEqual([7, 6, 5, 4, 3, 2, 1]);
	});

	it("まとめた版の前後にある提案の承認を取り消せる。コメントと提案は新しい版を指す", async () => {
		const { id } = await create();
		await save(id, "一つ目", "最初");
		const comment = { body: "確認", anchor: null };
		await call("POST", `/api/documents/${id}/comments`, comment);
		const { body } = await propose(id, { edit: edit("二つ目", "次") });
		await save(id, "最初の", "最初の短い");
		const now = await detail(id);
		expect(now.comments[0]?.version).toBe(3);
		expect(now.proposals[0]?.baseVersion).toBe(3);
		await call("POST", `/api/proposals/${body.id}/decision`, { decision: "approved" });
		await save(id, "最初", "はじめ");
		await save(id, "はじめ", "冒頭");
		expect(await numbers(id)).toEqual([6, 4, 3, 1]);
		expect((await call("POST", `/api/proposals/${body.id}/reopen`)).status).toBe(200);
		expect((await latest(id)).content).toBe("<p>冒頭の短い文。</p><p>二つ目の文。</p>");
	});
});
