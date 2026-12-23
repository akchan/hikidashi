import { env } from "cloudflare:workers";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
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
	it("別のサイトや隔離した枠からの書き込みを拒否する", async () => {
		for (const origin of ["https://evil.example", "null"]) {
			const response = await call(
				"/api/blobs/missing",
				{ method: "POST", headers: { Origin: origin } },
				null,
			);
			expect(response.status).toBe(403);
		}
		const socket = await call(
			"/api/events",
			{ headers: { Origin: "null", Upgrade: "websocket" } },
			null,
		);
		expect(socket.status).toBe(403);
	});
});

it("隔離した枠には制限を付けて返す", async () => {
	const csp = (await call("/frame", {}, null)).headers.get("Content-Security-Policy") ?? "";
	expect(csp).toContain("sandbox allow-scripts;");
	expect(csp).toContain("connect-src 'none'");
	expect(csp).not.toContain("allow-same-origin");
});
