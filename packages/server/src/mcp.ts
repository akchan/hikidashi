import { MAX_ITEM_BYTES, type Me } from "@hikidashi/core";
import { htmlTitle } from "@hikidashi/core/html";
import { markdownTitle } from "@hikidashi/core/markdown";
import { createMcpServer, type Backend, type ContentTools } from "@hikidashi/core/mcp";
import type { McpServer } from "@modelcontextprotocol/server";
import { exports } from "cloudflare:workers";
import type { Result } from "./workspace.ts";

function unwrap<T>(result: Result<T>): T {
	if (!result.ok) throw new Error(result.error);
	return result.value;
}
function required<T>(value: T | null, message: string): T {
	if (value === null) throw new Error(message);
	return value;
}

/** Worker の /mcp。手元のファイルは読めないので、本文を直接受け取る */
export function mcpServer(me: Me, origin: string): McpServer {
	const workspace = exports.Workspace.getByName("default");
	const backend: Backend = {
		list: async () => workspace.list(),
		detail: async (id) => required(await workspace.detail(id), "文書がありません"),
		version: async (id, version) =>
			required(await workspace.version(id, version), "版がありません"),
		status: async (id) => required(await workspace.status(id), "文書がありません"),
		comment: async (id, input) => unwrap(await workspace.comment(id, input, me)),
		reply: async (id, body) => unwrap(await workspace.reply(id, body, me)),
		propose: async (id, input) => unwrap(await workspace.propose(id, input, me)),
	};
	const content: ContentTools = {
		push: async ({ name, format, content: body, base }) => {
			if (new TextEncoder().encode(body).byteLength > MAX_ITEM_BYTES) {
				throw new Error("本文が1件の上限（7.5MB）を超えています");
			}
			const pushed = await workspace.push(
				{
					// 接続元のホスト名は分からないので、識別名で分ける
					sourceHost: me.name,
					sourcePath: name,
					title: ((format === "html" ? htmlTitle(body) : markdownTitle(body)) ?? name).slice(
						0,
						500,
					),
					format,
					content: body,
					assets: [],
					baseVersion: base ?? null,
				},
				me,
			);
			if (pushed.ok) {
				return { ...pushed.result, url: `${origin}/d/${pushed.result.id}`, warnings: [] };
			}
			if ("conflict" in pushed) {
				const { id, currentVersion } = pushed.conflict;
				throw new Error(
					`送りませんでした。サーバーに版${currentVersion}があります。read_document で ${id} を読み、差分を取り込んでから base_version を${currentVersion}にして送ってください`,
				);
			}
			throw new Error("送られていない画像があります");
		},
	};
	return createMcpServer(backend, { content });
}
