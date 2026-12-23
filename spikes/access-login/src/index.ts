import { env } from "cloudflare:workers";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { handleSandbox } from "./sandbox.ts";

const teamDomain: string = env.TEAM_DOMAIN;
const audience: string = env.POLICY_AUD;

const jwks = teamDomain
	? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", teamDomain))
	: undefined;

export default {
	async fetch(request): Promise<Response> {
		// 設定がなければ全リクエストを拒否する（DESIGN.md 8章）
		if (!jwks || !audience) {
			return Response.json({ error: "access is not configured" }, { status: 500 });
		}
		const token = request.headers.get("Cf-Access-Jwt-Assertion");
		if (!token) {
			return Response.json({ error: "missing access jwt" }, { status: 403 });
		}
		try {
			const { payload } = await jwtVerify(token, jwks, {
				issuer: teamDomain,
				audience,
				algorithms: ["RS256"],
			});
			const sandbox = handleSandbox(new URL(request.url));
			if (sandbox) {
				return sandbox;
			}
			return Response.json({
				ok: true,
				claims: Object.keys(payload).toSorted(),
				type: payload["type"],
				hasEmail: typeof payload["email"] === "string",
				// ブラウザのログインには付かず、Managed OAuth のときだけ付く
				oauth: payload["oauth"] ?? null,
				iat: payload.iat,
				exp: payload.exp,
				actor: request.headers.get("X-Hikidashi-Actor"),
				sawAuthorizationHeader: request.headers.has("Authorization"),
			});
		} catch {
			return Response.json({ error: "invalid access jwt" }, { status: 403 });
		}
	},
} satisfies ExportedHandler;
