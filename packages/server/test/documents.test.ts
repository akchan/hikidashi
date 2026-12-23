import { sha256, type PushRequest } from "@hikidashi/core";
import { describe, expect, it } from "vite-plus/test";
import { expire, request, sql } from "./target.ts";

const call = (path: string, init: RequestInit = {}, actor = "test@server1") => {
	const headers = new Headers(init.headers);
	headers.set("X-Hikidashi-Actor", actor);
	return request(path, { ...init, headers });
};
const push = (body: Partial<PushRequest>, actor?: string) =>
	call(
		"/api/push",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				sourceHost: "server1",
				sourcePath: `/tmp/${crypto.randomUUID()}/My Report.html`,
				title: "題",
				format: "html",
				content: "<p>1</p>",
				assets: [],
				baseVersion: null,
				...body,
			} satisfies PushRequest),
		},
		actor,
	);

describe("push", () => {
	it("同じパスは同じ文書の新しい版になり、古い版からの上書きは拒否する", async () => {
		const sourcePath = `/tmp/${crypto.randomUUID()}/My Report.html`;
		const first = await push({ sourcePath });
		expect(first.status).toBe(201);
		const { id } = await first.json<{ id: string }>();
		expect(id).toMatch(/^[a-z0-9]{26}-my-report$/);

		const second = await push({ sourcePath, content: "<p>2</p>", baseVersion: 1 });
		expect(await second.json()).toEqual({ id, version: 2, created: false, unchanged: false });

		const stale = await push({ sourcePath, content: "<p>3</p>", baseVersion: 1 });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ currentVersion: 2, currentContent: "<p>2</p>" });

		const same = await push({ sourcePath, content: "<p>2</p>", baseVersion: 1 });
		expect(await same.json()).toMatchObject({ version: 2, unchanged: true });

		const old = await call(`/api/documents/${id}/versions/1`);
		expect(await old.json()).toMatchObject({ content: "<p>1</p>", actor: "test@server1" });
	});
	it("別のサーバーの同じパスは別の文書にする", async () => {
		const sourcePath = `/tmp/${crypto.randomUUID()}.html`;
		const a = await (await push({ sourcePath })).json<{ id: string }>();
		const b = await (await push({ sourcePath, sourceHost: "server2" })).json<{ id: string }>();
		expect(a.id).not.toBe(b.id);
	});
	it("画像が送られていなければ拒否し、送ったあとは受け付ける", async () => {
		const data = new TextEncoder().encode(crypto.randomUUID());
		const hash = await sha256(data);
		const assets = [{ ref: "a.png", hash, type: "image/png" }];
		expect((await push({ assets })).status).toBe(422);
		const wrong = await call(`/api/blobs/${"0".repeat(64)}`, { method: "PUT", body: data });
		expect(wrong.status).toBe(400);
		expect((await call(`/api/blobs/${hash}`, { method: "PUT", body: data })).status).toBe(204);
		expect((await push({ assets })).status).toBe(201);
		const blob = await call(`/api/blobs/${hash}`);
		expect(blob.headers.get("Content-Type")).toBe("application/octet-stream");
		expect(new Uint8Array(await blob.arrayBuffer())).toEqual(data);
	});
	it("上限に近い画像を保存でき、超えたら拒否する", async () => {
		const data = new Uint8Array(7_500_000).fill(1);
		const hash = await sha256(data);
		expect((await call(`/api/blobs/${hash}`, { method: "PUT", body: data })).status).toBe(204);
		const over = await call(`/api/blobs/${hash}`, {
			method: "PUT",
			body: new Uint8Array(7_500_001),
		});
		expect(over.status).toBe(413);
	});
});

describe("自動削除", () => {
	it("60日たった文書と、他で使われていない画像だけを消す", async () => {
		const DAY = 24 * 60 * 60 * 1000;
		const upload = async () => {
			const data = new TextEncoder().encode(crypto.randomUUID());
			const hash = await sha256(data);
			await call(`/api/blobs/${hash}`, { method: "PUT", body: data });
			return { ref: hash, hash, type: "image/png" };
		};
		const [own, shared] = [await upload(), await upload()];
		const old = await (await push({ assets: [own, shared] })).json<{ id: string }>();
		const kept = await (await push({ assets: [shared] })).json<{ id: string }>();
		const setUpdatedAt = (id: string, days: number) =>
			sql("UPDATE documents SET updated_at = ? WHERE id = ?", Date.now() - days * DAY, id);
		await setUpdatedAt(old.id, 60);
		await setUpdatedAt(kept.id, 59);
		await sql("UPDATE blobs SET created_at = ?", Date.now() - 60 * DAY);
		const next = await expire();
		expect((await call(`/api/documents/${old.id}`)).status).toBe(404);
		expect((await call(`/api/documents/${old.id}/versions/1`)).status).toBe(404);
		expect((await call(`/api/documents/${kept.id}`)).status).toBe(200);
		expect((await call(`/api/blobs/${own.hash}`)).status).toBe(404);
		expect((await call(`/api/blobs/${shared.hash}`)).status).toBe(200);
		expect(Math.abs((next ?? 0) - (Date.now() + DAY))).toBeLessThan(60_000);
	});
});
