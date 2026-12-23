// AI が渡した変更の一覧を、本文での位置が決まった提案にする。
// 決まらないものは作らず、直し方が分かる理由を付けて返す（docx-redline-axi の planner.py を参考にした）。
import { diffRegions, resolveSplit, type SplitMode } from "./diff.ts";
import { locateEdit, makeEdit, occurrences } from "./locate.ts";
import type { Edit, Proposal } from "./schema.ts";

export type EditRequest = {
	old_text: string;
	new_text: string;
	reason?: string | undefined;
	replace_all?: boolean | undefined;
	/** 探す行。例：12、12-20、3,10-12、120- */
	lines?: string | undefined;
};
export const LINES = /^\d+(-\d*)?(,\d+(-\d*)?)*$/;

export type SkipCode =
	| "not_found"
	| "ambiguous"
	| "conflict"
	| "no_change"
	| "already_proposed"
	| "failed";
type Occurrence = { line: number; before: string; after: string };
export type Skipped = {
	index: number;
	code: SkipCode;
	detail: string;
	occurrences?: Occurrence[];
};
export type Planned = {
	index: number;
	line: number;
	edit: Edit;
	reason: string;
	changes: Array<{ delete: string; insert: string }>;
	/** 対象の範囲が重なる未処理の提案。先にどちらかが承認されると、もう一方は承認できなくなる */
	overlaps: string[];
};

const CONTEXT = 20;
const MAX_QUOTED = 10;
export const MAX_PLACES = 200;

type Span = { start: number; end: number };
/** 挿入（長さ0）は、触れているだけでも前後が決まらないので重なりとみなす */
const overlaps = (a: Span, b: Span): boolean =>
	a.start === a.end || b.start === b.end
		? a.start <= b.end && b.start <= a.end
		: a.start < b.end && b.start < a.end;

export function lineCounter(content: string): (at: number) => number {
	const starts = [0];
	for (let at = content.indexOf("\n"); at !== -1; at = content.indexOf("\n", at + 1)) {
		starts.push(at + 1);
	}
	return (at) => {
		let [low, high] = [0, starts.length];
		while (low < high) {
			const middle = (low + high) >> 1;
			if ((starts[middle] ?? 0) <= at) low = middle + 1;
			else high = middle;
		}
		return low;
	};
}
export const lineAt = (content: string, at: number): number => lineCounter(content)(at);

const isInLines = (lines: string, line: number): boolean =>
	lines.split(",").some((part) => {
		const [from, to] = part.split("-");
		return line >= Number(from) && (to === undefined ? line === Number(from) : !to || line <= +to);
	});

/** 記号と空白を除いた文字。AI が画面の文字を写したときに、それと気付けるようにする */
const plain = (text: string): string => text.replace(/<[^>]*>|[*_`~\s]/g, "");

export function planEdits(
	content: string,
	requests: EditRequest[],
	split: SplitMode | "cjk",
	pending: Proposal[],
): { planned: Planned[]; skipped: Skipped[] } {
	const lineOf = lineCounter(content);
	const skipped: Skipped[] = [];
	const found: Array<Span & { index: number; request: EditRequest }> = [];
	for (const [index, request] of requests.entries()) {
		const { old_text: before, new_text: after, lines } = request;
		const skip = (code: SkipCode, detail: string, places?: number[]): void => {
			const quoted = places?.slice(0, MAX_QUOTED).map((at) => ({
				line: lineOf(at),
				before: content.slice(Math.max(0, at - CONTEXT), at),
				after: content.slice(at + before.length, at + before.length + CONTEXT),
			}));
			skipped.push({ index, code, detail, ...(quoted ? { occurrences: quoted } : {}) });
		};
		if (before === after) {
			skip("no_change", "old_text と new_text が同じです");
			continue;
		}
		const all = occurrences(content, before);
		const places = lines ? all.filter((at) => isInLines(lines, lineOf(at))) : all;
		if (places.length === 0) {
			if (all.length > 0) {
				skip("not_found", `${lines}行目にはありません。ほかの行に${all.length}か所あります`, all);
			} else if (plain(before) !== "" && plain(content).includes(plain(before))) {
				skip(
					"not_found",
					"文字は本文にありますが、間のタグ、記号、空白、改行が違います。read_document の content からそのまま写してください",
				);
			} else skip("not_found", "本文にありません。read_document で今の本文を読み直してください");
			continue;
		}
		if (places.length > 1 && !request.replace_all) {
			skip(
				"ambiguous",
				`${places.length}か所あります。old_text に前後の文を加えるか、lines で行を絞るか、すべて変えるなら replace_all を true にしてください`,
				places,
			);
			continue;
		}
		if (places.length > MAX_PLACES) {
			skip("ambiguous", `${places.length}か所あります。一度に提案できるのは${MAX_PLACES}か所までです`);
			continue;
		}
		if (places.some((at, i) => i > 0 && at - (places[i - 1] ?? 0) < before.length)) {
			skip("conflict", "old_text の一致する箇所どうしが重なっています。old_text を長くしてください", places);
			continue;
		}
		for (const start of places) found.push({ index, request, start, end: start + before.length });
	}

	// 重なったものは、どれを優先するかを決めずに、すべて返す
	const conflicts = new Map<number, Set<number>>();
	const sorted = [...found].sort((a, b) => a.start - b.start);
	for (const [i, a] of sorted.entries()) {
		for (const b of sorted.slice(i + 1)) {
			if (b.start > a.end) break;
			if (a.index === b.index || !overlaps(a, b)) continue;
			for (const [one, other] of [[a.index, b.index], [b.index, a.index]] as const) {
				conflicts.set(one, (conflicts.get(one) ?? new Set()).add(other));
			}
		}
	}
	for (const [index, others] of conflicts) {
		const list = [...others].sort((a, b) => a - b).join("、");
		skipped.push({
			index,
			code: "conflict",
			detail: `対象の範囲が index ${list} と重なっています。1件にまとめてください`,
		});
	}

	const existing = pending.flatMap((p) => {
		const at = p.edit && locateEdit(content, p.edit);
		return p.edit && at && "start" in at ? [{ ...at, id: p.id, after: p.edit.after }] : [];
	});
	const planned: Planned[] = [];
	const repeated = new Map<number, string>();
	for (const { index, request, start, end } of found) {
		if (conflicts.has(index)) continue;
		const { old_text: before, new_text: after } = request;
		const near = existing.filter((p) => overlaps(p, { start, end }));
		const same = near.find((p) => p.start === start && p.end === end && p.after === after);
		if (same) {
			repeated.set(index, same.id);
			continue;
		}
		const resolved = resolveSplit(split, before, after);
		planned.push({
			index,
			line: lineOf(start),
			edit: { ...makeEdit(content, start, end, after), split: resolved },
			reason: request.reason ?? "",
			changes: diffRegions(before, after, resolved).map((r) => ({
				delete: before.slice(r.start, r.end),
				insert: after.slice(r.from, r.to),
			})),
			overlaps: near.map((p) => p.id),
		});
	}
	for (const [index, id] of repeated) {
		skipped.push({ index, code: "already_proposed", detail: `同じ提案 ${id} が承認待ちです` });
	}
	return { planned, skipped: skipped.sort((a, b) => a.index - b.index) };
}
