import {
	documentDetailSchema,
	documentListSchema,
	failureSchema,
	serverEventSchema,
	toBase64,
	versionSchema,
	type Asset,
	type Version,
} from "@hikidashi/core";
import { queryOptions, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { z } from "zod";
import { serverError, t } from "./i18n.ts";

export class ApiError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

const OFFLINE = t(
	"サーバーに接続できません。接続を確認してから、もう一度試してください。",
	"Cannot connect to the server. Check your connection and try again.",
);
async function request(path: string, init: RequestInit): Promise<Response> {
	// When the Access login expires, requests are redirected to another domain, so detect the
	// redirect instead of following it
	const response = await fetch(path, { ...init, redirect: "manual" }).catch((error: unknown) => {
		if (init.signal?.aborted) throw error;
		throw new ApiError(0, OFFLINE);
	});
	if (response.type === "opaqueredirect") {
		throw new ApiError(
			401,
			t(
				"ログインの期限が切れました。ページを読み込み直してください。",
				"Your login has expired. Reload the page.",
			),
		);
	}
	if (!response.ok) {
		const body: unknown = await response.json().catch(() => null);
		const found = failureSchema.safeParse(body).data;
		const message = found ? serverError(found.code, found.error) : `HTTP ${response.status}`;
		throw new ApiError(response.status, message);
	}
	return response;
}

async function getJson<T>(schema: z.ZodType<T>, path: string, signal: AbortSignal): Promise<T> {
	return schema.parse(await (await request(path, { signal })).json());
}

export const documentsQuery = queryOptions({
	queryKey: ["documents"],
	queryFn: ({ signal }) => getJson(documentListSchema, "/api/documents", signal),
});

export const documentQuery = (id: string) =>
	queryOptions({
		queryKey: ["documents", id],
		queryFn: ({ signal }) => getJson(documentDetailSchema, `/api/documents/${id}`, signal),
	});

export type Files = Map<string, { url: string; text: string }>;
export type LoadedVersion = Version & { files: Files };

/**
 * Fetches the content and the images and CSS it references. A version never changes, so it is not
 * fetched again.
 */
export const versionQuery = (id: string, version: number) =>
	queryOptions({
		queryKey: ["version", id, version],
		staleTime: Number.POSITIVE_INFINITY,
		queryFn: async ({ signal, client }): Promise<LoadedVersion> => {
			const found = await getJson(
				versionSchema,
				`/api/documents/${id}/versions/${version}`,
				signal,
			);
			const files = await Promise.all(
				found.assets.map(async (asset) => [asset.ref, await loadAsset(client, asset)] as const),
			);
			return { ...found, files: new Map(files) };
		},
	});

/** Saving creates a version every few seconds, so load the files that they share only once */
const loadAsset = (client: QueryClient, { hash, type }: Asset) =>
	client.fetchQuery({
		queryKey: ["asset", hash, type],
		staleTime: Number.POSITIVE_INFINITY,
		queryFn: async ({ signal }): Promise<{ url: string; text: string }> => {
			const response = await request(`/api/blobs/${hash}`, { signal });
			const data = new Uint8Array(await response.arrayBuffer());
			const isText = /^text\/|javascript/.test(type);
			return {
				url: `data:${type};base64,${toBase64(data)}`,
				text: isText ? new TextDecoder().decode(data) : "",
			};
		},
	});

/** Images attached to a proposal, looked up by content hash */
export const proposalFilesQuery = (assets: Asset[]) =>
	queryOptions({
		queryKey: ["files", ...assets.map((a) => a.hash).sort()],
		staleTime: Number.POSITIVE_INFINITY,
		queryFn: async ({ client }): Promise<Files> =>
			new Map(
				await Promise.all(assets.map(async (a) => [a.hash, await loadAsset(client, a)] as const)),
			),
	});

export async function send(
	method: "POST" | "PUT" | "DELETE",
	path: string,
	body?: unknown,
): Promise<unknown> {
	const response = await request(path, {
		method,
		...(body === undefined
			? {}
			: { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
	});
	return response.json().catch(() => {
		// The connection was lost in the middle of the response
		throw new ApiError(0, OFFLINE);
	});
}

export async function uploadBlob(hash: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
	await request(`/api/blobs/${hash}`, { method: "PUT", body: data });
}

/**
 * Runs an operation and reloads the document when it finishes. The caller is responsible for
 * showing errors
 */
export function useAction<T = void>(run: (input: T) => Promise<unknown>) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: run,
		// Wait for the new state, so that the old one is not shown for a moment. Errors are shown at once
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["documents"] }),
		onError: () => void queryClient.invalidateQueries({ queryKey: ["documents"] }),
	});
}

/** How long the connection may be missing before the user is told */
const TOLERATED = 2000;
/**
 * Reloads the list and the document when events arrive from the server. Returns true if the
 * connection has been lost for a while
 */
export function useServerEvents(): boolean {
	const queryClient = useQueryClient();
	const [isOffline, setOffline] = useState(false);
	useEffect(() => {
		let socket: WebSocket | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let delay = 1000;
		let closed = false;
		// Loading the page and restarting the server take a moment, so do not report that
		let late: ReturnType<typeof setTimeout> | undefined;
		const wait = (): void => {
			late ??= setTimeout(() => setOffline(true), TOLERATED);
		};
		const connect = (): void => {
			timer = undefined;
			socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/events`);
			socket.addEventListener("open", () => {
				delay = 1000;
				clearTimeout(late);
				late = undefined;
				setOffline(false);
				// Pick up updates made while disconnected
				void queryClient.invalidateQueries({ queryKey: ["documents"] });
			});
			socket.addEventListener("message", (message) => {
				const event = serverEventSchema.parse(JSON.parse(String(message.data)));
				void queryClient.invalidateQueries({ queryKey: ["documents"] });
				if (event.type === "deleted") {
					queryClient.removeQueries({ queryKey: ["version", event.documentId] });
				}
			});
			socket.addEventListener("close", () => {
				if (closed) return;
				wait();
				timer = setTimeout(connect, delay);
				delay = Math.min(delay * 2, 30_000);
			});
		};
		wait();
		connect();
		// When the user comes back to the page, do not wait for the next attempt
		const hurry = (): void => {
			if (timer === undefined || document.visibilityState !== "visible") return;
			clearTimeout(timer);
			connect();
		};
		document.addEventListener("visibilitychange", hurry);
		window.addEventListener("online", hurry);
		return () => {
			closed = true;
			document.removeEventListener("visibilitychange", hurry);
			window.removeEventListener("online", hurry);
			clearTimeout(late);
			clearTimeout(timer);
			socket?.close();
		};
	}, [queryClient]);
	return isOffline;
}
