// 文書と、参照している画像・CSS を手元のファイルから集める
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, extname, relative, resolve, sep, isAbsolute } from "node:path";
import { MAX_ITEM_BYTES, extractDataUris, sha256, type Asset, type DocumentFormat } from "@hikidashi/core";
import { cssRefs, htmlTitle, localRefs } from "@hikidashi/core/html";
import { markdownTitle, markdownToHtml } from "@hikidashi/core/markdown";

const TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".svg": "image/svg+xml",
	".css": "text/css",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
};

export type Collected = {
	path: string;
	title: string;
	format: DocumentFormat;
	content: string;
	assets: Asset[];
	blobs: Map<string, Uint8Array>;
	warnings: string[];
};

/** 指定したフォルダの中のファイルだけを許す。roots がなければ制限しない */
async function allowed(file: string, roots: string[] | undefined): Promise<string> {
	const path = await realpath(resolve(file));
	if (roots && !roots.some((root) => isInside(root, path))) {
		throw new Error(`${file} は、起動時に指定したフォルダ（${roots.join("、")}）の外にあるので送れません`);
	}
	return path;
}

/** 提案する画像を読む。本文から参照する名前は、元のファイル名と中身のハッシュから作る */
export async function readImage(
	file: string,
	roots?: string[],
): Promise<{ asset: Asset; data: Uint8Array }> {
	const path = await allowed(file, roots);
	const extension = extname(path).toLowerCase();
	const type = TYPES[extension];
	if (!type?.startsWith("image/")) throw new Error("画像ではないので送れません");
	const data = new Uint8Array(await readFile(path));
	if (data.byteLength > MAX_ITEM_BYTES) throw new Error("1件の上限（7.5MB）を超えています");
	const hash = await sha256(data);
	const name = basename(path, extname(path)).replace(/[^\p{L}\p{N}_-]+/gu, "-");
	return { asset: { ref: `images/${name}-${hash.slice(0, 8)}${extension}`, hash, type }, data };
}

export async function collect(file: string, roots?: string[]): Promise<Collected> {
	const path = await allowed(file, roots);
	const extension = extname(path).toLowerCase();
	const format = [".md", ".markdown"].includes(extension)
		? "markdown"
		: [".html", ".htm"].includes(extension)
			? "html"
			: undefined;
	if (!format) throw new Error("送れるのは .html、.htm、.md、.markdown だけです");
	const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(path));
	const { content, blobs: embedded } = await extractDataUris(source);
	if (Buffer.byteLength(content) > MAX_ITEM_BYTES) {
		throw new Error("埋め込み画像を除いた本文が、1件の上限（7.5MB）を超えています");
	}

	const assets: Asset[] = [];
	const blobs = new Map<string, Uint8Array>();
	const warnings: string[] = [];
	const add = (ref: string, type: string, hash: string, data: Uint8Array): void => {
		assets.push({ ref, hash, type });
		blobs.set(hash, data);
	};
	for (const blob of embedded) {
		if (blob.data.byteLength > MAX_ITEM_BYTES) {
			throw new Error("埋め込み画像に、1件の上限（7.5MB）を超えるものがあります");
		}
		add(blob.ref, blob.type, blob.hash, blob.data);
	}

	const folder = dirname(path);
	const queue = localRefs(format === "markdown" ? markdownToHtml(content) : content);
	const seen = new Set<string>();
	for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
		if (seen.has(ref)) continue;
		seen.add(ref);
		const type = TYPES[extname(ref).toLowerCase()];
		if (!type) {
			warnings.push(`${ref}：対応していない種類のファイルなので送りません`);
			continue;
		}
		let data: Uint8Array;
		try {
			const target = await realpath(resolve(folder, ref));
			// 資料に ../../ などと書かれていても、フォルダの外のファイルは送らない
			if (!isInside(folder, target)) {
				warnings.push(`${ref}：文書のフォルダの外にあるので送りません`);
				continue;
			}
			data = new Uint8Array(await readFile(target));
		} catch {
			warnings.push(`${ref}：読めません`);
			continue;
		}
		if (data.byteLength > MAX_ITEM_BYTES) {
			warnings.push(`${ref}：1件の上限（7.5MB）を超えているので送りません`);
			continue;
		}
		add(ref, type, await sha256(data), data);
		if (type === "text/css") {
			const base = dirname(ref);
			queue.push(...cssRefs(new TextDecoder().decode(data), base === "." ? "" : base));
		}
	}

	const title = (format === "markdown" ? markdownTitle(content) : htmlTitle(content)) ?? basename(path);
	return { path, title: title.slice(0, 500), format, content, assets, blobs, warnings };
}

export function isInside(folder: string, target: string): boolean {
	const path = relative(folder, target);
	return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}
