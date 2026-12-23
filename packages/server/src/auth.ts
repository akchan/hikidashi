import { ACTOR_HEADER, actorSchema, type Me } from "@hikidashi/core";
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

export type AuthConfig = { teamDomain: string; audience: string; localDev: boolean };
export type AuthResult =
	| { ok: true; me: Me }
	| { ok: false; status: 400 | 401 | 403 | 500; error: string };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const isLocalHost = (url: string): boolean => LOCAL_HOSTS.has(new URL(url).hostname);
export const denied = (status: 400 | 401 | 403 | 500, error: string): AuthResult => ({
	ok: false,
	status,
	error,
});

/**
 * ブラウザとみなすのは、JWT に oauth がなく、メールアドレスがあり、識別名も付いていないものだけ（DESIGN.md 8章）。
 */
export function identify(payload: JWTPayload, actor: string | null): AuthResult {
	const email =
		typeof payload["email"] === "string" && payload["email"] !== "" ? payload["email"] : undefined;
	const oauth = payload["oauth"] !== undefined;
	const isBrowser = !oauth && email !== undefined && actor === null;
	if (isBrowser) return { ok: true, me: { kind: "browser", name: email, oauth } };
	const parsed = actorSchema.safeParse(actor);
	if (!parsed.success)
		return denied(400, `${ACTOR_HEADER} ヘッダーに識別名（例：claude-code@server1）が必要です`);
	return {
		ok: true,
		me: { kind: email === undefined ? "service" : "client", name: parsed.data, oauth },
	};
}

let cached: { teamDomain: string; keys: JWTVerifyGetKey } | undefined;
function keysOf(teamDomain: string): JWTVerifyGetKey {
	if (cached?.teamDomain !== teamDomain) {
		cached = { teamDomain, keys: createRemoteJWKSet(new URL("/cdn-cgi/access/certs", teamDomain)) };
	}
	return cached.keys;
}

export async function authenticate(
	request: Request,
	config: AuthConfig,
	keys?: JWTVerifyGetKey,
): Promise<AuthResult> {
	const actor = request.headers.get(ACTOR_HEADER);
	if (config.localDev && isLocalHost(request.url)) {
		return identify({ email: "local" }, actor);
	}
	if (!config.teamDomain || !config.audience)
		return denied(500, "Access の設定がないため、すべてのリクエストを拒否しています");
	const token = request.headers.get("Cf-Access-Jwt-Assertion");
	if (!token) return denied(401, "Access の JWT がありません");
	try {
		const { payload } = await jwtVerify(token, keys ?? keysOf(config.teamDomain), {
			issuer: config.teamDomain,
			audience: config.audience,
			algorithms: ["RS256"],
		});
		return identify(payload, actor);
	} catch {
		return denied(403, "Access の JWT が正しくありません");
	}
}
