import {
	documentDetailSchema,
	documentListSchema,
	serverEventSchema,
	toBase64,
	versionSchema,
	type Asset,
	type Version,
} from "@hikidashi/core";
import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { z } from "zod";

export class ApiError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

async function request(path: string, init: RequestInit): Promise<Response> {
	// Access のログインが切れると別ドメインへ転送されるので、追わずに検出する
	const response = await fetch(path, { ...init, redirect: "manual" });
	if (response.type === "opaqueredirect") {
		throw new ApiError(401, "ログインの期限が切れました。ページを読み込み直してください。");
	}
	if (!response.ok) {
		const body: unknown = await response.json().catch(() => null);
		const message =
			typeof body === "object" && body !== null && "error" in body ? String(body.error) : "";
		throw new ApiError(response.status, message || `HTTP ${response.status}`);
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

/** 本文と、参照している画像・CSS を取得する。版の中身は変わらないので読み直さない。 */
export const versionQuery = (id: string, version: number) =>
	queryOptions({
		queryKey: ["version", id, version],
		staleTime: Number.POSITIVE_INFINITY,
		queryFn: async ({ signal }): Promise<LoadedVersion> => {
			const found = await getJson(
				versionSchema,
				`/api/documents/${id}/versions/${version}`,
				signal,
			);
			const files = await Promise.all(
				found.assets.map(async (asset) => [asset.ref, await loadAsset(asset, signal)] as const),
			);
			return { ...found, files: new Map(files) };
		},
	});

async function loadAsset(
	asset: Asset,
	signal: AbortSignal,
): Promise<{ url: string; text: string }> {
	const response = await request(`/api/blobs/${asset.hash}`, { signal });
	const data = new Uint8Array(await response.arrayBuffer());
	const isText = /^text\/|javascript/.test(asset.type);
	return {
		url: `data:${asset.type};base64,${toBase64(data)}`,
		text: isText ? new TextDecoder().decode(data) : "",
	};
}

/** 提案に付いた画像。中身のハッシュで引く */
export const proposalFilesQuery = (assets: Asset[]) =>
	queryOptions({
		queryKey: ["files", ...assets.map((a) => a.hash).sort()],
		staleTime: Number.POSITIVE_INFINITY,
		queryFn: async ({ signal }): Promise<Files> =>
			new Map(
				await Promise.all(assets.map(async (a) => [a.hash, await loadAsset(a, signal)] as const)),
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
	return response.json();
}

export async function uploadBlob(hash: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
	await request(`/api/blobs/${hash}`, { method: "PUT", body: data });
}

/** 操作を実行し、終わったら文書を読み直す。失敗の表示は呼び出し側で行う */
export function useAction<T = void>(run: (input: T) => Promise<unknown>) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: run,
		onSettled: () => queryClient.invalidateQueries({ queryKey: ["documents"] }),
	});
}

/** サーバーからの知らせを受けて、一覧と文書を読み直す。戻り値は接続中かどうか */
export function useServerEvents(): boolean {
	const queryClient = useQueryClient();
	const [connected, setConnected] = useState(false);
	useEffect(() => {
		let socket: WebSocket | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let delay = 1000;
		let closed = false;
		const connect = (): void => {
			socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/events`);
			socket.addEventListener("open", () => {
				delay = 1000;
				setConnected(true);
				// 切れていた間の更新を取り込む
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
				setConnected(false);
				timer = setTimeout(connect, delay);
				delay = Math.min(delay * 2, 30_000);
			});
		};
		connect();
		return () => {
			closed = true;
			clearTimeout(timer);
			socket?.close();
		};
	}, [queryClient]);
	return connected;
}
