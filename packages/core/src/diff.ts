// 変更前後の文から、変わった箇所だけを取り出す。
// docx-redline-axi（MIT、同じ作者）の tokens.py を移植し、保護する部分とまとめ方を加えたもの。
import type { Edit } from "./schema.ts";

export type SplitMode = NonNullable<Edit["split"]>;
/** a[start, end) を b[from, to) に置き換える */
export type Region = { start: number; end: number; from: number; to: number };

/** これより長い組は、時間がかかりすぎるので前後の同じ部分を除くだけにする */
const MAX_LENGTH = 20_000;
const MAX_WORK = 20_000_000;
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/;
/** 語、空白の並び、それ以外の1文字。語の中のアポストロフィは語に含める */
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*|\s+|./gsu;
/** 途中で切ると壊れるので、1つの単位として扱う部分。HTML のタグと文字参照、Markdown のコード、数式、リンク、画像、引用 */
const OBJECT =
	/<!--.*?-->|<\/?[a-z][^>]*>|&#?\w+;|`[^`\n]+`|\$\$.+?\$\$|\$[^$\n]+\$|!?\[[^\]\n]*\]\([^)\n]*\)|\[[@^][^\]\n]*\]/gis;

/** CJK を含む文は1文字ずつ、それ以外は語ごとに比べる */
export const resolveSplit = (mode: SplitMode | "cjk", ...texts: string[]): SplitMode =>
	mode !== "cjk" ? mode : texts.some((t) => CJK.test(t)) ? "char" : "word";

function wordsOf(text: string): string[] {
	const out: string[] = [];
	for (const [chunk] of text.matchAll(WORD)) {
		// 語の間に空白を置かない文字は、1文字を1つの単位にする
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
 * Ratcliff/Obershelp（gestalt pattern matching）。最も長く一致する部分を探し、その左右で同じことを繰り返す。
 * Python の difflib.SequenceMatcher（autojunk=False）と同じ結果になる。
 */
function matchingBlocks(a: string[], b: string[]): Block[] {
	const positions = new Map<string, number[]>();
	for (const [j, unit] of b.entries()) {
		const list = positions.get(unit);
		if (list) list.push(j);
		else positions.set(unit, [j]);
	}
	const places = a.map((unit) => positions.get(unit) ?? []);
	// lengths[j + 1] は、b の j 番目で終わる一致の長さ。1つ前の行の値だけを使うので、後ろの j から埋める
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
				// 同じ長さなら、b の前のほうを選ぶ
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
	// 同じ文が何度も続く長い文では比べる回数が増えすぎるので、途中で打ち切る。残りは全体を変更とみなす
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

/** 一致した部分の間を、変わった箇所として返す。位置は単位の番号 */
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
 * 変更の間に残った短い一致をまとめる。空白だけのときと、空白を含まず両側の変更より短いとき
 *（diff-match-patch の semantic cleanup の条件）。書き直した日本語の文に「の」「が」だけが点々と残るのを防ぐ。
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

/** 変わった箇所を、文字の位置で返す。char では1文字の違いもまとめずに示す */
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

/** 数式やリンクのように1つの単位で変わるものを除き、記号が残っているか */
const hasMarkup = (text: string): boolean =>
	units(text, "word").some(
		(unit) => !(unit.length > 1 && /^[`$![<&]/.test(unit)) && /[*_`~$[\]|\\\n]/.test(unit),
	);
/** 見出し、リスト、引用のように、行全体の書式を変える記号 */
const LINE_MARK = /(?:^|\n)\s*(?:#{1,6}|[-+*>]|\d+[.)])(?:\s|$)/;
const isWholeLines = (text: string, start: number, end: number): boolean => {
	const [head, last] = [text[start], text[end - 1]];
	const startsLine = start === 0 || text[start - 1] === "\n";
	const endsLine = end === text.length || text[end] === "\n";
	return (head === "\n" && endsLine) || (last === "\n" && startsLine);
};

/** 「**太字**」のように、記号の始まりと終わりがそろっているか */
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
 * 1つずつ別に示したり承認したりできる変更に分ける。
 * 記号の片方だけにかかる変更は、もう片方までをまとめる。それでもそろわなければ全体を返す。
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
