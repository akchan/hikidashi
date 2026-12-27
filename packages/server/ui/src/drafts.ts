import {
	applyEdits,
	followChanges,
	locateEdit,
	makeEdit,
	sha256,
	toBase64,
	type Asset,
	type DocumentFormat,
	type Edit,
	type Proposal,
} from "@hikidashi/core";
import { keyOf, replaceText, toLocalPath } from "@hikidashi/core/html";
import { imageMarkup } from "@hikidashi/core/mcp";
import type { FromFrame, ImageTarget } from "./frame-agent.ts";
import { t } from "./i18n.ts";
import type { LoadedVersion } from "./api.ts";
import type { RenderedVersion } from "./render.ts";

/** An edit. Positions refer to the content of the version that is shown */
export type Draft = {
	key: string;
	before: string;
	after: string;
	range?: { start: number; end: number } | undefined;
	/** For HTML, the number of the element whose text was edited */
	hk?: number;
	/** For HTML, which text of the element was edited, and what it says now */
	typed?: { index: number; text: string };
	image?: NewImage;
};

const put = (drafts: Draft[], draft: Draft): Draft[] => {
	const at = drafts.findIndex((d) => d.key === draft.key);
	if (draft.before === draft.after && !draft.image)
		return drafts.filter((d) => d.key !== draft.key);
	return at === -1 ? [...drafts, draft] : drafts.with(at, draft);
};

/**
 * Edits the text of an HTML document. Returns undefined if the text is not in the original content
 */
export function editText(
	drafts: Draft[],
	content: string,
	rendered: RenderedVersion,
	message: Extract<FromFrame, { type: "hikidashi:edit" }>,
): Draft[] | undefined {
	const ref = rendered.refs.get(keyOf(message.hk, message.index));
	// Text rewritten by a script does not match the original content
	if (!ref || ref.text !== message.before) return undefined;
	const { start, end } = ref;
	const tail = content.length - end;
	const changed = replaceText(content, [{ ref, text: message.after }]);
	const after = changed.slice(start, changed.length - tail);
	return put(drafts, {
		key: `text:${start}`,
		hk: message.hk,
		typed: { index: message.index, text: message.after },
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
	const before = ref.startsWith("hikidashi-blob:") ? t("埋め込み画像", "Embedded image") : ref;
	return { key: `image:${ref}`, before, after: file.name, image: await withRef(file, ref) };
}

/** Replaces or adds an image in an HTML document */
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

/**
 * An HTML version that stays on the screen although the user's edits to it have been saved as newer
 * versions. Showing each of them would interrupt the typing and clear the undo history
 */
export type Kept = {
	shown: LoadedVersion;
	/** The edits to the shown version that have been saved */
	saved: Draft[];
	/** The number and the content of the version that contains them */
	version: number;
	content: string;
	/** Whether that version also has changes that are not on the screen, so it has to be shown */
	isOutdated: boolean;
	/** The state before the last save, for as long as the UI does not know the new version */
	previous?: Kept;
};

export const keep = (shown: LoadedVersion): Kept => ({
	shown,
	saved: [],
	version: shown.version,
	content: shown.content,
	isOutdated: false,
});

const isSame = (a: Draft | undefined, b: Draft | undefined): boolean =>
	a?.after === b?.after && a?.image?.asset.hash === b?.image?.asset.hash;

type Place = { draft: Draft; old: string; next: string; start: number; end: number; at: number };
/** Every place that was edited. at is where old starts in the content that has the saved edits */
function placesOf(saved: Draft[], drafts: Draft[]): Place[] {
	const before = new Map(saved.map((d) => [d.key, d]));
	const now = new Map(drafts.map((d) => [d.key, d]));
	let shift = 0;
	return [...new Map([...before, ...now]).values()]
		.flatMap((draft) => (draft.range ? [{ draft, ...draft.range }] : []))
		.sort((a, b) => a.start - b.start || a.end - b.end)
		.map(({ draft, start, end }) => {
			const old = before.get(draft.key)?.after ?? draft.before;
			const next = now.get(draft.key)?.after ?? draft.before;
			const at = start + shift;
			shift += old.length - (end - start);
			return { draft, old, next, start, end, at };
		});
}

/** The edits that are not saved yet. An edit that was undone after it was saved also counts */
export function unsavedOf(saved: Draft[], drafts: Draft[]): Draft[] {
	const undone = saved
		.filter((d) => !drafts.some(({ key }) => key === d.key))
		.map((d) => ({ ...d, before: d.after, after: d.before }));
	return [
		...drafts.filter(
			(d) =>
				!isSame(
					d,
					saved.find(({ key }) => key === d.key),
				),
		),
		...undone,
	];
}

/** What has to be saved so that the document has all of the edits, and its content afterwards */
export function editsSince(
	{ saved, content }: Kept,
	drafts: Draft[],
): { edits: Edit[]; assets: Asset[]; content: string } {
	const edits = placesOf(saved, drafts)
		.filter(({ old, next }) => old !== next)
		.map(({ old, next, at }) => makeEdit(content, at, at + old.length, next));
	return {
		edits,
		assets: unsavedOf(saved, drafts).flatMap((d) => (d.image ? [d.image.asset] : [])),
		content: applyEdits(content, edits),
	};
}

/**
 * The state to save if some of the edits have no place in the newest version, because their text
 * was changed there. Leaves those out, so that they do not keep the others from being saved
 */
export function placeable(kept: Kept, drafts: Draft[], hasPlace: (edit: Edit) => boolean): Draft[] {
	const old = new Map(kept.saved.map((d) => [d.key, d]));
	const blocked = new Set<string>();
	for (const { key } of unsavedOf(kept.saved, drafts)) {
		const alone = [
			...kept.saved.filter((d) => d.key !== key),
			...drafts.filter((d) => d.key === key),
		];
		if (!editsSince(kept, alone).edits.every(hasPlace)) blocked.add(key);
	}
	const now = new Set(drafts.map((d) => d.key));
	return [
		...kept.saved.filter(({ key }) => blocked.has(key) && !now.has(key)),
		...drafts.flatMap((d) => (blocked.has(d.key) ? (old.get(d.key) ?? []) : [d])),
	];
}

/** Finds an element in another version. Returns undefined if its text is not the same there */
export function blockIn(
	{ saved, content }: Kept,
	block: { start: number; end: number },
	next: Pick<LoadedVersion, "content">,
	blocks: RenderedVersion["blocks"],
): number | undefined {
	const [from, to] = [block.start, block.end].map((at) =>
		placesOf(saved, []).reduce(
			(sum, { old, start, end }) => (end <= at ? sum + old.length - (end - start) : sum),
			at,
		),
	);
	const edit = makeEdit(content, from ?? 0, to ?? 0, "");
	const at = followChanges(content, next.content)(edit)?.at;
	const found = blocks.findIndex(({ start }) => start === at);
	return at === undefined || found === -1 ? undefined : found;
}

/**
 * Finds the places of proposals in the version that is shown. Leaves out those that can no longer be
 * approved. Returns undefined if one is about text that is not on the screen as it was saved
 */
export function proposalsIn(kept: Kept, proposals: Proposal[]): Proposal[] | undefined {
	const places = placesOf(kept.saved, []);
	const found: Proposal[] = [];
	for (const proposal of proposals) {
		if (!proposal.edit) {
			found.push(proposal);
			continue;
		}
		const at = locateEdit(kept.content, proposal.edit);
		if ("matches" in at) continue;
		let shift = 0;
		for (const { old, start, end, at: from } of places) {
			if (from + old.length <= at.start) shift = end - start - old.length + shift;
			else if (from < at.end) return undefined;
		}
		const { lost: _, ...edit } = proposal.edit;
		const { content } = kept.shown;
		const moved = makeEdit(content, at.start + shift, at.end + shift, edit.after);
		found.push({ ...proposal, edit: { ...edit, ...moved } });
	}
	return found;
}
