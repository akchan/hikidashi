import { writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import type { PushResult } from "@hikidashi/core";
import type { Api } from "./api.ts";
import { collect } from "./collect.ts";
import { restore } from "./pull.ts";
import { readStore, updateStore, withLock, type Seen } from "./store.ts";

const UPLOADS = 4;

export class ConflictError extends Error {
	/** サーバーの版と、その本文を保存した場所 */
	readonly remote: { version: number; path: string };
	constructor(message: string, remote: { version: number; path: string }) {
		super(message);
		this.remote = remote;
	}
}

export async function push(
	api: Api,
	file: string,
	options: { base: number | undefined; roots?: string[] },
	warn: (line: string) => void,
): Promise<PushResult & { url: string }> {
	const collected = await collect(file, options.roots);
	for (const warning of collected.warnings) warn(warning);

	const missing = await api.missingBlobs([...collected.blobs.keys()]);
	await Promise.all(
		Array.from({ length: UPLOADS }, async () => {
			for (let hash = missing.pop(); hash !== undefined; hash = missing.pop()) {
				const data = collected.blobs.get(hash);
				if (data) await api.putBlob(hash, data);
			}
		}),
	);

	const seen = (await readStore<Seen>("seen"))[api.url]?.[collected.path];
	const result = await api.push({
		sourceHost: hostname(),
		sourcePath: collected.path,
		title: collected.title,
		format: collected.format,
		content: collected.content,
		assets: collected.assets,
		baseVersion: options.base ?? seen?.version ?? null,
	});
	if ("error" in result) {
		const saved = `${collected.path}.remote-v${result.currentVersion}`;
		await writeFile(saved, await restore(api, await api.version(result.id, result.currentVersion)));
		throw new ConflictError(
			[
				`送りませんでした。サーバーに、まだ見ていない版${result.currentVersion}があります（最後に見た版：${seen?.version ?? "なし"}）。`,
				`サーバーの本文を ${saved} に保存しました。`,
				`差分を取り込んでから（手元の変更が不要なら hikidashi pull --force で取り出せます）、 hikidashi push --base ${result.currentVersion} ${file} を実行してください。`,
			].join("\n"),
			{ version: result.currentVersion, path: saved },
		);
	}
	await remember(api.url, collected.path, result.id, result.version);
	return { ...result, url: `${api.url}/d/${result.id}` };
}

export const remember = (url: string, path: string, id: string, version: number): Promise<void> =>
	withLock("seen", () =>
		updateStore<Seen>("seen", (current) => ({
			...current,
			[url]: { ...current[url], [path]: { id, version } },
		})),
	);
