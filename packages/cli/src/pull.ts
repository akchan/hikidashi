import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { applySplices, findBlobRefs, sha256, toBase64, toLf, type Version } from "@hikidashi/core";
import { HttpError, type Api } from "./api.ts";
import { isInside } from "./collect.ts";
import { remember } from "./push.ts";
import { readStore, type Seen } from "./store.ts";

export type Pulled = { path: string; version: number; written: string[]; unchanged: boolean };

/** Rejects writing through any symbolic link inside folder or escaping outside folder */
async function assertNoSymlinkEscape(folder: string, target: string): Promise<void> {
	const rel = relative(folder, target);
	const parts = rel.split(sep).filter(Boolean);
	const realFolder = await realpath(folder).catch(() => undefined);
	let current = folder;
	for (const part of parts) {
		current = join(current, part);
		const info = await lstat(current).catch((error: unknown) => {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
			throw error;
		});
		if (!info) break;
		if (info.isSymbolicLink()) {
			throw new Error(`${rel} cannot be written through a symbolic link`);
		}
		if (realFolder !== undefined) {
			const realCurrent = await realpath(current);
			if (realCurrent !== realFolder && !isInside(realFolder, realCurrent)) {
				throw new Error(`${rel} cannot be written, because it points outside the folder`);
			}
		}
	}
}

async function writeAtomicFile(path: string, data: Uint8Array): Promise<void> {
	const temporary = `${path}.${randomUUID()}.hikidashi-tmp`;
	const handle = await open(temporary, "wx");
	try {
		await handle.writeFile(data);
	} catch (error) {
		await handle.close();
		await rm(temporary, { force: true });
		throw error;
	}
	await handle.close();
	try {
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
}

/**
 * Writes the content and images to files. Stops without overwriting anything if there are
 * local-only changes
 */
export async function pull(
	api: Api,
	id: string,
	options: { out: string | undefined; force: boolean },
): Promise<Pulled> {
	const { document } = await api.detail(id);
	const latest = await api.version(id, document.latestVersion);
	const seenForUrl = (await readStore<Seen>("seen"))[api.url] ?? {};
	// Trust document.sourcePath as an automatic write target only when this machine previously
	// recorded pushing that path to this document ID
	const knownOrigin = document.sourceHost === hostname() && seenForUrl[document.sourcePath]?.id === id;
	const rawName = basename(document.sourcePath.replaceAll("\\", "/"));
	const safeName =
		rawName && rawName !== "." && rawName !== ".."
			? rawName
			: `${id}.${document.format === "html" ? "html" : "md"}`;
	const path = resolve(options.out ?? (knownOrigin ? document.sourcePath : safeName));
	const folder = dirname(path);
	const seen = seenForUrl[path];
	const base =
		seen?.id === id && seen.version !== latest.version
			? await api.version(id, seen.version).catch((error: unknown) => {
					// Without the last seen version, any difference counts as a local change
					if (error instanceof HttpError && error.status === 404) return undefined;
					throw error;
				})
			: seen?.id === id
				? latest
				: undefined;

	const files: Array<{ path: string; data: Uint8Array; isAsset: boolean }> = [];
	const local = await readOptional(path);
	// The server stores Markdown with LF, so compare and write it with the line breaks of the local file
	const hasCrlf = document.format === "markdown" && local?.includes("\r\n") === true;
	const textOf = async (version: Version): Promise<Buffer> => {
		const text = await restore(api, version);
		return Buffer.from(hasCrlf ? toCrlf(text) : text);
	};
	const mine = hasCrlf ? Buffer.from(toCrlf(local.toString())) : local;
	const content = await textOf(latest);
	const clashes: string[] = [];
	if (!mine || !content.equals(mine)) {
		// If the file still matches the last seen version, there are no local-only changes
		const isClean = !mine || (base && (await textOf(base)).equals(mine));
		if (!isClean) clashes.push(path);
		files.push({ path, data: content, isAsset: false });
	}
	for (const asset of latest.assets) {
		if (asset.ref.startsWith("hikidashi-blob:")) continue;
		const target = resolve(folder, asset.ref);
		if (!isInside(folder, target)) throw new Error(`${asset.ref} cannot be written, because it points outside the folder`);
		await assertNoSymlinkEscape(folder, target);
		const current = await readOptional(target);
		const hash = current && (await sha256(current));
		if (hash === asset.hash) continue;
		if (current && base?.assets.find((a) => a.ref === asset.ref)?.hash !== hash) clashes.push(target);
		files.push({ path: target, data: await api.blob(asset.hash), isAsset: true });
	}
	if (clashes.length > 0 && !options.force) {
		throw new Error(
			[
				"Nothing was written. These local files have changes that are not on the server:",
				...clashes.map((c) => `  ${c}`),
				"Use --out to write to another location, or --force to overwrite the local changes.",
			].join("\n"),
		);
	}
	for (const file of files) {
		if (file.isAsset) await assertNoSymlinkEscape(folder, file.path);
		await mkdir(dirname(file.path), { recursive: true });
		if (file.isAsset) await assertNoSymlinkEscape(folder, file.path);
		await writeAtomicFile(file.path, file.data);
	}
	// A copy written somewhere else cannot be pushed as a continuation of the original document
	if (knownOrigin && path === document.sourcePath) await remember(api.url, path, id, latest.version);
	return {
		path,
		version: latest.version,
		written: files.map((f) => relative(process.cwd(), f.path) || f.path),
		unchanged: files.length === 0,
	};
}

const toCrlf = (text: string): string => toLf(text).replaceAll("\n", "\r\n");

/** Restores the embedded images that were taken out on push */
export async function restore(api: Api, version: Version): Promise<string> {
	const urls = new Map<string, string>();
	for (const asset of version.assets) {
		if (!asset.ref.startsWith("hikidashi-blob:")) continue;
		urls.set(asset.ref, `data:${asset.type};base64,${toBase64(await api.blob(asset.hash))}`);
	}
	return applySplices(version.content, findBlobRefs(version.content, (ref) => urls.get(ref)));
}

async function readOptional(path: string): Promise<Buffer | undefined> {
	try {
		return await readFile(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

/** Creates a JSON file containing every version, comment, and proposal */
export async function exportHistory(api: Api, id: string, out: string): Promise<string> {
	const detail = await api.detail(id);
	const contents = [];
	for (const { version } of detail.versions.toReversed()) {
		const { content, assets } = await api.version(id, version);
		contents.push({ version, content, assets });
	}
	const path = resolve(out);
	const folder = join(dirname(path), `${basename(path, ".json")}-files`);
	const hashes = new Set([
		...contents.flatMap((c) => c.assets.map((a) => a.hash)),
		...detail.proposals.flatMap((p) => p.assets.map((a) => a.hash)),
	]);
	if (hashes.size > 0) await mkdir(folder, { recursive: true });
	for (const hash of hashes) await writeFile(join(folder, hash), await api.blob(hash));
	// Do not overwrite an existing file
	await writeFile(path, `${JSON.stringify({ ...detail, exportedAt: Date.now(), contents }, null, "\t")}\n`, {
		flag: "wx",
	});
	return path;
}
