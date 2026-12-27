import {
	ACTOR_HEADER,
	commentSchema,
	documentDetailSchema,
	documentListSchema,
	documentStatusSchema,
	eventListSchema,
	meSchema,
	missingBlobsSchema,
	proposalSchema,
	pushResultSchema,
	refusalSchema,
	replySchema,
	versionSchema,
	type Comment,
	type DocumentDetail,
	type DocumentStatus,
	type DocumentSummary,
	type Me,
	type NewComment,
	type NewProposal,
	type Proposal,
	type PushRequest,
	type PushResult,
	type Refusal,
	type Reply,
	type ServerEvent,
	type Version,
} from "@hikidashi/core";
import { connectionError } from "./errors.ts";
import { accessToken, isLocal } from "./oauth.ts";
import { localToken } from "./serve.ts";

export class HttpError extends Error {
	readonly status: number;
	constructor(status: number, detail: string) {
		super(detail || `The server returned an error (HTTP ${status})`);
		this.status = status;
	}
}

export class Api {
	readonly url: string;
	readonly #actor: string;

	constructor(url: string, actor: string) {
		this.url = url;
		this.#actor = actor;
	}

	async me(): Promise<Me> {
		const { success, data } = meSchema.safeParse(await this.#json("/api/me"));
		if (!success) throw this.#notHikidashi();
		return data;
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
		const response = await this.#ok(await this.#fetch(`/api/blobs/${hash}`));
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
		// Only the Node.js WebSocket accepts an option for setting headers
		const options = { headers: Object.fromEntries(await this.#headers()) };
		return new WebSocket(url, options as unknown as string[]);
	}

	async missingBlobs(hashes: string[]): Promise<string[]> {
		if (hashes.length === 0) return [];
		return missingBlobsSchema.parse(await this.#json("/api/blobs/missing", postJson({ hashes }))).missing;
	}

	async putBlob(hash: string, data: Uint8Array): Promise<void> {
		await this.#ok(await this.#fetch(`/api/blobs/${hash}`, { method: "PUT", body: new Uint8Array(data) }));
	}

	async push(request: PushRequest): Promise<PushResult | Refusal> {
		const response = await this.#fetch("/api/push", postJson(request));
		if (response.status === 409) return refusalSchema.parse(await response.json());
		return pushResultSchema.parse(await (await this.#ok(response)).json());
	}

	async #json(path: string, init?: RequestInit): Promise<unknown> {
		const response = await this.#ok(await this.#fetch(path, init));
		return response.json().catch(() => {
			throw this.#notHikidashi();
		});
	}

	#notHikidashi(): Error {
		return new Error(`${this.url} did not respond like a hikidashi server. Check the URL`);
	}

	async #headers(init?: HeadersInit, rejected?: string): Promise<Headers> {
		const token = (await accessToken(this.url, rejected)) ?? (await localToken(this.url));
		if (token === undefined && !isLocal(this.url)) {
			throw new Error(`Not logged in. Run: hikidashi login ${this.url}`);
		}
		const headers = new Headers(init);
		headers.set(ACTOR_HEADER, this.#actor);
		if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
		return headers;
	}

	async #fetch(path: string, init: RequestInit = {}, rejected?: string): Promise<Response> {
		const headers = await this.#headers(init.headers, rejected);
		const token = headers.get("Authorization")?.replace("Bearer ", "");
		const response = await fetch(new URL(path, this.url), { ...init, headers, redirect: "manual" }).catch(
			(error: unknown) => {
				// The reason, such as ECONNREFUSED, is in the cause of "fetch failed"
				throw connectionError(this.url, error instanceof Error ? (error.cause ?? error) : error);
			},
		);
		// A token can be revoked before it expires, so refresh it and retry once
		if (response.status === 401 && token && rejected === undefined) {
			return this.#fetch(path, init, token);
		}
		return response;
	}

	async #ok(response: Response): Promise<Response> {
		if (response.ok) return response;
		if (response.status === 401 && isLocal(this.url)) {
			throw new Error(
				`The token for ${this.url} was not accepted. Make sure you run this as the same user as hikidashi serve`,
			);
		}
		if (response.status === 401 || (response.status >= 300 && response.status < 400)) {
			throw new Error(`Your login is not valid or has expired. Run: hikidashi login ${this.url}`);
		}
		const body: unknown = await response.json().catch(() => null);
		const detail =
			typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
				? body.error
				: "";
		throw new HttpError(response.status, detail);
	}
}

const postJson = (value: unknown): RequestInit => ({
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify(value),
});
