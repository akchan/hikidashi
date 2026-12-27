// Script for trying out the Device Authorization Grant (RFC 8628) with Managed OAuth.
// Usage: node scripts/login.ts register | login | call | refresh | status
// Token values are never printed.
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const RESOURCE = process.env["HIKIDASHI_VERIFY_URL"] ?? "";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const STATE_DIR = join(homedir(), ".config", "hikidashi-verify");
const STATE_FILE = join(STATE_DIR, "state.json");

type Json = Record<string, unknown>;
type Metadata = {
	token_endpoint: string;
	registration_endpoint: string;
	device_authorization_endpoint: string;
};
type State = {
	clientId?: string;
	accessToken?: string;
	refreshToken?: string;
	expiresAt?: number;
};

async function loadState(): Promise<State> {
	try {
		return JSON.parse(await readFile(STATE_FILE, "utf8")) as State;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return {};
		}
		throw error;
	}
}

async function saveState(state: State): Promise<void> {
	await mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
	await writeFile(STATE_FILE, JSON.stringify(state), { mode: 0o600 });
	await chmod(STATE_FILE, 0o600);
}

async function readBody(response: Response): Promise<Json> {
	const text = await response.text();
	try {
		return JSON.parse(text) as Json;
	} catch {
		return { error: "non_json_response", error_description: text.slice(0, 200) };
	}
}

function describeError(step: string, status: number, body: Json): Error {
	const detail = [body["error"], body["error_description"]].filter(Boolean).join(": ");
	return new Error(`${step} failed (HTTP ${status}) ${detail}`);
}

async function discover(): Promise<Metadata> {
	const response = await fetch(`${RESOURCE}/.well-known/oauth-authorization-server`);
	const body = await readBody(response);
	if (!response.ok) {
		throw describeError("discovery", response.status, body);
	}
	return body as unknown as Metadata;
}

function postForm(url: string, params: Record<string, string>): Promise<Response> {
	return fetch(url, { method: "POST", body: new URLSearchParams(params) });
}

async function register(metadata: Metadata): Promise<string> {
	const state = await loadState();
	if (state.clientId) {
		return state.clientId;
	}
	const base = {
		client_name: `hikidashi-verify (${hostname()})`,
		token_endpoint_auth_method: "none",
		grant_types: [DEVICE_GRANT, "refresh_token"],
	};
	// First check whether registration works without redirect_uris, and add a loopback URI if it does
	// not
	const attempts: Array<Json> = [
		{ ...base, response_types: [] },
		{
			...base,
			grant_types: ["authorization_code", ...base.grant_types],
			response_types: ["code"],
			redirect_uris: ["http://127.0.0.1/callback"],
		},
	];
	let lastError: Error | undefined;
	for (const [index, attempt] of attempts.entries()) {
		const response = await fetch(metadata.registration_endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(attempt),
		});
		const body = await readBody(response);
		if (response.ok && typeof body["client_id"] === "string") {
			const { client_id: clientId, client_secret: secret, ...rest } = body;
			console.log(`登録成功（方式${index + 1}）`, { ...rest, hasSecret: secret !== undefined });
			await saveState({ ...state, clientId });
			return clientId;
		}
		lastError = describeError(`registration ${index + 1}`, response.status, body);
		console.log(lastError.message);
	}
	throw lastError ?? new Error("registration failed");
}

async function storeTokens(state: State, body: Json): Promise<State> {
	const next: State = {
		...state,
		accessToken: body["access_token"] as string,
		refreshToken: (body["refresh_token"] as string | undefined) ?? state.refreshToken,
		expiresAt: Date.now() + Number(body["expires_in"] ?? 0) * 1000,
	};
	await saveState(next);
	console.log("トークンを保存", {
		tokenType: body["token_type"],
		expiresIn: body["expires_in"],
		refreshTokenReturned: typeof body["refresh_token"] === "string",
		refreshTokenRotated:
			state.refreshToken !== undefined && next.refreshToken !== state.refreshToken,
	});
	return next;
}

async function login(): Promise<void> {
	const metadata = await discover();
	const clientId = await register(metadata);
	const response = await postForm(metadata.device_authorization_endpoint, {
		client_id: clientId,
		resource: RESOURCE,
	});
	const body = await readBody(response);
	if (!response.ok) {
		throw describeError("device authorization", response.status, body);
	}
	console.log(`\n開くURL: ${String(body["verification_uri"])}`);
	console.log(`コード:   ${String(body["user_code"])}`);
	console.log(`有効期限: ${String(body["expires_in"])}秒\n承認を待っています...`);
	const link = body["verification_uri_complete"];
	if (process.platform === "darwin" && typeof link === "string" && link.startsWith("https://")) {
		execFile("open", [link]);
	}

	let interval = Number(body["interval"] ?? 5);
	const deadline = Date.now() + Number(body["expires_in"]) * 1000;
	while (Date.now() < deadline) {
		await sleep(interval * 1000);
		const poll = await postForm(metadata.token_endpoint, {
			client_id: clientId,
			grant_type: DEVICE_GRANT,
			device_code: String(body["device_code"]),
		});
		const result = await readBody(poll);
		if (poll.ok) {
			await storeTokens({ ...(await loadState()), clientId }, result);
			await call();
			return;
		}
		if (result["error"] === "slow_down") {
			interval += 5;
		} else if (result["error"] !== "authorization_pending") {
			throw describeError("token", poll.status, result);
		}
	}
	throw new Error("コードの有効期限が切れました");
}

async function call(): Promise<number> {
	const state = await loadState();
	if (!state.accessToken) {
		throw new Error("未ログインです");
	}
	const response = await fetch(RESOURCE, {
		redirect: "manual",
		headers: {
			Authorization: `Bearer ${state.accessToken}`,
			"X-Hikidashi-Actor": `verify@${hostname()}`,
		},
	});
	console.log("Workerの応答", response.status, await readBody(response));
	return response.status;
}

async function refresh(): Promise<void> {
	const metadata = await discover();
	const state = await loadState();
	if (!state.clientId || !state.refreshToken) {
		throw new Error("refresh token がありません");
	}
	const response = await postForm(metadata.token_endpoint, {
		grant_type: "refresh_token",
		client_id: state.clientId,
		refresh_token: state.refreshToken,
	});
	const body = await readBody(response);
	if (!response.ok) {
		throw describeError("refresh", response.status, body);
	}
	await storeTokens(state, body);
	await call();
}

async function status(): Promise<void> {
	const state = await loadState();
	console.log({
		registered: state.clientId !== undefined,
		hasAccessToken: state.accessToken !== undefined,
		hasRefreshToken: state.refreshToken !== undefined,
		expiresInSeconds: state.expiresAt && Math.round((state.expiresAt - Date.now()) / 1000),
	});
}

const commands: Record<string, () => Promise<unknown>> = {
	register: async () => register(await discover()),
	login,
	call,
	refresh,
	status,
};
const command = commands[process.argv[2] ?? ""];
if (!command) {
	console.error("使い方: node scripts/login.ts register|login|call|refresh|status");
	process.exitCode = 1;
} else {
	try {
		await command();
	} catch (error) {
		console.error((error as Error).message);
		process.exitCode = 1;
	}
}
