// MCP server over stdio. Reads local files and relays them to the server.
import { realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { actorSchema } from "@hikidashi/core";
import { createMcpServer, userEditsMessage, type Backend, type FileTools } from "@hikidashi/core/mcp";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Api } from "./api.ts";
import { readImage } from "./collect.ts";
import { explain } from "./errors.ts";
import { ConflictError, describeImage, push } from "./push.ts";

/** Removes characters that are not allowed in actor names */
const clean = (name: string): string =>
	name
		.toLowerCase()
		.replace(/[^\w.-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);

async function resolveFolder(folder: string): Promise<string> {
	return realpath(folder).catch((error: unknown) => {
		throw explain(error, folder);
	});
}

export async function serveMcp(
	resolveUrl: () => Promise<string>,
	actor: string | undefined,
	explicitFolders: string[] | undefined,
	note: (line: string) => void,
): Promise<void> {
	const fixedRoots =
		explicitFolders && explicitFolders.length > 0
			? await Promise.all(explicitFolders.map(resolveFolder))
			: undefined;

	const handle = serveStdio(
		() => {
			const name = (): string => {
				const value = actor ?? clean(server.server.getClientVersion()?.name ?? "");
				const full = `${value || "mcp"}@${hostname()}`;
				return actorSchema.safeParse(full).success ? full : `mcp@${hostname()}`;
			};
			// Resolve the server URL on each call so the server can be started and logged in after MCP starts
			const api = async (): Promise<Api> => new Api(await resolveUrl(), name());

			const allowedRoots = async (): Promise<string[]> => {
				if (fixedRoots) return fixedRoots;
				if (server.server.getClientCapabilities()?.roots) {
					try {
						const { roots } = await server.server.listRoots();
						const resolved: string[] = [];
						for (const entry of roots) {
							if (!entry.uri.startsWith("file://")) continue;
							try {
								resolved.push(await realpath(fileURLToPath(entry.uri)));
							} catch {}
						}
						if (resolved.length > 0) return [...new Set(resolved)];
					} catch {}
				}
				return [await resolveFolder(process.cwd())];
			};

			const backend: Backend = {
				list: async () => (await api()).documents(),
				detail: async (id) => (await api()).detail(id),
				version: async (id, version) => (await api()).version(id, version),
				status: async (id) => (await api()).status(id),
				comment: async (id, input) => (await api()).comment(id, input),
				reply: async (id, body) => (await api()).reply(id, body),
				propose: async (id, input) => (await api()).propose(id, input),
			};
			const files: FileTools = {
				push: async (path, options) => {
					const warnings: string[] = [];
					const notes = (): string =>
						warnings.length > 0 ? `\nWarnings:\n${warnings.map((w) => `- ${w}`).join("\n")}` : "";
					const roots = await allowedRoots();
					const { result } = await push(await api(), path, { ...options, roots }, (w) =>
						warnings.push(w),
					).catch((error: unknown) => {
						if (!(error instanceof ConflictError)) throw explain(error);
						const { refusal, path: saved, images } = error.remote;
						const version = refusal.currentVersion;
						if (refusal.error === "user_edits")
							throw new Error(
								userEditsMessage(
									version,
									{ ...refusal, images: images.map(describeImage) },
									`${saved}, where the content on the server was saved, into ${path}`,
									`call push_file again with base_version set to ${version}`,
								) + notes(),
							);
						throw new Error(
							`Not pushed, because the server has version ${version}, which you have not seen. Its content was saved to ${saved}. Merge the differences into ${path}, and then call push_file again with base_version set to ${version}`,
						);
					});
					return { ...result, warnings };
				},
				image: async (path) => {
					const { asset, data } = await readImage(path, await allowedRoots());
					const client = await api();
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
