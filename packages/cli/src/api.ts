import {
	ACTOR_HEADER,
	commentSchema,
	conflictSchema,
	documentDetailSchema,
	documentListSchema,
	documentStatusSchema,
	eventListSchema,
	meSchema,
	missingBlobsSchema,
	proposalSchema,
	pushResultSchema,
	replySchema,
	versionSchema,
	type Comment,
	type Conflict,
	type DocumentDetail,
	type DocumentStatus,
	type DocumentSummary,
	type Me,
	type NewComment,
	type NewProposal,
	type Proposal,
	type PushRequest,
	type PushResult,
	type Reply,
	type ServerEvent,
	type Version,
} from "@hikidashi/core";
import { accessToken, isLocal } from "./oauth.ts";
import { localToken } from "./serve.ts";

export class Api {
	readonly url: string;
	readonly #actor: string;

	constructor(url: string, actor: string) {
		this.url = url;
		this.#actor = actor;
	}

	async me(): Promise<Me> {
		return meSchema.parse(await this.#json("/api/me"));
	}

	async documents(): Promise<DocumentSummary[]> {
		return documentListSchema.parse(await this.#json("/api/documents")).documents;
	}

	async detail(id: string): Promise<DocumentDetail> {
		return documentDetailSchema.parse(await this.#json(`/api/documents/${encodeURIComponent(id)}`));
	}

	async version(id: string, version: number): Promise<Version> {
		return versionSchema.parse(
			await this.#json(`/api/documents/${encodeURIComponent(id)}/versions/${version}`),
		);
	}

	async status(id: string): Promise<DocumentStatus> {
		return documentStatusSchema.parse(
			await this.#json(`/api/documents/${encodeURIComponent(id)}/status`),
		);
	}

	async comment(id: string, input: NewComment): Promise<Comment> {
		return commentSchema.parse(
			await this.#json(`/api/documents/${encodeURIComponent(id)}/comments`, postJson(input)),
		);
	}

	async reply(id: string, body: string): Promise<Reply> {
		return replySchema.parse(
			await this.#json(`/api/comments/${encodeURIComponent(id)}/replies`, postJson({ body })),
		);
	}

	async propose(id: string, input: NewProposal): Promise<Proposal> {
		return proposalSchema.parse(
			await this.#json(`/api/documents/${encodeURIComponent(id)}/proposals`, postJson(input)),
		);
	}

	async blob(hash: string): Promise<Uint8Array> {
		const response = await fail(await this.#fetch(`/api/blobs/${hash}`));
		return new Uint8Array(await response.arrayBuffer());
	}

	async lastEvent(): Promise<number> {
		return eventListSchema.parse(await this.#json("/api/events/log")).last;
	}

	async eventsAfter(seq: number): Promise<ServerEvent[]> {
		return eventListSchema.parse(await this.#json(`/api/events/log?after=${seq}`)).events;
	}

	async connect(): Promise<WebSocket> {
		const url = new URL("/api/events", this.url);
		url.protocol = url.protocol.replace("http", "ws");
		// ヘッダーを付ける指定は Node.js の WebSocket だけにある
		const options = { headers: Object.fromEntries(await this.#headers()) };
		return new WebSocket(url, options as unknown as string[]);
	}

	async missingBlobs(hashes: string[]): Promise<string[]> {
		if (hashes.length === 0) return [];
		return missingBlobsSchema.parse(await this.#json("/api/blobs/missing", postJson({ hashes }))).missing;
	}

	async putBlob(hash: string, data: Uint8Array): Promise<void> {
		await fail(await this.#fetch(`/api/blobs/${hash}`, { method: "PUT", body: new Uint8Array(data) }));
	}

	async push(request: PushRequest): Promise<PushResult | Conflict> {
		const response = await this.#fetch("/api/push", postJson(request));
		if (response.status === 409) return conflictSchema.parse(await response.json());
		return pushResultSchema.parse(await (await fail(response)).json());
	}

	async #json(path: string, init?: RequestInit): Promise<unknown> {
		return (await fail(await this.#fetch(path, init))).json();
	}

	async #headers(init?: HeadersInit, rejected?: string): Promise<Headers> {
		const token = (await accessToken(this.url, rejected)) ?? (await localToken(this.url));
		if (token === undefined && !isLocal(this.url)) {
			throw new Error(`ログインしていません。hikidashi login ${this.url} を実行してください`);
		}
		const headers = new Headers(init);
		headers.set(ACTOR_HEADER, this.#actor);
		if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
		return headers;
	}

	async #fetch(path: string, init: RequestInit = {}, rejected?: string): Promise<Response> {
		const headers = await this.#headers(init.headers, rejected);
		const token = headers.get("Authorization")?.replace("Bearer ", "");
		const response = await fetch(new URL(path, this.url), { ...init, headers, redirect: "manual" });
		// 期限内でも取り消されていることがあるので、1回だけ更新して送り直す
		if (response.status === 401 && token && rejected === undefined) {
			return this.#fetch(path, init, token);
		}
		return response;
	}
}

const postJson = (value: unknown): RequestInit => ({
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify(value),
});

async function fail(response: Response): Promise<Response> {
	if (response.ok) return response;
	if (response.status >= 300 && response.status < 400) {
		throw new Error("Access のログイン画面に転送されました。hikidashi login をやり直してください");
	}
	const body: unknown = await response.json().catch(() => null);
	const detail =
		typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
			? body.error
			: "";
	throw new Error(`サーバーがエラーを返しました（HTTP ${response.status}）${detail}`);
}
