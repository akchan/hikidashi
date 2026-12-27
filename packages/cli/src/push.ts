import { mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import {
	describeEmbedded,
	shortenEmbedded,
	type Lost,
	type PushResult,
	type Refusal,
	type Version,
} from "@hikidashi/core";
import type { Api } from "./api.ts";
import { collect } from "./collect.ts";
import { restore } from "./pull.ts";
import { describeEdit } from "./status.ts";
import { readStore, updateStore, withLock, type Seen } from "./store.ts";

const UPLOADS = 4;

export type Remote = {
	/** Why the push was refused */
	refusal: Refusal;
	/** Path where the content on the server was saved */
	path: string;
	/** The version that the push was based on */
	seen: number | null;
	/** The user's images that the push would undo, and where they were saved */
	images: SavedImage[];
};
type SavedImage = { ref: string; path: string };

export class ConflictError extends Error {
	readonly remote: Remote;
	constructor(message: string, remote: Remote) {
		super(message);
		this.remote = remote;
	}
}

export const describeImage = ({ ref, path }: SavedImage): string => `${ref} (saved to ${path})`;

const inline = (text: string): string => JSON.stringify(text.replace(/\s+/g, " "));
/** A file name as an argument of a command */
const quoted = (name: string): string =>
	/^[\p{L}\p{N}_@%+=:,./-]+$/u.test(name) ? name : `'${name.replaceAll("'", "'\\''")}'`;
/** Lists the places where a push undoes what the user wrote */
export const describeLost = (version: number, { edits, images }: Lost): string[] => [
	...edits.flatMap(({ line, oldText, newText, before, after }) => [
		`- line ${line} of version ${version}, between ${inline(before)} and ${inline(after)}`,
		...describeEdit({ before: oldText, after: newText }),
	]),
	...images.map((image) => `- image ${image}`),
];

const readableLost = <T extends Lost>(lost: T, content: string): T => ({
	...lost,
	images: lost.images.map((ref) => describeEmbedded(ref, content)),
	edits: lost.edits.map((edit) => ({
		...edit,
		oldText: shortenEmbedded(edit.oldText),
		newText: shortenEmbedded(edit.newText),
		before: shortenEmbedded(edit.before),
		after: shortenEmbedded(edit.after),
	})),
});

/** Saves the user's images, because they are not in the content */
async function saveImages(
	api: Api,
	{ assets, content }: Version,
	refs: string[],
	path: string,
): Promise<SavedImage[]> {
	const folder = `${path}-files`;
	const saved: SavedImage[] = [];
	for (const ref of refs) {
		const asset = assets.find((a) => a.ref === ref);
		if (!asset || ref.startsWith("hikidashi-blob:")) {
			saved.push({ ref: describeEmbedded(ref, content), path });
			continue;
		}
		await mkdir(folder, { recursive: true });
		const name = ref.replace(/[\\/:*?"<>|]+/g, "_").slice(-100);
		const isTaken = saved.some((image) => image.path === join(folder, name));
		const target = join(folder, isTaken ? `${saved.length}-${name}` : name);
		await writeFile(target, await api.blob(asset.hash));
		saved.push({ ref, path: target });
	}
	return saved;
}

export async function push(
	api: Api,
	file: string,
	options: { base: number | undefined; roots?: string[]; discardUserEdits: boolean },
	warn: (line: string) => void,
): Promise<{ result: PushResult & { url: string }; replaced: number | null }> {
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
	const base = options.base ?? seen?.version ?? null;
	const result = await api.push({
		sourceHost: hostname(),
		sourcePath: collected.path,
		title: collected.title,
		format: collected.format,
		content: collected.content,
		assets: collected.assets,
		baseVersion: base,
		discardUserEdits: options.discardUserEdits,
	});
	if ("error" in result) {
		const saved = `${collected.path}.remote-v${result.currentVersion}`;
		const current = await api.version(result.id, result.currentVersion);
		await writeFile(saved, await restore(api, current));
		const again = `hikidashi push --base ${result.currentVersion} ${quoted(file)}`;
		if (result.error === "user_edits") {
			const refusal = readableLost(result, current.content);
			const images = await saveImages(api, current, result.images, saved);
			const lost = { edits: refusal.edits, images: images.map(describeImage) };
			throw new ConflictError(
				[
					"Not pushed, because it would undo what the user changed in the browser:",
					...describeLost(result.currentVersion, lost),
					`The content on the server was saved to ${saved}.`,
					`Put these places back into your file, and then run: ${again}`,
					"If the user asked for some of these changes, put back the others first, and then add --discard-user-edits.",
				].join("\n"),
				{ refusal, path: saved, seen: base, images },
			);
		}
		throw new ConflictError(
			[
				`Not pushed, because the server has version ${result.currentVersion}, which you have not seen (${options.base === undefined ? "last seen" : "--base"}: ${base ?? "none"}).`,
				`Its content was saved to ${saved}.`,
				`Merge the differences into your file, and then run: ${again}`,
				`If you do not need your local changes, get the version on the server with: hikidashi pull --force ${quoted(file)}`,
			].join("\n"),
			{ refusal: result, path: saved, seen: base, images: [] },
		);
	}
	await remember(api.url, collected.path, result.id, result.version);
	const { discarded } = result;
	if (discarded) {
		const isEmbedded = discarded.images.some((ref) => /^(?:hikidashi-blob|data):/.test(ref));
		// A push that is not based on the latest version is refused, so this is the one it replaced
		const before = isEmbedded && base !== null ? (await api.version(result.id, base)).content : "";
		result.discarded = readableLost(discarded, before);
	}
	return { result: { ...result, url: `${api.url}/d/${result.id}` }, replaced: base };
}

export const remember = (url: string, path: string, id: string, version: number): Promise<void> =>
	withLock("seen", () =>
		updateStore<Seen>("seen", (current) => ({
			...current,
			[url]: { ...current[url], [path]: { id, version } },
		})),
	);
