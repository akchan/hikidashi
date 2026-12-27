// Takes images embedded in the HTML out of the content and leaves placeholders. On export, the
// original strings are restored.
import type { Asset } from "./schema.ts";

const DATA_URI =
	/data:([\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*);base64,([A-Za-z0-9+/]+={0,2})/g;
export const BLOB_REF = /hikidashi-blob:([0-9a-f]{64}),([\w.+\-/;=]+),/g;

/** Anything shorter than this stays in the content (icons, for example) */
const MIN_BASE64_LENGTH = 4096;

export const blobRef = (hash: string, type: string): string => `hikidashi-blob:${hash},${type},`;

// Uint8Array.fromBase64 is not available in Node.js 24
export const fromBase64 = (text: string): Uint8Array =>
	Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

export function toBase64(data: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < data.length; i += 0x8000) {
		binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

export async function sha256(data: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type Extracted = {
	content: string;
	blobs: Array<{ ref: string; hash: string; type: string; data: Uint8Array }>;
};

export async function extractDataUris(source: string): Promise<Extracted> {
	const blobs = new Map<string, Extracted["blobs"][number]>();
	let content = "";
	let last = 0;
	for (const match of source.matchAll(DATA_URI)) {
		const [whole, type = "", base64 = ""] = match;
		if (base64.length < MIN_BASE64_LENGTH) continue;
		let data: Uint8Array;
		try {
			data = fromBase64(base64);
		} catch {
			continue;
		}
		// Leave it alone if the original string could not be reproduced exactly
		if (toBase64(data) !== base64) continue;
		const hash = await sha256(data);
		const ref = blobRef(hash, type);
		blobs.set(ref, { ref, hash, type, data });
		content += source.slice(last, match.index) + ref;
		last = match.index + whole.length;
	}
	return { content: content + source.slice(last), blobs: [...blobs.values()] };
}

/**
 * Returns the positions of the placeholders in the content and the strings to replace them with.
 * Unknown placeholders are left alone.
 */
export function findBlobRefs(
	content: string,
	toUrl: (ref: string) => string | undefined,
): Array<{ start: number; end: number; text: string }> {
	return [...content.matchAll(BLOB_REF)].flatMap((match) => {
		const text = toUrl(match[0]);
		return text === undefined
			? []
			: [{ start: match.index, end: match.index + match[0].length, text }];
	});
}

const EMBEDDED =
	/hikidashi-blob:[0-9a-f]{64},([\w.+\-/;=]+),|data:([\w.+-]+\/[\w.+-]+)(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=]+/g;

/** Replaces references and data URIs, which mean nothing to a reader */
export const shortenEmbedded = (text: string): string =>
	text.replace(EMBEDDED, (_, one?: string, other?: string) => `embedded ${one ?? other}`);

/** Says which of the embedded images in the content a reference or a data URI stands for */
export function describeEmbedded(ref: string, content: string): string {
	const type = [...ref.matchAll(EMBEDDED)].map((match) => match[1] ?? match[2])[0];
	if (type === undefined) return ref;
	const all = [...content.matchAll(EMBEDDED)];
	const places = all.flatMap((match, i) => (match[0] === ref ? [{ index: match.index, number: i + 1 }] : []));
	if (places.length === 0) return `embedded ${type}`;
	const lines = places.map(({ index }) => content.slice(0, index).split("\n").length);
	const plural = places.length > 1 ? "s" : "";
	const numbers = places.map(({ number }) => number).join(" and ");
	const which = all.length > 1 ? `, number${plural} ${numbers} of ${all.length} embedded images,` : "";
	return `embedded ${type}${which} on line${plural} ${lines.join(" and ")}`;
}

/**
 * A push names an embedded image after its content, but an image that is replaced in the browser
 * keeps the old name. Gives the same image the same name in every version, so that the text around
 * it can be compared
 */
export class ImageNames {
	/** The first name of an image, by hash */
	readonly #names = new Map<string, string>();
	/** The name to use for each reference in the latest version */
	readonly #aliases = new Map<string, string>();
	/** Images that are small enough to stay in the content after a push, by data URI */
	readonly #inline = new Map<string, string>();

	/** Adds the images of the next version */
	next(assets: Asset[], isPush: boolean): void {
		for (const { ref, hash } of assets) {
			if (!ref.startsWith("hikidashi-blob:")) continue;
			const known = isPush ? undefined : this.#aliases.get(ref);
			const name = known ?? this.#names.get(hash) ?? ref;
			this.#aliases.set(ref, name);
			if (!this.#names.has(hash)) this.#names.set(hash, name);
		}
	}

	addInline(uri: string, hash: string): void {
		const name = this.#names.get(hash);
		if (name !== undefined) this.#inline.set(uri, name);
	}

	rename(content: string): string {
		let text = content.replace(BLOB_REF, (ref) => this.#aliases.get(ref) ?? ref);
		for (const [uri, name] of this.#inline) text = text.replaceAll(uri, name);
		return text;
	}

	/** Returns a function that puts back the names that the content uses */
	restorer(content: string): (text: string) => string {
		const originals = new Map<string, string>();
		for (const [ref] of content.matchAll(BLOB_REF)) originals.set(this.#aliases.get(ref) ?? ref, ref);
		for (const [uri, name] of this.#inline) if (content.includes(uri)) originals.set(name, uri);
		return (text) => text.replace(BLOB_REF, (name) => originals.get(name) ?? name);
	}
}
