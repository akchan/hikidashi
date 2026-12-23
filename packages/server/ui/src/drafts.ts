import {
	makeEdit,
	sha256,
	toBase64,
	type Asset,
	type DocumentFormat,
	type Edit,
} from "@hikidashi/core";
import { keyOf, replaceText, toLocalPath } from "@hikidashi/core/html";
import { imageMarkup } from "@hikidashi/core/mcp";
import type { FromFrame, ImageTarget } from "./frame-agent.ts";
import type { RenderedVersion } from "./render.ts";

/** まだ保存していない書き換え。位置は、書き換えを始めた版の本文で表す */
export type Draft = {
	key: string;
	before: string;
	after: string;
	range?: { start: number; end: number } | undefined;
	/** HTML で、文字を書き換えた要素の番号 */
	hk?: number;
	image?: NewImage;
};

const put = (drafts: Draft[], draft: Draft): Draft[] => {
	const at = drafts.findIndex((d) => d.key === draft.key);
	if (draft.before === draft.after && !draft.image)
		return drafts.filter((d) => d.key !== draft.key);
	return at === -1 ? [...drafts, draft] : drafts.with(at, draft);
};

/** HTML の文章の書き換え。元の本文にない文字なら undefined */
export function editText(
	drafts: Draft[],
	content: string,
	rendered: RenderedVersion,
	message: Extract<FromFrame, { type: "hikidashi:edit" }>,
): Draft[] | undefined {
	const ref = rendered.refs.get(keyOf(message.hk, message.index));
	// スクリプトが書き換えた文字は、元の本文と一致しない
	if (!ref || ref.text !== message.before) return undefined;
	const { start, end } = ref;
	const tail = content.length - end;
	const changed = replaceText(content, [{ ref, text: message.after }]);
	const after = changed.slice(start, changed.length - tail);
	return put(drafts, {
		key: `text:${start}`,
		hk: message.hk,
		before: content.slice(start, end),
		after: message.after === message.before ? content.slice(start, end) : after,
		range: { start, end },
	});
}

const EXTENSIONS: Record<string, string> = {
	"image/jpeg": "jpg",
	"image/svg+xml": "svg",
	"image/x-icon": "ico",
};

export type NewImage = { asset: Asset; url: string; data: Uint8Array<ArrayBuffer> };
export type ImageFile = { name: string; mime: string; data: ArrayBuffer };

const withRef = async (file: ImageFile, ref?: string): Promise<NewImage> => {
	const data = new Uint8Array(file.data);
	const hash = await sha256(data);
	const extension = EXTENSIONS[file.mime] ?? file.mime.replace("image/", "");
	const safe = nameOf(file).replace(/[^\p{L}\p{N}_-]+/gu, "-") || "image";
	const path = ref ?? toLocalPath(`images/${safe}-${hash.slice(0, 8)}.${extension}`) ?? hash;
	return {
		asset: { ref: path, hash, type: file.mime },
		url: `data:${file.mime};base64,${toBase64(data)}`,
		data,
	};
};
const nameOf = (file: ImageFile): string => file.name.replace(/\.[^.]*$/, "");

export async function newImage(
	format: DocumentFormat,
	file: ImageFile,
): Promise<{ image: NewImage; markup: string }> {
	const image = await withRef(file);
	return { image, markup: imageMarkup(format, image.asset.ref, nameOf(file)) };
}

export async function replacedImage(ref: string, file: ImageFile): Promise<Draft> {
	const before = ref.startsWith("hikidashi-blob:") ? "埋め込み画像" : ref;
	return { key: `image:${ref}`, before, after: file.name, image: await withRef(file, ref) };
}

/** HTML の画像の差し替えか追加 */
export async function editImage(
	rendered: RenderedVersion,
	target: ImageTarget,
	file: ImageFile,
): Promise<Draft | undefined> {
	if ("image" in target) {
		const ref = rendered.images[target.image]?.ref;
		return ref === undefined ? undefined : replacedImage(ref, file);
	}
	const block = rendered.blocks[target.hk];
	if (!block) return undefined;
	const { image, markup } = await newImage("html", file);
	const isPart = /^(td|th|li|dd|dt|figcaption|summary)$/.test(block.tag);
	const at = isPart ? block.innerEnd : block.end;
	return {
		key: `insert:${at}:${image.asset.hash}`,
		before: "",
		after: isPart ? markup : `\n${markup}`,
		range: { start: at, end: at },
		image,
	};
}

export const putDraft = put;

export function toEdits(content: string, drafts: Draft[]): { edits: Edit[]; assets: Asset[] } {
	return {
		edits: drafts.flatMap((d) =>
			d.range ? [makeEdit(content, d.range.start, d.range.end, d.after)] : [],
		),
		assets: drafts.flatMap((d) => (d.image ? [d.image.asset] : [])),
	};
}
