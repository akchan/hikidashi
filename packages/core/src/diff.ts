// Extracts only the parts that changed between two texts.
// Ported from tokens.py in docx-redline-axi (MIT, same author), with protected units and different
// merging rules.
import type { Edit } from "./schema.ts";

export type SplitMode = NonNullable<Edit["split"]>;
/** Replaces a[start, end) with b[from, to) */
export type Region = { start: number; end: number; from: number; to: number };

/**
 * Comparing anything longer than this takes too long, so only the common prefix and suffix are
 * removed
 */
const MAX_LENGTH = 20_000;
const MAX_WORK = 20_000_000;
export const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/;
/**
 * A word, a run of whitespace, or any other single character. An apostrophe inside a word is part
 * of the word
 */
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*|\s+|./gsu;
/**
 * Parts that would break if split, treated as single units: HTML tags and character references, and
 * Markdown code, formulas, links, images, and citations
 */
const OBJECT =
	/<!--.*?-->|<\/?[a-z][^>]*>|&#?\w+;|`[^`\n]+`|\$\$.+?\$\$|\$[^$\n]+\$|!?\[[^\]\n]*\]\([^)\n]*\)|\[[@^][^\]\n]*\]/gis;

/** Compares character by character if any text contains CJK, and word by word otherwise */
export const resolveSplit = (mode: SplitMode | "cjk", ...texts: string[]): SplitMode =>
	mode !== "cjk" ? mode : texts.some((t) => CJK.test(t)) ? "char" : "word";

function wordsOf(text: string): string[] {
	const out: string[] = [];
	for (const [chunk] of text.matchAll(WORD)) {
		// In scripts that do not put spaces between words, each character is its own unit
		if (CJK.test(chunk)) out.push(...chunk.split(new RegExp(`(${CJK.source})`)).filter(Boolean));
		else out.push(chunk);
	}
	return out;
}

export function units(text: string, split: SplitMode): string[] {
	const out: string[] = [];
	const plain = (part: string): void => {
		for (const unit of split === "char" ? part : wordsOf(part)) out.push(unit);
	};
	let last = 0;
	for (const { 0: object, index } of text.matchAll(OBJECT)) {
		plain(text.slice(last, index));
		out.push(object);
		last = index + object.length;
	}
	plain(text.slice(last));
	return out;
}

type Block = { a: number; b: number; size: number };

/**
 * Ratcliff/Obershelp (gestalt pattern matching). Finds the longest match, then repeats the search
 * on both sides of it. Produces the same result as Python's difflib.SequenceMatcher with
 * autojunk=False.
 */
function matchingBlocks(a: string[], b: string[]): Block[] {
	const positions = new Map<string, number[]>();
	for (const [j, unit] of b.entries()) {
		const list = positions.get(unit);
		if (list) list.push(j);
		else positions.set(unit, [j]);
	}
	const places = a.map((unit) => positions.get(unit) ?? []);
	// lengths[j + 1] is the length of the match ending at b[j]. Only values from the previous row are
	// used, so fill it from the highest j down
	const lengths = new Int32Array(b.length + 1);
	let work = 0;
	const longest = (alo: number, ahi: number, blo: number, bhi: number): Block => {
		let best: Block = { a: alo, b: blo, size: 0 };
		let previous: number[] = [];
		lengths.fill(0, blo, bhi + 1);
		for (let i = alo; i < ahi; i++) {
			const list = places[i] ?? [];
			work += list.length + previous.length;
			for (let k = list.length - 1; k >= 0; k--) {
				const j = list[k] ?? 0;
				if (j < blo || j >= bhi) continue;
				const size = (j > blo ? (lengths[j] ?? 0) : 0) + 1;
				lengths[j + 1] = size;
				// For matches of equal length, prefer the one that comes first in b
				if (size > best.size || (size === best.size && i - size + 1 === best.a)) {
					best = { a: i - size + 1, b: j - size + 1, size };
				}
			}
			for (const j of previous) if (a[i] !== b[j]) lengths[j + 1] = 0;
			previous = list;
		}
		return best;
	};
	const blocks: Block[] = [];
	const queue: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]];
	// A long text that repeats the same sentence needs too many comparisons, so stop partway and
	// treat everything left as changed
	for (let range = queue.pop(); range && work < MAX_WORK; range = queue.pop()) {
		const [alo, ahi, blo, bhi] = range;
		const found = longest(alo, ahi, blo, bhi);
		if (found.size === 0) continue;
		blocks.push(found);
		queue.push([alo, found.a, blo, found.b]);
		queue.push([found.a + found.size, ahi, found.b + found.size, bhi]);
	}
	return blocks.sort((x, y) => x.a - y.a);
}

/** Returns the gaps between matches as changed regions. Positions are unit indexes */
export function unitRegions(a: string[], b: string[]): Region[] {
	const regions: Region[] = [];
	let [start, from] = [0, 0];
	for (const block of [...matchingBlocks(a, b), { a: a.length, b: b.length, size: 0 }]) {
		if (start < block.a || from < block.b) {
			regions.push({ start, end: block.a, from, to: block.b });
		}
		start = block.a + block.size;
		from = block.b + block.size;
	}
	return regions;
}

const lengthOf = (r: Region): number => Math.max(r.end - r.start, r.to - r.from);

/**
 * Merges changes separated by a short match, either when the match is only whitespace or when it
 * contains no whitespace and is shorter than the changes on both sides (the condition used by
 * semantic cleanup in diff-match-patch). This keeps stray particles such as "の" and "が" from being
 * left behind in a rewritten Japanese sentence.
 */
function mergeRegions(text: string, regions: Region[]): Region[] {
	const out: Region[] = [];
	for (let next of regions) {
		for (let last = out.at(-1); last; last = out.at(-1)) {
			const same = text.slice(last.end, next.start);
			const isShort = same.length <= Math.min(lengthOf(last), lengthOf(next));
			if (same.trim() !== "" && (/\s/.test(same) || !isShort)) break;
			next = { start: last.start, end: next.end, from: last.from, to: next.to };
			out.pop();
		}
		out.push(next);
	}
	return out;
}

export function commonEnds(before: string, after: string): { head: number; tail: number } {
	const room = Math.min(before.length, after.length);
	let head = 0;
	while (head < room && before[head] === after[head]) head++;
	let tail = 0;
	while (tail < room - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
	return { head, tail };
}

/**
 * Returns the changed regions as character positions. In "char" mode, even single-character
 * differences are shown without merging
 */
export function diffRegions(before: string, after: string, split: SplitMode = "word"): Region[] {
	if (before === after) return [];
	if (before.length + after.length > MAX_LENGTH) {
		const { head, tail } = commonEnds(before, after);
		return [{ start: head, end: before.length - tail, from: head, to: after.length - tail }];
	}
	const [a, b] = [units(before, split), units(after, split)];
	const offsets = (list: string[]): number[] => {
		const out = [0];
		for (const unit of list) out.push((out.at(-1) ?? 0) + unit.length);
		return out;
	};
	const [inA, inB] = [offsets(a), offsets(b)];
	const regions = unitRegions(a, b).map((r) => ({
		start: inA[r.start] ?? 0,
		end: inA[r.end] ?? 0,
		from: inB[r.from] ?? 0,
		to: inB[r.to] ?? 0,
	}));
	return split === "word" ? mergeRegions(before, regions) : regions;
}

/**
 * Whether any markup remains, not counting things that change as a single unit such as formulas and
 * links
 */
const hasMarkup = (text: string): boolean =>
	units(text, "word").some(
		(unit) => !(unit.length > 1 && /^[`$![<&]/.test(unit)) && /[*_`~$[\]|\\\n]/.test(unit),
	);
/** Markers that format a whole line, such as headings, lists, and quotes */
const LINE_MARK = /(?:^|\n)\s*(?:#{1,6}|[-+*>]|\d+[.)])(?:\s|$)/;
const isWholeLines = (text: string, start: number, end: number): boolean => {
	const [head, last] = [text[start], text[end - 1]];
	const startsLine = start === 0 || text[start - 1] === "\n";
	const endsLine = end === text.length || text[end] === "\n";
	return (head === "\n" && endsLine) || (last === "\n" && startsLine);
};

/** Whether every opening marker has a matching closing one, as in "**bold**" */
const isBalanced = (text: string): boolean => {
	const open: string[] = [];
	for (const [mark] of text.matchAll(/\*+|_+|~+|`+|\$+|[[\]|\\\n]/g)) {
		if (/^[|\\\n]$/.test(mark)) return false;
		const start = mark === "]" ? "[" : mark;
		if (mark !== "[" && open.at(-1) === start) open.pop();
		else if (mark === "]") return false;
		else open.push(mark);
	}
	return open.length === 0;
};
const isClean = (text: string, start: number, end: number): boolean => {
	if (start === end || isWholeLines(text, start, end)) return true;
	const part = text.slice(start, end);
	const startsLine = start === 0 || text[start - 1] === "\n";
	return !(startsLine && LINE_MARK.test(part)) && (!hasMarkup(part) || isBalanced(part));
};

/**
 * Splits the changes into parts that can each be shown and approved separately. A change that
 * touches only one side of a pair of markers is extended to include the other side. If the markers
 * still do not balance, the whole text is returned as one region.
 */
export function separateRegions(before: string, after: string, split?: SplitMode): Region[] {
	const found: Region[] = [];
	let isOpen = false;
	for (const next of diffRegions(before, after, split)) {
		const last: Region | undefined = isOpen ? found.pop() : undefined;
		const region: Region = last ? { ...next, start: last.start, from: last.from } : next;
		found.push(region);
		isOpen = !(
			isClean(before, region.start, region.end) && isClean(after, region.from, region.to)
		);
	}
	return isOpen ? [{ start: 0, end: before.length, from: 0, to: after.length }] : found;
}

/** Changed parts longer than this are not compared in detail */
const MAX_DETAIL = 4000;
/** The parts of an edit that change something, as positions in its before and after */
export function narrowed({ before, after }: Pick<Edit, "before" | "after">): Region[] {
	if (before.length + after.length <= MAX_DETAIL) return diffRegions(before, after);
	const { head, tail } = commonEnds(before, after);
	return [{ start: head, end: before.length - tail, from: head, to: after.length - tail }];
}
