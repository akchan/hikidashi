import { env } from "cloudflare:workers";
import { SignJWT, createLocalJWKSet, errors, exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vite-plus/test";
import { app } from "../src/cloudflare.ts";
import { authenticate, identify } from "../src/auth.ts";

const local = { ...env, LOCAL_DEV: "1" } as Env;
const call = (path: string, init: RequestInit = {}, actor: string | null = "test@server1") => {
	const headers = new Headers(init.headers);
	if (actor !== null) headers.set("X-Hikidashi-Actor", actor);
	return app.request(`http://localhost${path}`, { ...init, headers }, local);
};

describe("認証", () => {
	it("設定がなければ、すべて拒否する", async () => {
		const response = await app.request("https://example.com/api/documents", {}, {
			...env,
			LOCAL_DEV: "",
		} as unknown as Env);
		expect(response.status).toBe(500);
	});
	it("手元用の設定でも、localhost 以外は通さない", async () => {
		const response = await app.request("https://example.com/", {}, local);
		expect(response.status).toBe(500);
	});
	it("JWT の署名・宛先・発行元を調べる", async () => {
		const { publicKey, privateKey } = await generateKeyPair("RS256");
		const other = await generateKeyPair("RS256");
		const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: "RS256" }] });
		const config = { teamDomain: "https://t.example", audience: "aud", localDev: false };
		const attempt = async (issuer: string, audience: string, key = privateKey) => {
			const token = await new SignJWT({ email: "a@example.com" })
				.setProtectedHeader({ alg: "RS256" })
				.setIssuer(issuer)
				.setAudience(audience)
				.setExpirationTime("5m")
				.sign(key);
			const request = new Request("https://x.example/", {
				headers: { "Cf-Access-Jwt-Assertion": token },
			});
			return (await authenticate(request, config, keys)).ok;
		};
		expect(await attempt("https://t.example", "aud")).toBe(true);
		expect(await attempt("https://t.example", "other")).toBe(false);
		expect(await attempt("https://other.example", "aud")).toBe(false);
		expect(await attempt("https://t.example", "aud", other.privateKey)).toBe(false);

		// Optional allowedEmail restricts user JWTs to one owner while still permitting service tokens
		const restricted = { ...config, allowedEmail: "A@Example.com" };
		const withPayload = async (payload: Record<string, unknown>, actor?: string) => {
			const token = await new SignJWT(payload)
				.setProtectedHeader({ alg: "RS256" })
				.setIssuer("https://t.example")
				.setAudience("aud")
				.setExpirationTime("5m")
				.sign(privateKey);
			const headers = new Headers({ "Cf-Access-Jwt-Assertion": token });
			if (actor) headers.set("X-Hikidashi-Actor", actor);
			return authenticate(new Request("https://x.example/", { headers }), restricted, keys);
		};
		expect((await withPayload({ email: "a@example.com" })).ok).toBe(true);
		const deniedOther = await withPayload({ email: "other@example.com" });
		expect(deniedOther).toMatchObject({ ok: false, status: 403 });
		expect((await withPayload({}, "ci@runner")).ok).toBe(true);
	});
	it("公開鍵を取得できないときは、JWT の誤りと区別して503を返す", async () => {
		const { publicKey, privateKey } = await generateKeyPair("RS256");
		const config = { teamDomain: "https://t.example", audience: "aud", localDev: false };
		const token = await new SignJWT({ email: "a@example.com" })
			.setProtectedHeader({ alg: "RS256", kid: "new" })
			.setIssuer("https://t.example")
			.setAudience("aud")
			.setExpirationTime("5m")
			.sign(privateKey);
		const attempt = (keys: Parameters<typeof authenticate>[2]) =>
			authenticate(
				new Request("https://x.example/", { headers: { "Cf-Access-Jwt-Assertion": token } }),
				config,
				keys,
			);
		for (const error of [
			new TypeError("Network connection lost"),
			new errors.JWKSTimeout(),
			new errors.JOSEError("Expected 200 OK from the JSON Web Key Set HTTP response"),
		]) {
			expect(await attempt(() => Promise.reject(error))).toMatchObject({ ok: false, status: 503 });
		}
		// None of the keys matches the JWT
		const jwk = { ...(await exportJWK(publicKey)), alg: "RS256", kid: "old" };
		expect(await attempt(createLocalJWKSet({ keys: [jwk] }))).toMatchObject({ status: 403 });
	});
	it("ブラウザ、CLI、Service Token を見分ける", () => {
		const kind = (payload: object, actor: string | null) => {
			const result = identify(payload as never, actor);
			return result.ok ? result.me.kind : result.status;
		};
		const email = "a@example.com";
		expect(kind({ email }, null)).toBe("browser");
		expect(kind({ email }, "x@y")).toBe("client");
		expect(kind({ email, oauth: { client_id: "c" } }, null)).toBe(400);
		expect(kind({ email, oauth: { client_id: "c" } }, "x@y")).toBe("client");
		expect(kind({}, null)).toBe(400);
		expect(kind({}, "x@y")).toBe("service");
	});
	it("別のサイトや隔離した枠からの書き込み、Origin のないブラウザ書き込みを拒否する", async () => {
		for (const origin of ["https://evil.example", "null"]) {
			const response = await call(
				"/api/blobs/missing",
				{ method: "POST", headers: { Origin: origin } },
				null,
			);
			expect(response.status).toBe(403);
		}
		// Browser write without Origin or Sec-Fetch-Site: same-origin is rejected
		expect((await call("/api/documents", { method: "POST" }, null)).status).toBe(403);
		expect(
			(
				await call(
					"/api/documents",
					{ method: "POST", headers: { "Sec-Fetch-Site": "cross-site" } },
					null,
				)
			).status,
		).toBe(403);
		expect(
			(
				await call(
					"/api/documents",
					{ method: "POST", headers: { Origin: "http://localhost" } },
					null,
				)
			).status,
		).toBe(201);
		// Mixed-case Upgrade header must still undergo Origin verification
		for (const upgrade of ["websocket", "WebSocket"]) {
			const socket = await call(
				"/api/events",
				{ headers: { Origin: "null", Upgrade: upgrade } },
				null,
			);
			expect(socket.status).toBe(403);
		}
	});
	it("通常の JSON API で上限を超えるリクエストボディを拒否する", async () => {
		const huge = JSON.stringify({ body: "x".repeat(2 * 1024 * 1024 + 1024) });
		const response = await call(
			"/api/documents/nonexistent/comments",
			{ method: "POST", headers: { "Content-Type": "application/json" }, body: huge },
			"test@server1",
		);
		expect(response.status).toBe(413);
	});
});

it("隔離した枠には制限を付けて返す", async () => {
	const csp = (await call("/frame", {}, null)).headers.get("Content-Security-Policy") ?? "";
	expect(csp).toContain("sandbox allow-scripts;");
	expect(csp).toContain("connect-src 'none'");
	expect(csp).not.toContain("allow-same-origin");
	expect(csp).toContain("https://cdn.jsdelivr.net");

	const strict = await app.request("http://localhost/frame", {}, { ...local, NO_CDN: "1" } as Env);
	const strictCsp = strict.headers.get("Content-Security-Policy") ?? "";
	expect(strictCsp).toContain("sandbox allow-scripts;");
	expect(strictCsp).not.toContain("https://");
});
