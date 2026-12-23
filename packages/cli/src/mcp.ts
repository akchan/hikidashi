// 標準入出力の MCP サーバー。手元のファイルを読み、Worker へ中継する。
import { realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { actorSchema } from "@hikidashi/core";
import { createMcpServer, type Backend, type FileTools } from "@hikidashi/core/mcp";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Api } from "./api.ts";
import { readImage } from "./collect.ts";
import { ConflictError, push } from "./push.ts";

/** 識別名に使えない文字を除く */
const clean = (name: string): string =>
	name
		.toLowerCase()
		.replace(/[^\w.-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);

export async function serveMcp(
	url: string,
	actor: string | undefined,
	folders: string[],
	note: (line: string) => void,
): Promise<void> {
	const roots = await Promise.all(folders.map((folder) => realpath(folder)));
	const handle = serveStdio(
		() => {
			const name = (): string => {
				const value = actor ?? clean(server.server.getClientVersion()?.name ?? "");
				const full = `${value || "mcp"}@${hostname()}`;
				return actorSchema.safeParse(full).success ? full : `mcp@${hostname()}`;
			};
			// 接続相手の名前は、初期化が終わってから分かる
			const api = (): Api => new Api(url, name());
			const backend: Backend = {
				list: () => api().documents(),
				detail: (id) => api().detail(id),
				version: (id, version) => api().version(id, version),
				status: (id) => api().status(id),
				comment: (id, input) => api().comment(id, input),
				reply: (id, body) => api().reply(id, body),
				propose: (id, input) => api().propose(id, input),
			};
			const files: FileTools = {
				push: async (path, base) => {
					const warnings: string[] = [];
					const result = await push(api(), path, { base, roots }, (w) => warnings.push(w)).catch(
						(error: unknown) => {
							if (!(error instanceof ConflictError)) throw error;
							const { version, path: saved } = error.remote;
							throw new Error(
								`送りませんでした。サーバーに、まだ見ていない版${version}があります。サーバーの本文を ${saved} に保存しました。違いを ${path} に取り込んでから、base_version を${version}にして push_file をもう一度呼んでください`,
							);
						},
					);
					return { ...result, warnings };
				},
				image: async (path) => {
					const { asset, data } = await readImage(path, roots);
					const client = api();
					if ((await client.missingBlobs([asset.hash])).length > 0) {
						await client.putBlob(asset.hash, data);
					}
					return asset;
				},
			};
			const server = createMcpServer(backend, { files });
			return server;
		},
		{ onerror: (error) => note(error.message) },
	);
	process.once("SIGINT", () => void handle.close());
	process.once("SIGTERM", () => void handle.close());
}
