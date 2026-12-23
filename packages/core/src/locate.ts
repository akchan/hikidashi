import type { Edit } from "./schema.ts";

const CONTEXT = 64;

export type Splice = { start: number; end: number; text: string };

export function applySplices(source: string, splices: Splice[]): string {
	let out = "";
	let last = 0;
	// 同じ位置では挿入（長さ0）を先にする
	for (const s of [...splices].sort((a, b) => a.start - b.start || a.end - b.end)) {
		if (s.start < last) continue; // 先に置き換えた範囲の内側
		out += source.slice(last, s.start) + s.text;
		last = s.end;
	}
	return out + source.slice(last);
}

export type Located = { start: number; end: number };

export function occurrences(content: string, needle: string): number[] {
	const found: number[] = [];
	if (needle === "") return found;
	for (let at = content.indexOf(needle); at !== -1; at = content.indexOf(needle, at + 1)) {
		found.push(at);
		if (found.length > 1000) break;
	}
	return found;
}

/** 本文の中で、変更の対象が1か所に決まればその位置を返す。決まらなければ見つかった数を返す。 */
export function locateEdit(
	content: string,
	edit: Pick<Edit, "before" | "prefix" | "suffix" | "at">,
): Located | { matches: number } {
	if (edit.at !== undefined && edit.at >= edit.prefix.length) {
		const from = edit.at - edit.prefix.length;
		if (content.startsWith(edit.prefix + edit.before + edit.suffix, from)) {
			return { start: edit.at, end: edit.at + edit.before.length };
		}
	}
	const exact = occurrences(content, edit.prefix + edit.before + edit.suffix);
	const [only] = exact;
	if (exact.length === 1 && only !== undefined) {
		const start = only + edit.prefix.length;
		return { start, end: start + edit.before.length };
	}
	// 前後の文が変わっていても、対象そのものが1か所なら決まる
	const plain = occurrences(content, edit.before);
	const [single] = plain;
	if (plain.length === 1 && single !== undefined) {
		return { start: single, end: single + edit.before.length };
	}
	return { matches: plain.length };
}

/** 本文の範囲から、前後の文を付けた変更を作る */
export function makeEdit(content: string, start: number, end: number, after: string): Edit {
	return {
		before: content.slice(start, end),
		after,
		prefix: content.slice(Math.max(0, start - CONTEXT), start),
		suffix: content.slice(end, end + CONTEXT),
		at: start,
	};
}

export class EditError extends Error {
	readonly index: number;
	readonly matches: number;
	constructor(index: number, matches: number) {
		super(
			matches === 0
				? "変更の対象が本文に見つかりません"
				: `変更の対象が本文に${matches}か所あり、1つに決まりません。前後の文を含めてください`,
		);
		this.index = index;
		this.matches = matches;
	}
}

/** 位置はすべて元の本文で決めてから、まとめて置き換える */
export function applyEdits(content: string, edits: Edit[]): string {
	const splices = edits.map((edit, index) => {
		const at = locateEdit(content, edit);
		if ("matches" in at) throw new EditError(index, at.matches);
		return { ...at, after: edit.after, index };
	});
	splices.sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
	let out = "";
	let last = 0;
	for (const splice of splices) {
		if (splice.start < last) throw new EditError(splice.index, 0);
		out += content.slice(last, splice.start) + splice.after;
		last = splice.end;
	}
	return out + content.slice(last);
}

/** edits を反映したあとの本文に合わせて、別の変更の位置と前後の文を付け直す。範囲が重なるなら undefined */
export function rebaseEdit(
	content: string,
	edits: Edit[],
	next: string,
	edit: Edit,
): Edit | undefined {
	const at = locateEdit(content, edit);
	if ("matches" in at) return undefined;
	let shift = 0;
	for (const done of edits) {
		const span = locateEdit(content, done);
		if ("matches" in span) return undefined;
		// 同じ位置への挿入が並ぶときは、先に反映したものの後ろに置く
		if (span.end <= at.start) shift += done.after.length - (span.end - span.start);
		else if (span.start < at.end) return undefined;
	}
	const moved = makeEdit(next, at.start + shift, at.end + shift, edit.after);
	return moved.before === edit.before ? { ...edit, ...moved } : undefined;
}

export type QuoteAnchor = { quote: string; prefix: string; suffix: string };

/**
 * 表示された文章の中から引用を探す。text は空白をすべて除いたもの。
 * 引用した文そのものが書き換わっていても、前後の文か、引用の始まりと終わりが残っていれば位置を決める。
 * 隔離した枠の中に文字列として渡すので、この関数の外のものを参照しないこと。
 */
export function locateQuote(text: string, anchor: QuoteAnchor): Located | undefined {
	const strip = (value: string): string => value.replace(/\s+/g, "");
	const quote = strip(anchor.quote);
	if (quote === "") return undefined;
	const prefix = strip(anchor.prefix);
	const suffix = strip(anchor.suffix);
	const context = prefix.length + suffix.length;
	let best = -1;
	let bestScore = -1;
	let count = 0;
	for (let at = text.indexOf(quote); at !== -1 && count < 1000; at = text.indexOf(quote, at + 1)) {
		count++;
		let score = 0;
		for (let i = 1; i <= prefix.length && text[at - i] === prefix[prefix.length - i]; i++) score++;
		const end = at + quote.length;
		for (let i = 0; i < suffix.length && text[end + i] === suffix[i]; i++) score++;
		if (score > bestScore) {
			best = at;
			bestScore = score;
		}
	}
	// 短い引用は、前後の文も合わなければ別の場所とみなす
	const isElsewhere = context > 0 && quote.length < 8 && bestScore < Math.min(6, context);
	if (best >= 0 && !isElsewhere) return { start: best, end: best + quote.length };

	const only = (part: string): number => {
		const at = part.length < 6 ? -1 : text.indexOf(part);
		return at !== -1 && text.indexOf(part, at + 1) === -1 ? at : -1;
	};
	const limit = quote.length * 2 + 40;
	const [before, after] = [prefix.slice(-16), suffix.slice(0, 16)];
	const [from, to] = [only(before), only(after)];
	if (from !== -1 && to !== -1) {
		const start = from + before.length;
		return start < to && to - start <= limit ? { start, end: to } : undefined;
	}
	// 始まりと終わりのそれぞれで、残っているいちばん長い部分を探す
	const most = Math.min(12, quote.length - 1);
	let head: Located | undefined;
	let tail: Located | undefined;
	for (let size = most; size >= 6; size--) {
		const [first, last] = [only(quote.slice(0, size)), only(quote.slice(-size))];
		if (!head && first !== -1) head = { start: first, end: first + size };
		if (!tail && last !== -1) tail = { start: last, end: last + size };
	}
	if (!head || !tail) return head ?? tail;
	const isNear = head.start < tail.end && tail.end - head.start <= limit;
	return isNear ? { start: head.start, end: tail.end } : undefined;
}
