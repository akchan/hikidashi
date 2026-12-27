// Logs in through Cloudflare Access Managed OAuth (Device Authorization Grant, RFC 8628)
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { connectionError } from "./errors.ts";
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
		throw new Error(`${step} failed (HTTP ${response.status}, the response was not JSON)`);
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
		super(`${step} failed (${[`HTTP ${status}`, code, description].filter(Boolean).join(": ")})`);
		this.code = code;
	}
}

const post = (url: string, params: Record<string, string>): Promise<Response> =>
	fetch(url, { method: "POST", body: new URLSearchParams(params), redirect: "error" });

function requireEndpointUrl(value: string, label: string, allowHttp: boolean): string {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new Error(`Invalid ${label} URL returned by the login service`);
	}
	if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:" && isLocal(parsed.origin))) {
		throw new Error(`The login service returned a non-HTTPS ${label} URL`);
	}
	return parsed.href;
}

async function discover(url: string): Promise<z.infer<typeof metadataSchema>> {
	const response = await fetch(new URL("/.well-known/oauth-authorization-server", url), {
		redirect: "error",
	}).catch((error: unknown) => {
		throw connectionError(url, error instanceof Error ? (error.cause ?? error) : error);
	});
	const metadata = await parse("Finding the login service", response, metadataSchema);
	const allowHttp = isLocal(url);
	return {
		token_endpoint: requireEndpointUrl(metadata.token_endpoint, "token_endpoint", allowHttp),
		registration_endpoint: requireEndpointUrl(
			metadata.registration_endpoint,
			"registration_endpoint",
			allowHttp,
		),
		device_authorization_endpoint: requireEndpointUrl(
			metadata.device_authorization_endpoint,
			"device_authorization_endpoint",
			allowHttp,
		),
	};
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
		"Starting the login",
		await post(metadata.device_authorization_endpoint, { client_id: clientId, resource: url }),
		deviceSchema,
	);
	const allowHttp = isLocal(url);
	const verificationUrl = requireEndpointUrl(
		device.verification_uri_complete ?? device.verification_uri,
		"verification_uri",
		allowHttp,
	);
	print("Open this URL in your browser, check that the code matches, and approve the login.");
	print(`  URL:  ${verificationUrl}`);
	print(`  Code: ${device.user_code}`);

	let interval = device.interval;
	const deadline = Date.now() + device.expires_in * 1000;
	while (Date.now() < deadline) {
		await sleep(interval * 1000);
		try {
			const token = await parse(
				"Logging in",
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
	throw new Error("The code has expired. Run login again");
}

async function register(endpoint: string): Promise<string> {
	const response = await fetch(endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		redirect: "error",
		body: JSON.stringify({
			client_name: `hikidashi (${hostname()})`,
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", DEVICE_GRANT, "refresh_token"],
			response_types: ["code"],
			// Unused, but Access requires it for registration
			redirect_uris: ["http://127.0.0.1/callback"],
		}),
	});
	return (await parse("Registering the client", response, z.object({ client_id: z.string() }))).client_id;
}

/**
 * Returns a usable access token, refreshing it if it is about to expire. Returns undefined if not
 * logged in
 */
export async function accessToken(url: string, rejected?: string): Promise<string | undefined> {
	const usable = (c: Credentials | undefined): boolean =>
		c !== undefined && c.accessToken !== rejected && c.expiresAt - EXPIRY_MARGIN > Date.now();
	const current = (await readStore<Config>("config")).credentials?.[url];
	if (!current || usable(current)) return current?.accessToken;

	// The refresh token changes every time it is used, so never refresh concurrently
	return withLock("config", async () => {
		const latest = (await readStore<Config>("config")).credentials?.[url];
		if (!latest || usable(latest)) return latest?.accessToken;
		if (!latest.refreshToken) throw new Error(`Your login has expired. Run: hikidashi login ${url}`);
		const metadata = await discover(url);
		try {
			const token = await parse(
				"Renewing the login",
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
				throw new Error(`Your login has expired. Run: hikidashi login ${url}`);
			}
			throw error;
		}
	});
}

/**
 * Allows http only for local servers (hikidashi serve and cf dev). Local servers do not support
 * https, so http is assumed for them if the scheme is omitted
 */
export function normalizeUrl(value: string): string {
	const hasScheme = /^https?:\/\//i.test(value);
	const text = hasScheme ? value : `https://${value}`;
	if (!URL.canParse(text)) throw new Error(`${value} is not a valid URL`);
	const parsed = new URL(text);
	const url = !hasScheme && isLocal(parsed.origin) ? new URL(`http://${value}`) : parsed;
	if (url.protocol !== "https:" && !isLocal(url.origin)) throw new Error("Specify an https URL");
	return url.origin;
}

export const isLocal = (url: string): boolean =>
	["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
