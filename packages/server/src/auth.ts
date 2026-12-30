import { ACTOR_HEADER, actorSchema, type Me } from "@hikidashi/core";
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

export type AuthConfig = {
	teamDomain: string;
	audience: string;
	localDev: boolean;
	/** Optional owner email address. When set, user JWTs with any other email are rejected */
	allowedEmail?: string;
};
type DeniedStatus = 400 | 401 | 403 | 500 | 503;
export type AuthResult = { ok: true; me: Me } | { ok: false; status: DeniedStatus; error: string };

export const NEEDS_ACTOR = `The ${ACTOR_HEADER} header must name the client, for example claude-code@server1`;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const isLocalHost = (url: string): boolean => LOCAL_HOSTS.has(new URL(url).hostname);
export const denied = (status: DeniedStatus, error: string): AuthResult => ({
	ok: false,
	status,
	error,
});

/**
 * A request counts as a browser only if its JWT has an email address and no oauth claim, and it
 * carries no actor name.
 */
export function identify(payload: JWTPayload, actor: string | null): AuthResult {
	const email =
		typeof payload["email"] === "string" && payload["email"] !== "" ? payload["email"] : undefined;
	const oauth = payload["oauth"] !== undefined;
	const isBrowser = !oauth && email !== undefined && actor === null;
	if (isBrowser) return { ok: true, me: { kind: "browser", name: email, oauth } };
	const parsed = actorSchema.safeParse(actor);
	if (!parsed.success) return denied(400, NEEDS_ACTOR);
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

class KeysUnavailable extends Error {}
/** Tells a failure to load the keys apart from a JWT that does not match any of them */
const loading =
	(keys: JWTVerifyGetKey): JWTVerifyGetKey =>
	async (header, token) => {
		try {
			return await keys(header, token);
		} catch (error) {
			const isTokenAtFault =
				error instanceof errors.JWKSNoMatchingKey ||
				error instanceof errors.JWKSMultipleMatchingKeys ||
				error instanceof errors.JOSENotSupported;
			throw isTokenAtFault ? error : new KeysUnavailable("", { cause: error });
		}
	};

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
		return denied(500, "Cloudflare Access is not configured, so every request is refused");
	const token = request.headers.get("Cf-Access-Jwt-Assertion");
	if (!token) return denied(401, "The Cloudflare Access JWT is missing");
	try {
		const { payload } = await jwtVerify(token, loading(keys ?? keysOf(config.teamDomain)), {
			issuer: config.teamDomain,
			audience: config.audience,
			algorithms: ["RS256"],
		});
		const allowed = config.allowedEmail?.trim().toLowerCase();
		if (allowed) {
			const email =
				typeof payload["email"] === "string" ? payload["email"].trim().toLowerCase() : "";
			// Service tokens have no email claim; reject any user JWT whose email does not match
			if (email !== "" && email !== allowed) {
				return denied(403, "This user is not allowed to access this server");
			}
		}
		return identify(payload, actor);
	} catch (error) {
		if (error instanceof KeysUnavailable) {
			console.error("Could not load the Cloudflare Access keys", error.cause);
			return denied(503, "The Cloudflare Access keys could not be loaded. Try again later");
		}
		return denied(403, "The Cloudflare Access JWT is not valid");
	}
}
