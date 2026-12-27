import { describeEmbedded, MAX_ITEM_BYTES, type Me } from "@hikidashi/core";
import { htmlTitle, localRefs, outsideRefs } from "@hikidashi/core/html";
import { markdownTitle, markdownToHtml } from "@hikidashi/core/markdown";
import {
	createMcpServer,
	userEditsMessage,
	type Backend,
	type ContentTools,
} from "@hikidashi/core/mcp";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Workspace } from "./app.ts";
import type { Result } from "./documents.ts";

function unwrap<T>(result: Result<T>): T {
	if (!result.ok) throw new Error(result.error);
	return result.value;
}
function required<T>(value: T | null, message: string): T {
	if (value === null) throw new Error(message);
	return value;
}

const CONVERTED = "Line breaks were converted from CRLF to LF";
const NO_DOCUMENT = "The document was not found. Look up its ID with list_documents";

const warningFor = (ref: string): string =>
	`${ref.length > 200 ? `${ref.slice(0, 200)}...` : ref}: the browser cannot show it, because push_document sends only the content and nothing is loaded from other sites. Embed images in the content as data URIs`;

/** The server's /mcp endpoint. It cannot read local files, so it takes the content directly */
export function mcpServer(workspace: Workspace, me: Me, origin: string): McpServer {
	const backend: Backend = {
		list: async () => workspace.list(),
		detail: async (id) => required(await workspace.detail(id, me), NO_DOCUMENT),
		version: async (id, version) =>
			required(
				await workspace.version(id, version, me),
				`There is no version ${version}. Omit version to read the latest one`,
			),
		status: async (id) => required(await workspace.status(id, me), NO_DOCUMENT),
		comment: async (id, input) => unwrap(await workspace.comment(id, input, me)),
		reply: async (id, body) => unwrap(await workspace.reply(id, body, me)),
		propose: async (id, input) => unwrap(await workspace.propose(id, input, me)),
	};
	const content: ContentTools = {
		push: async ({ name, format, content: body }, { base, discardUserEdits }) => {
			if (new TextEncoder().encode(body).byteLength > MAX_ITEM_BYTES) {
				throw new Error("The content exceeds the limit of 7.5 MB");
			}
			// Converting long Markdown takes a while, so skip it if there are no images
			const html = format === "html" ? body : /!\[|<img/i.test(body) ? markdownToHtml(body) : "";
			const local = localRefs(html);
			// The user can add images in the browser. Keep the ones that the new content still uses
			const known = (await workspace.list()).find(
				(d) => d.sourceHost === me.name && d.sourcePath === name,
			);
			const current = known && (await workspace.version(known.id, known.latestVersion, me));
			const assets =
				current?.assets.filter((a) => local.includes(a.ref) || body.includes(a.ref)) ?? [];
			const pushed = await workspace.push(
				{
					// The client's host name is unknown, so use the actor name to tell sources apart
					sourceHost: me.name,
					sourcePath: name,
					title: ((format === "html" ? htmlTitle(body) : markdownTitle(body)) ?? name).slice(
						0,
						500,
					),
					format,
					content: body,
					assets,
					baseVersion: base ?? null,
					discardUserEdits,
				},
				me,
			);
			// A data URI is too long for a message, but a reference can be found in the content
			const described = (images: string[]): string[] =>
				images.map((ref) =>
					ref.startsWith("data:") ? describeEmbedded(ref, current?.content ?? "") : ref,
				);
			if (pushed.ok) {
				const { discarded } = pushed.result;
				const isConverted = format === "markdown" && body.includes("\r");
				return {
					...pushed.result,
					...(discarded
						? { discarded: { ...discarded, images: described(discarded.images) } }
						: {}),
					url: `${origin}/d/${pushed.result.id}`,
					warnings: [
						...(isConverted ? [CONVERTED] : []),
						...local.filter((ref) => !assets.some((a) => a.ref === ref)).map(warningFor),
						...outsideRefs(html).map(warningFor),
					],
				};
			}
			if ("refusal" in pushed) {
				const { id, currentVersion } = pushed.refusal;
				if (pushed.refusal.error === "user_edits")
					throw new Error(
						userEditsMessage(
							currentVersion,
							{ ...pushed.refusal, images: described(pushed.refusal.images) },
							`${id}, which you can read with read_document`,
							`push again with base_version set to ${currentVersion}`,
						),
					);
				throw new Error(
					`Not pushed, because the server has version ${currentVersion}. Read ${id} with read_document, merge the differences, and push again with base_version set to ${currentVersion}`,
				);
			}
			throw new Error("Some images have not been uploaded");
		},
	};
	return createMcpServer(backend, { content });
}
