// Collects a document and the images and CSS it references from local files
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, extname, relative, resolve, sep, isAbsolute } from "node:path";
import { MAX_ITEM_BYTES, extractDataUris, sha256, type Asset, type DocumentFormat } from "@hikidashi/core";
import { cssRefs, htmlTitle, localRefs, outsideRefs } from "@hikidashi/core/html";
import { markdownTitle, markdownToHtml } from "@hikidashi/core/markdown";
import { explain } from "./errors.ts";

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

/** Allows only files inside the given folders. No restriction applies if roots is omitted */
async function allowed(file: string, roots: string[] | undefined): Promise<string> {
	const path = await realpath(resolve(file)).catch((error: unknown) => {
		throw explain(error, file);
	});
	if (roots && !roots.some((root) => isInside(root, path))) {
		throw new Error(
			`${file} cannot be sent, because it is outside the allowed folders (${roots.join(", ")}). Pass --root <folder> or re-run hikidashi setup --root <folder> to allow it`,
		);
	}
	return path;
}

const read = (path: string): Promise<Buffer> =>
	readFile(path).catch((error: unknown) => {
		throw explain(error, path);
	});

function decode(data: Uint8Array, file: string): string {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
	} catch {
		throw new Error(`${file} cannot be sent, because it is not in UTF-8. Save it as UTF-8 and try again`);
	}
}

/**
 * Reads an image for a proposal. The name used to reference it from the content is built from the
 * original file name and a hash of the data
 */
export async function readImage(
	file: string,
	roots?: string[],
): Promise<{ asset: Asset; data: Uint8Array }> {
	const path = await allowed(file, roots);
	const extension = extname(path).toLowerCase();
	const type = TYPES[extension];
	if (!type?.startsWith("image/")) throw new Error(`${file} cannot be sent, because it is not an image`);
	const data = new Uint8Array(await read(path));
	if (data.byteLength > MAX_ITEM_BYTES) throw new Error(`${file} exceeds the limit of 7.5 MB`);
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
	if (!format) throw new Error("Only .html, .htm, .md, and .markdown files can be pushed");
	const source = decode(await read(path), file);
	const { content, blobs: embedded } = await extractDataUris(source);
	if (Buffer.byteLength(content) > MAX_ITEM_BYTES) {
		throw new Error("The content exceeds the limit of 7.5 MB, even without its embedded images");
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
			throw new Error("An embedded image exceeds the limit of 7.5 MB");
		}
		add(blob.ref, blob.type, blob.hash, blob.data);
	}

	const folder = dirname(path);
	const html = format === "markdown" ? markdownToHtml(content) : content;
	const queue = localRefs(html);
	const seen = new Set<string>();
	for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
		if (seen.has(ref)) continue;
		seen.add(ref);
		const type = TYPES[extname(ref).toLowerCase()];
		if (!type) {
			warnings.push(`${ref}: not sent, because this type of file is not supported`);
			continue;
		}
		let data: Uint8Array;
		try {
			const target = await realpath(resolve(folder, ref));
			// Never send files outside the folder, even if the document contains paths like ../../
			if (!isInside(folder, target)) {
				warnings.push(`${ref}: not sent, because it is outside the folder of the document`);
				continue;
			}
			data = new Uint8Array(await readFile(target));
		} catch {
			warnings.push(`${ref}: could not be read`);
			continue;
		}
		if (data.byteLength > MAX_ITEM_BYTES) {
			warnings.push(`${ref}: not sent, because it exceeds the limit of 7.5 MB`);
			continue;
		}
		add(ref, type, await sha256(data), data);
		if (type === "text/css") {
			const base = dirname(ref);
			queue.push(...cssRefs(new TextDecoder().decode(data), base === "." ? "" : base));
		}
	}

	for (const ref of outsideRefs(html)) {
		const name = ref.length > 200 ? `${ref.slice(0, 200)}...` : ref;
		warnings.push(`${name}: the browser will not show it, because it is not loaded from outside the folder of the document. Save it next to the document and refer to it with a relative path`);
	}

	const title = (format === "markdown" ? markdownTitle(content) : htmlTitle(content)) ?? basename(path);
	return { path, title: title.slice(0, 500), format, content, assets, blobs, warnings };
}

export function isInside(folder: string, target: string): boolean {
	const path = relative(folder, target);
	return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}
