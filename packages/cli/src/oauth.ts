// Cloudflare Access の Managed OAuth（Device Authorization Grant、RFC 8628）でログインする
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { readStore, updateStore, withLock, type Config, type Credentials } from "./store.ts";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const EXPIRY_MARGIN = 30_000;

const metadataSchema = z.object({
	token_endpoint: z.url(),
	registration_endpoint: z.url(),
	device_authorization_endpoint: z.url(),
});
const deviceSchema = z.object({
	device_code: z.string(),
	user_code: z.string(),
	verification_uri: z.string(),
	verification_uri_complete: z.string().optional(),
	expires_in: z.number(),
	interval: z.number().default(5),
});
const tokenSchema = z.object({
	access_token: z.string(),
	refresh_token: z.string().optional(),
	expires_in: z.number().default(0),
});
const errorSchema = z.object({ error: z.string(), error_description: z.string().optional() });

async function parse<T>(step: string, response: Response, schema: z.ZodType<T>): Promise<T> {
	const text = await response.text();
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new Error(`${step}に失敗しました（HTTP ${response.status}、JSON 以外の応答）`);
	}
	if (!response.ok) {
		const { data } = errorSchema.safeParse(body);
		throw new OAuthError(step, response.status, data?.error ?? "", data?.error_description ?? "");
	}
	return schema.parse(body);
}

class OAuthError extends Error {
	readonly code: string;
	constructor(step: string, status: number, code: string, description: string) {
		super(`${step}に失敗しました（HTTP ${status} ${[code, description].filter(Boolean).join("：")}）`);
		this.code = code;
	}
}

const post = (url: string, params: Record<string, string>): Promise<Response> =>
	fetch(url, { method: "POST", body: new URLSearchParams(params) });

async function discover(url: string): Promise<z.infer<typeof metadataSchema>> {
	const response = await fetch(new URL("/.well-known/oauth-authorization-server", url));
	return parse("ログイン先の確認", response, metadataSchema);
}

function toCredentials(
	clientId: string,
	token: z.infer<typeof tokenSchema>,
	previous?: Credentials,
): Credentials {
	return {
		clientId,
		accessToken: token.access_token,
		refreshToken: token.refresh_token ?? previous?.refreshToken,
		expiresAt: Date.now() + token.expires_in * 1000,
	};
}

const save = (url: string, credentials: Credentials): Promise<void> =>
	updateStore<Config>("config", (current) => ({
		...current,
		url,
		credentials: { ...current.credentials, [url]: credentials },
	}));

export async function login(url: string, print: (line: string) => void): Promise<void> {
	const metadata = await discover(url);
	const known = (await readStore<Config>("config")).credentials?.[url]?.clientId;
	const clientId = known ?? (await register(metadata.registration_endpoint));
	const device = await parse(
		"ログインの開始",
		await post(metadata.device_authorization_endpoint, { client_id: clientId, resource: url }),
		deviceSchema,
	);
	print("手元のブラウザで次の URL を開き、コードを確認して承認してください。");
	print(`  URL：${device.verification_uri_complete ?? device.verification_uri}`);
	print(`  コード：${device.user_code}`);

	let interval = device.interval;
	const deadline = Date.now() + device.expires_in * 1000;
	while (Date.now() < deadline) {
		await sleep(interval * 1000);
		try {
			const token = await parse(
				"ログイン",
				await post(metadata.token_endpoint, {
					client_id: clientId,
					grant_type: DEVICE_GRANT,
					device_code: device.device_code,
				}),
				tokenSchema,
			);
			await withLock("config", () => save(url, toCredentials(clientId, token)));
			return;
		} catch (error) {
			if (!(error instanceof OAuthError)) throw error;
			if (error.code === "slow_down") interval += 5;
			else if (error.code !== "authorization_pending") throw error;
		}
	}
	throw new Error("コードの有効期限が切れました。もう一度 login を実行してください");
}

async function register(endpoint: string): Promise<string> {
	const response = await fetch(endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			client_name: `hikidashi (${hostname()})`,
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", DEVICE_GRANT, "refresh_token"],
			response_types: ["code"],
			// 使わないが、Access の登録では必須
			redirect_uris: ["http://127.0.0.1/callback"],
		}),
	});
	return (await parse("クライアントの登録", response, z.object({ client_id: z.string() }))).client_id;
}

/** 使えるアクセストークンを返す。期限が近ければ更新する。未ログインなら undefined */
export async function accessToken(url: string, rejected?: string): Promise<string | undefined> {
	const usable = (c: Credentials | undefined): boolean =>
		c !== undefined && c.accessToken !== rejected && c.expiresAt - EXPIRY_MARGIN > Date.now();
	const current = (await readStore<Config>("config")).credentials?.[url];
	if (!current || usable(current)) return current?.accessToken;

	// リフレッシュトークンは使うたびに変わるので、同時に更新しない
	return withLock("config", async () => {
		const latest = (await readStore<Config>("config")).credentials?.[url];
		if (!latest || usable(latest)) return latest?.accessToken;
		if (!latest.refreshToken) throw new Error(`ログインの期限が切れました。hikidashi login ${url} を実行してください`);
		const metadata = await discover(url);
		try {
			const token = await parse(
				"ログインの更新",
				await post(metadata.token_endpoint, {
					grant_type: "refresh_token",
					client_id: latest.clientId,
					refresh_token: latest.refreshToken,
				}),
				tokenSchema,
			);
			const next = toCredentials(latest.clientId, token, latest);
			await updateStore<Config>("config", (config) => ({
				...config,
				credentials: { ...config.credentials, [url]: next },
			}));
			return next.accessToken;
		} catch (error) {
			if (error instanceof OAuthError && error.code === "invalid_grant") {
				throw new Error(`ログインの期限が切れました。hikidashi login ${url} を実行してください`);
			}
			throw error;
		}
	});
}

/** http は手元（cf dev）でだけ許す */
export function normalizeUrl(value: string): string {
	const url = new URL(/^https?:\/\//.test(value) ? value : `https://${value}`);
	if (url.protocol !== "https:" && !isLocal(url.origin)) throw new Error("https の URL を指定してください");
	return url.origin;
}

export const isLocal = (url: string): boolean =>
	["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
