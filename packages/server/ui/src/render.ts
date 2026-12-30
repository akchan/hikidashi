import { diffRegions, locateEdit, locateQuote, type Asset, type Proposal } from "@hikidashi/core";
import { renderHtml, visibleLines, type Mark, type Rendered } from "@hikidashi/core/html";
import type { LoadedVersion, Files } from "./api.ts";
import { frameAgent } from "./frame-agent.ts";
import { glide } from "./glide.ts";
import { COLORS } from "./people.ts";

/**
 * Placeholder placed in head so that patchesOf sees a stable document while each iframe load gets
 * its own fresh saveKey right before being written to the frame.
 */
const AGENT_SLOT = `<!--hk-agent-${crypto.randomUUID()}-->`;
export const withFrameAgent = (html: string, saveKey: string): string =>
	html.replace(
		AGENT_SLOT,
		() =>
			`<script>(${frameAgent.toString()})(${locateQuote.toString()}, ${JSON.stringify(COLORS)}, ${JSON.stringify(saveKey)}, ${glide.toString()})</script>`,
	);

export type RenderedVersion = Omit<Rendered, "html"> & {
	html: string;
	/** Where the proposals that cannot be shown over the content are */
	places: Map<string, Place>;
};

/** The target text, and a selector for the innermost element that contains it */
export type Place = { quote: string; element: string | undefined };

/**
 * Whether the proposal's target cannot be found in the content, so that it can no longer be
 * approved
 */
export const isStale = (content: string, proposal: Proposal): boolean =>
	proposal.edit !== null && "matches" in locateEdit(content, proposal.edit);

/** Builds the HTML passed to the sandboxed frame, with proposals shown over the content */
export function renderVersion(
	version: LoadedVersion,
	proposals: Proposal[],
	extra: Files,
): RenderedVersion {
	const { content } = version;
	const usable = proposals.filter((p) => !isStale(content, p));
	const added = new Map<string, Asset>();
	const marks: Mark[] = [];
	for (const proposal of usable) {
		// Keep showing the original of an image to be replaced until the proposal is approved, and show
		// only newly added images
		for (const asset of proposal.assets) {
			if (!version.files.has(asset.ref)) added.set(asset.ref, asset);
		}
		if (!proposal.edit) continue;
		const at = locateEdit(content, proposal.edit);
		if ("matches" in at) continue;
		const { before, after, split } = proposal.edit;
		const parts = diffRegions(before, after, split).map((r) => ({
			start: at.start + r.start,
			end: at.start + r.end,
			text: after.slice(r.from, r.to),
		}));
		const mark = { id: proposal.id, ...at, after, parts };
		// Of the insertions at the same position, the newest one comes first when approved as well
		if (at.start === at.end) marks.unshift(mark);
		else marks.push(mark);
	}
	const file = (ref: string) => {
		const asset = added.get(ref);
		return (asset && extra.get(asset.hash)) ?? version.files.get(ref);
	};
	const rendered = renderHtml(content, {
		assetUrl: (ref) => file(ref)?.url,
		assetText: (ref) => file(ref)?.text,
		head: AGENT_SLOT,
		marks,
	});
	const places = new Map<string, Place>();
	const elements = [
		...rendered.blocks.map(({ start, end }, i) => ({ start, end, selector: `[data-hk="${i}"]` })),
		...rendered.boxes.map((box, i) => ({ ...box, selector: `[data-hk-box="${i}"]` })),
	];
	for (const { id, start, end } of marks) {
		if (rendered.marked.has(id)) continue;
		const quote = visibleLines(content.slice(start, end)).join(" ");
		// Between two sections, for example, no element contains the target. Use the one before it
		const [holder] = elements
			.filter((e) => e.start <= start && end <= e.end)
			.sort((a, b) => a.end - a.start - (b.end - b.start));
		const [previous] = elements.filter((e) => e.end <= start).sort((a, b) => b.end - a.end);
		places.set(id, { quote, element: (holder ?? previous)?.selector });
	}
	return { ...rendered, places };
}

export type Patch = { hk: number; html: string };
const HOLDER = "[data-hk]";
const hkOf = (element: Element): number => Number(element.getAttribute("data-hk"));

/**
 * Lists what is needed to replace only the contents of the elements that differ, without reloading
 * the frame. Element numbers are based on the original content, so they stay the same when
 * proposals are added or removed. Returns undefined if anything outside the numbered elements
 * differs.
 */
export function patchesOf(before: string, after: string, always: Set<number>): Patch[] | undefined {
	const parser = new DOMParser();
	const [a, b] = [before, after].map((html) => parser.parseFromString(html, "text/html"));
	if (!a || !b) return undefined;
	const nearest = (root: ParentNode): Element[] =>
		[...root.querySelectorAll(HOLDER)].filter((e) => {
			const up = e.parentElement?.closest(HOLDER);
			return !up || up === root || !root.contains(up);
		});
	/** HTML without the contents of numbered descendants */
	const outline = (root: Element): string => {
		const copy = root.cloneNode(true) as Element;
		for (const child of nearest(copy)) child.replaceChildren();
		return copy.innerHTML;
	};
	const patches: Patch[] = [];
	const visit = (x: Element, y: Element, isRoot: boolean): boolean => {
		if (!isRoot && !always.has(hkOf(y)) && x.innerHTML === y.innerHTML) {
			// Stop here if nothing inside needs to be replaced
			if (![...always].some((hk) => y.querySelector(`[data-hk="${hk}"]`))) return true;
		}
		if ((!isRoot && always.has(hkOf(y))) || outline(x) !== outline(y)) {
			if (isRoot) return false;
			patches.push({ hk: hkOf(y), html: y.innerHTML });
			return true;
		}
		const [from, to] = [nearest(x), nearest(y)];
		return from.every((child, i) => {
			const other = to[i];
			return other !== undefined && visit(child, other, false);
		});
	};
	return visit(a.documentElement, b.documentElement, true) ? patches : undefined;
}
