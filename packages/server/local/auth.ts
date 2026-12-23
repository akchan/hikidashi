// 手元で動かすときの認証（DESIGN.md 8章）。
// ブラウザは、serve の端末に出した1回限りの URL で受け取った Cookie、CLI は設定フォルダのトークンを使う。
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { denied, identify, isLocalHost, type AuthResult } from "../src/auth.ts";
import type { LocalStore } from "./storage.ts";

const DAY = 24 * 60 * 60 * 1000;
const CODE_AGE = 10 * 60 * 1000;
/** 使わないまま過ぎたら、ログインし直してもらう時間 */
const SESSION_AGE = 90 * DAY;
/** Cookie の期限はブラウザの上限（400日）にし、実際の期限はサーバーで判定する */
const COOKIE_SECONDS = 400 * 24 * 60 * 60;

const secret = (): string => randomBytes(32).toString("base64url");
const hashOf = (value: string): string => createHash("sha256").update(value).digest("hex");
const isSame = (a: string, b: string): boolean =>
	timingSafeEqual(Buffer.from(hashOf(a)), Buffer.from(hashOf(b)));

const HOW_TO_LOGIN =
	"hikidashi serve を動かしている端末で Enter キーを押すと、ログイン用の URL が出ます";

export class LocalAuth {
	readonly #store: LocalStore;
	readonly #token: string;
	readonly #cookie: string;
	#code: { hash: string; expiresAt: number } | undefined;

	constructor(store: LocalStore, token: string) {
		this.#store = store;
		this.#token = token;
		// Cookie はポートが違っても共有されるので、転送した別のサーバーと名前が重ならないようにする
		let id = store.setting("server_id");
		if (id === undefined) store.saveSetting("server_id", (id = randomBytes(6).toString("hex")));
		this.#cookie = `hikidashi_${id}`;
	}

	/** 1回だけ使えるログイン用のパスを作る。前に作ったものは使えなくなる */
	loginPath(): string {
		const code = secret();
		this.#code = { hash: hashOf(code), expiresAt: Date.now() + CODE_AGE };
		return `/login?code=${code}`;
	}

	login(request: Request): Response {
		const code = new URL(request.url).searchParams.get("code") ?? "";
		const expected = this.#code;
		if (!expected || expected.expiresAt <= Date.now() || hashOf(code) !== expected.hash) {
			return loginPage(403, "このログイン用の URL は、使用済みか期限切れです");
		}
		this.#code = undefined;
		const session = secret();
		const now = Date.now();
		this.#store.deleteSessionsBefore(now - SESSION_AGE);
		this.#store.saveSession(hashOf(session), now);
		return new Response(null, {
			status: 303,
			headers: {
				Location: "/",
				"Set-Cookie": `${this.#cookie}=${session}; Path=/; Max-Age=${COOKIE_SECONDS}; HttpOnly; SameSite=Lax`,
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
			},
		});
	}

	async authenticate(request: Request): Promise<AuthResult> {
		if (!isLocalHost(request.url)) return denied(403, "localhost 以外の名前では使えません");
		const actor = request.headers.get("X-Hikidashi-Actor");
		const authorization = request.headers.get("Authorization");
		if (authorization !== null) {
			const token = /^Bearer (.+)$/i.exec(authorization)?.[1] ?? "";
			if (!isSame(token, this.#token)) return denied(401, "トークンが正しくありません");
			// oauth を付けると、識別名を外してもブラウザとはみなされない
			return identify({ email: "local", oauth: {} }, actor);
		}
		if (!this.#hasSession(request)) return denied(401, `ログインしていません。${HOW_TO_LOGIN}`);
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

/** ログインしていないブラウザに見せるページ */
export const loginPage = (status: 401 | 403, message: string): Response =>
	new Response(
		`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>hikidashi</title>
<style>body{font:16px/1.8 system-ui,sans-serif;max-width:36rem;margin:20vh auto;padding:0 1.5rem}</style>
<p><strong>${message}</strong></p><p>${HOW_TO_LOGIN}。端末がなければ、serve を起動し直してください。</p></html>`,
		{
			status,
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy":
					"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			},
		},
	);
