// Authentication for running locally.
// Browsers use a cookie obtained through the one-time URL that serve prints in the terminal, and
// the CLI uses the token in the config folder.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { loginSteps } from "@hikidashi/core";
import { denied, identify, isLocalHost, type AuthResult } from "../src/auth.ts";
import type { LocalStore } from "./storage.ts";

const DAY = 24 * 60 * 60 * 1000;
const CODE_AGE = 10 * 60 * 1000;
/** How long a session can go unused before the user has to log in again */
const SESSION_AGE = 90 * DAY;
/**
 * The cookie lasts as long as browsers allow (400 days). The server decides when the session
 * actually expires
 */
const COOKIE_SECONDS = 400 * 24 * 60 * 60;

const secret = (): string => randomBytes(32).toString("base64url");
const hashOf = (value: string): string => createHash("sha256").update(value).digest("hex");
const isSame = (a: string, b: string): boolean =>
	timingSafeEqual(Buffer.from(hashOf(a)), Buffer.from(hashOf(b)));

const HOW_TO_LOGIN =
	"To get a login URL, press Enter in the terminal where hikidashi serve is running";

const toDocuments = (headers: Record<string, string> = {}): Response =>
	new Response(null, {
		status: 303,
		headers: {
			Location: "/",
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			...headers,
		},
	});

export class LocalAuth {
	readonly #store: LocalStore;
	readonly #token: string;
	readonly #cookie: string;
	#code: { hash: string; expiresAt: number } | undefined;

	constructor(store: LocalStore, token: string) {
		this.#store = store;
		this.#token = token;
		// Cookies are shared across ports, so make sure the name does not clash with that of another
		// forwarded server
		let id = store.setting("server_id");
		if (id === undefined) store.saveSetting("server_id", (id = randomBytes(6).toString("hex")));
		this.#cookie = `hikidashi_${id}`;
	}

	/** Creates a login path that works only once. Any path created earlier stops working */
	loginPath(): string {
		const code = secret();
		this.#code = { hash: hashOf(code), expiresAt: Date.now() + CODE_AGE };
		return `/login?code=${code}`;
	}

	login(request: Request): Response {
		const code = new URL(request.url).searchParams.get("code") ?? "";
		const expected = this.#code;
		if (
			!expected ||
			expected.expiresAt <= Date.now() ||
			!timingSafeEqual(Buffer.from(hashOf(code)), Buffer.from(expected.hash))
		) {
			// Opening a used URL again is harmless in a browser that is already logged in
			if (this.#hasSession(request)) return toDocuments();
			return loginPage(request, "used");
		}
		this.#code = undefined;
		const session = secret();
		const now = Date.now();
		this.#store.deleteSessionsBefore(now - SESSION_AGE);
		this.#store.saveSession(hashOf(session), now);
		return toDocuments({
			"Set-Cookie": `${this.#cookie}=${session}; Path=/; Max-Age=${COOKIE_SECONDS}; HttpOnly; SameSite=Lax`,
		});
	}

	async authenticate(request: Request): Promise<AuthResult> {
		if (!isLocalHost(request.url))
			return denied(403, "This server can only be used through localhost");
		const actor = request.headers.get("X-Hikidashi-Actor");
		const authorization = request.headers.get("Authorization");
		if (authorization !== null) {
			const token = /^Bearer (.+)$/i.exec(authorization)?.[1] ?? "";
			if (!isSame(token, this.#token)) return denied(401, "The token is not valid");
			// With oauth set, a request is not treated as a browser even if it omits the actor name
			return identify({ email: "local", oauth: {} }, actor);
		}
		if (!this.#hasSession(request)) return denied(401, `Not logged in. ${HOW_TO_LOGIN}`);
		return identify({ email: "local" }, actor);
	}

	#hasSession(request: Request): boolean {
		const prefix = `${this.#cookie}=`;
		const session = (request.headers.get("Cookie") ?? "")
			.split(/;\s*/)
			.find((part) => part.startsWith(prefix))
			?.slice(prefix.length);
		if (!session) return false;
		const hash = hashOf(session);
		const usedAt = this.#store.sessionUsedAt(hash);
		const now = Date.now();
		if (usedAt === undefined || usedAt < now - SESSION_AGE) return false;
		if (usedAt < now - DAY) this.#store.saveSession(hash, now);
		return true;
	}
}

const LOGIN_PAGE = {
	ja: {
		missing: "ログインが必要です（401）",
		used: "このログイン用の URL は、使用済みか期限切れです",
		intro:
			"このページを開くには、ログイン用の URL が必要です。URL は1回だけ使え、10分で期限が切れます。",
	},
	en: {
		missing: "You need to log in (401)",
		used: "This login URL has already been used or has expired",
		intro:
			"To open this page, you need a login URL. Each URL works once and expires in 10 minutes.",
	},
};

/** Page shown to a browser that is not logged in */
export function loginPage(request: Request, reason: "missing" | "used"): Response {
	const languages = request.headers.get("Accept-Language") ?? "";
	const language =
		/(?:^|,)\s*(ja|en)\b/i.exec(languages)?.[1]?.toLowerCase() === "ja" ? "ja" : "en";
	const text = LOGIN_PAGE[language];
	const steps = loginSteps(new URL(request.url).port || "80")
		[language].map(
			({ when, what, command }) =>
				`<h2>${when}</h2><p>${what}</p>${command ? `<pre>${command}</pre>` : ""}`,
		)
		.join("\n");
	return new Response(
		`<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>hikidashi</title>
<style>body{font:16px/1.8 system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 1.5rem}h1{font-size:1.25rem}h2{font-size:1rem;margin:1.5rem 0 0}p{margin:0}pre{margin:.5rem 0 0;padding:.5rem .75rem;overflow-x:auto;background:#8882;border-radius:.25rem}</style>
<h1>${text[reason]}</h1><p>${text.intro}</p>
${steps}</html>`,
		{
			status: reason === "used" ? 403 : 401,
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy":
					"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
				"Cache-Control": "no-store",
				Vary: "Accept-Language",
				"X-Content-Type-Options": "nosniff",
			},
		},
	);
}
