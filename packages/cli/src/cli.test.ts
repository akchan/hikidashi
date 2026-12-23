import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { collect } from "./collect.ts";
import { accessToken, normalizeUrl } from "./oauth.ts";
import { localToken, parseRetention } from "./serve.ts";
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
