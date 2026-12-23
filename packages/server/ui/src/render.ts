import { diffRegions, locateEdit, locateQuote, type Asset, type Proposal } from "@hikidashi/core";
import { renderHtml, visibleLines, type Mark, type Rendered } from "@hikidashi/core/html";
import type { LoadedVersion, Files } from "./api.ts";
import { frameAgent } from "./frame-agent.ts";
import { COLORS } from "./people.ts";

const AGENT = `<script>(${frameAgent.toString()})(${locateQuote.toString()}, ${JSON.stringify(COLORS)})</script>`;

export type RenderedVersion = Omit<Rendered, "html"> & {
	html: string;
	/** 本文に重ねられない提案の、対象の文章 */
	quotes: Map<string, string>;
};

/** 本文に対象が見つからず、承認できない提案か */
export const isStale = (content: string, proposal: Proposal): boolean =>
	proposal.edit !== null && "matches" in locateEdit(content, proposal.edit);

/** 隔離した枠に渡す HTML を作る。提案を本文に重ねる */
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
		// 差し替える画像は承認するまで元のまま見せ、新しく加わる画像だけを出す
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
		marks.push({ id: proposal.id, ...at, after, parts });
	}
	const file = (ref: string) => {
		const asset = added.get(ref);
		return (asset && extra.get(asset.hash)) ?? version.files.get(ref);
	};
	const rendered = renderHtml(content, {
		assetUrl: (ref) => file(ref)?.url,
		assetText: (ref) => file(ref)?.text,
		head: AGENT,
		marks,
	});
	const quotes = new Map(
		usable.flatMap((p) => (p.edit ? [[p.id, visibleLines(p.edit.before).join(" ")] as const] : [])),
	);
	return { ...rendered, quotes };
}

export type Patch = { hk: number; html: string };
const HOLDER = "[data-hk]";
const hkOf = (element: Element): number => Number(element.getAttribute("data-hk"));

/**
 * 枠を読み直さずに、違いのある要素の中身だけを入れ替えるための一覧。
 * 要素の番号は元の本文で決まるので、提案が増減しても変わらない。番号のある要素の外が違えば undefined。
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
	/** 番号のある子孫の中身を除いた HTML */
	const outline = (root: Element): string => {
		const copy = root.cloneNode(true) as Element;
		for (const child of nearest(copy)) child.replaceChildren();
		return copy.innerHTML;
	};
	const patches: Patch[] = [];
	const visit = (x: Element, y: Element, isRoot: boolean): boolean => {
		if (!isRoot && !always.has(hkOf(y)) && x.innerHTML === y.innerHTML) {
			// 中に入れ替えの必要なものがなければ、ここで終わる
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
