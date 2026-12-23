// HTML に直接埋め込まれた画像を本文から外し、代わりの印を置く。取り出すときは元の文字列に戻す。
const DATA_URI =
	/data:([\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*);base64,([A-Za-z0-9+/]+={0,2})/g;
const BLOB_REF = /hikidashi-blob:([0-9a-f]{64}),([\w.+\-/;=]+),/g;

/** これより短いものは本文に残す（アイコンなど） */
const MIN_BASE64_LENGTH = 4096;

export const blobRef = (hash: string, type: string): string => `hikidashi-blob:${hash},${type},`;

// Uint8Array.fromBase64 は Node.js 24 にないので使わない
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
		// 元の文字列に戻せない表記なら触らない
		if (toBase64(data) !== base64) continue;
		const hash = await sha256(data);
		const ref = blobRef(hash, type);
		blobs.set(ref, { ref, hash, type, data });
		content += source.slice(last, match.index) + ref;
		last = match.index + whole.length;
	}
	return { content: content + source.slice(last), blobs: [...blobs.values()] };
}

/** 本文の中の印の位置と、置き換える文字列を返す。知らない印は触らない。 */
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
