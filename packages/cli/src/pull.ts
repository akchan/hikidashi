import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { applySplices, findBlobRefs, sha256, toBase64, type Version } from "@hikidashi/core";
import type { Api } from "./api.ts";
import { isInside } from "./collect.ts";
import { remember } from "./push.ts";
import { readStore, type Seen } from "./store.ts";

export type Pulled = { path: string; version: number; written: string[]; unchanged: boolean };

/** 本文と画像をファイルに取り出す。手元だけの変更があれば、上書きせずに終わる */
export async function pull(
	api: Api,
	id: string,
	options: { out: string | undefined; force: boolean },
): Promise<Pulled> {
	const { document } = await api.detail(id);
	const latest = await api.version(id, document.latestVersion);
	const isOrigin = document.sourceHost === hostname();
	const name = basename(document.sourcePath.replaceAll("\\", "/"));
	const path = resolve(options.out ?? (isOrigin ? document.sourcePath : name));
	const folder = dirname(path);
	const seen = (await readStore<Seen>("seen"))[api.url]?.[path];
	const base =
		seen?.id === id && seen.version !== latest.version
			? await api.version(id, seen.version)
			: seen?.id === id
				? latest
				: undefined;

	const files: Array<{ path: string; data: Uint8Array }> = [];
	const local = await readOptional(path);
	const content = Buffer.from(await restore(api, latest));
	const clashes: string[] = [];
	if (!local || !content.equals(local)) {
		// 最後に見た版のままなら、手元だけの変更はない
		const isClean = !local || (base && Buffer.from(await restore(api, base)).equals(local));
		if (!isClean) clashes.push(path);
		files.push({ path, data: content });
	}
	for (const asset of latest.assets) {
		if (asset.ref.startsWith("hikidashi-blob:")) continue;
		const target = resolve(folder, asset.ref);
		if (!isInside(folder, target)) throw new Error(`${asset.ref} はフォルダの外を指しているので取り出せません`);
		const current = await readOptional(target);
		const hash = current && (await sha256(current));
		if (hash === asset.hash) continue;
		if (current && base?.assets.find((a) => a.ref === asset.ref)?.hash !== hash) clashes.push(target);
		files.push({ path: target, data: await api.blob(asset.hash) });
	}
	if (clashes.length > 0 && !options.force) {
		throw new Error(
			[
				"取り出しませんでした。サーバーにない変更が手元のファイルにあります。",
				...clashes.map((c) => `  ${c}`),
				"--out で別の場所に取り出すか、手元の変更を捨ててよければ --force を付けてください。",
			].join("\n"),
		);
	}
	for (const file of files) {
		await mkdir(dirname(file.path), { recursive: true });
		await writeFile(`${file.path}.hikidashi-tmp`, file.data);
		await rename(`${file.path}.hikidashi-tmp`, file.path);
	}
	// 別の場所に取り出したものは、元の文書の続きとしては送れない
	if (isOrigin && path === document.sourcePath) await remember(api.url, path, id, latest.version);
	return {
		path,
		version: latest.version,
		written: files.map((f) => relative(process.cwd(), f.path) || f.path),
		unchanged: files.length === 0,
	};
}

/** push のときに外した埋め込み画像を、元の形に戻す */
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

/** 版・コメント・提案をすべて含む JSON を作る */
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
	// 既にあるファイルは上書きしない
	await writeFile(path, `${JSON.stringify({ ...detail, exportedAt: Date.now(), contents }, null, "\t")}\n`, {
		flag: "wx",
	});
	return path;
}
