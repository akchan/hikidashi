// Finds what the user wrote, changed, or deleted in the browser that a pushed version would undo.
// Each place is compared with the pushed content twice, once as it is and once without the user's
// edit. Positions alone are not enough, because the AI can move or reword the text around it.
import { diffArrays } from "diff";
import { BLOB_REF } from "./blob-ref.ts";
import { CJK } from "./diff.ts";
import { occurrences, textAfter, textBefore } from "./locate.ts";
import { lineCounter } from "./plan.ts";
import type { LostEdit } from "./schema.ts";
import { Trace, type Mark, type Step } from "./trace.ts";

/** Lines to compare on each side of an edit */
const MARGIN = 3;
/** Give up on finding the changed lines one by one when more than this have changed */
const MAX_CHANGED_LINES = 2000;
/** Longer parts, or parts that differ more, are only searched for the text of the edit */
const MAX_WINDOW = 12_000;
const MAX_CHANGED_TOKENS = 1000;
/**
 * Limit on the detailed comparisons with the pushed content, so that many edits do not take too
 * long. All comparisons between earlier versions share another one of the same size
 */
const MAX_WORK = 30_000_000;

/** Text this long is recognized wherever it is */
const LONG = 20;
/** Shorter text can be there by chance, so the text next to it is compared as well */
const SHORT = 4;
/** How much of a deleted text has to be back in its place, or somewhere else */
const RESTORED_HERE = 0.7;
const RESTORED_ELSEWHERE = 0.9;
/** Characters that identify a place when the texts cannot be compared in detail */
const CONTEXT = 8;
const SHOWN_CONTEXT = 20;
/** Long enough for a whole reference to an embedded image */
const REACH = 200;

const strip = (text: string): string => text.replace(/\s+/g, "");
const TAG = /<\/?[a-z][^<>]*>/gi;
/** Whether there is more than symbols and tags. The target of a link or an image counts */
const hasWords = (text: string): boolean =>
	/[\p{L}\p{N}]/u.test(text.replace(TAG, (tag) => (/\s(?:src|href)=/i.test(tag) ? "x" : "")));
const countIn = (text: string, part: string): number => occurrences(text, part).length;

/** A line, or several blank lines in a row. The key leaves out whitespace */
type Line = { key: string; start: number; end: number };

function linesOf(text: string): Line[] {
	const lines: Line[] = [];
	for (let start = 0; start < text.length; ) {
		const end = text.indexOf("\n", start) + 1 || text.length;
		const key = strip(text.slice(start, end));
		const last = lines.at(-1);
		if (key === "" && last?.key === "") last.end = end;
		else lines.push({ key, start, end });
		start = end;
	}
	return lines;
}

/** Lines [a0, a1) of the old content were replaced with lines [b0, b1) of the new one */
type Hunk = { a0: number; a1: number; b0: number; b1: number };

function hunksOf(a: Line[], b: Line[]): Hunk[] {
	let head = 0;
	const room = Math.min(a.length, b.length);
	while (head < room && a[head]?.key === b[head]?.key) head++;
	let tail = 0;
	while (tail < room - head && a.at(-1 - tail)?.key === b.at(-1 - tail)?.key) tail++;
	const whole = { a0: head, a1: a.length - tail, b0: head, b1: b.length - tail };
	if (whole.a0 === whole.a1 && whole.b0 === whole.b1) return [];
	const keys = (lines: Line[], from: number, to: number): string[] =>
		lines.slice(from, to).map((line) => line.key);
	const parts = diffArrays(keys(a, whole.a0, whole.a1), keys(b, whole.b0, whole.b1), {
		maxEditLength: MAX_CHANGED_LINES,
	});
	if (!parts) return [whole];
	const hunks: Hunk[] = [];
	let [i, j] = [head, head];
	let current: Hunk | undefined;
	for (const { added, removed, value } of parts) {
		if (!added && !removed) current = undefined;
		else if (!current) hunks.push((current = { a0: i, a1: i, b0: j, b1: j }));
		if (!added) i += value.length;
		if (!removed) j += value.length;
		if (current) [current.a1, current.b1] = [i, j];
	}
	return hunks;
}

/** A tag, a word, a number, a symbol, or a paragraph break. Other whitespace does not count */
type Token = { text: string; start: number; end: number };
const TOKEN =
	/<\/?[a-z][^<>]*>|\n\s*\n\s*|\d+(?:[.,]\d+)*|[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*|[^\s]/gisu;
const PARAGRAPH = "\n";
const CHARACTER = new RegExp(`(${CJK.source})`);

function tokensOf(text: string, offset = 0): Token[] {
	const tokens: Token[] = [];
	for (const { 0: chunk, index } of text.matchAll(TOKEN)) {
		let start = offset + index;
		if (chunk.trim() === "") {
			const isInside = index > 0 && index + chunk.length < text.length;
			if (isInside) tokens.push({ text: PARAGRAPH, start, end: start + chunk.length });
			continue;
		}
		// In scripts that do not put spaces between words, each character is its own word
		for (const part of !chunk.startsWith("<") && CJK.test(chunk) ? chunk.split(CHARACTER) : [chunk]) {
			if (part !== "") tokens.push({ text: part, start, end: start + part.length });
			start += part.length;
		}
	}
	return tokens;
}

/** For each token of a, the index of the same token in b, or -1 */
type Alignment = { matches: number[]; distance: number };

function align(a: Token[], b: Token[]): Alignment | undefined {
	const isSame = (i: number, j: number): boolean => a.at(i)?.text === b.at(j)?.text;
	const room = Math.min(a.length, b.length);
	let head = 0;
	while (head < room && isSame(head, head)) head++;
	let tail = 0;
	while (tail < room - head && isSame(-1 - tail, -1 - tail)) tail++;
	const [restA, restB] = [a.length - head - tail, b.length - head - tail];
	const matches = Array.from({ length: head }, (_, i) => i);
	let distance = restA + restB;
	// A long passage that was only added or removed needs no comparison
	if (restA === 0 || restB === 0) for (let i = 0; i < restA; i++) matches.push(-1);
	else {
		const texts = (tokens: Token[]): string[] =>
			tokens.slice(head, tokens.length - tail).map((token) => token.text);
		const parts = diffArrays(texts(a), texts(b), { maxEditLength: MAX_CHANGED_TOKENS });
		if (!parts) return undefined;
		let j = head;
		distance = 0;
		for (const { added, removed, value } of parts) {
			if (added || removed) distance += value.length;
			if (added) j += value.length;
			else for (const _ of value) matches.push(removed ? -1 : j++);
		}
	}
	for (let i = 0; i < tail; i++) matches.push(b.length - tail + i);
	return { matches, distance };
}

/** Where a sequence of tokens occurs in a list */
function findTokens(list: Token[], part: Token[]): number[] {
	const found: number[] = [];
	const first = part[0]?.text;
	for (let i = 0; first !== undefined && i + part.length <= list.length; i++) {
		if (list[i]?.text !== first) continue;
		if (part.every((token, k) => list[i + k]?.text === token.text)) found.push(i);
	}
	return found;
}

/** The part of both contents around an edit, compared in detail */
type Window = { from: number; to: number; a: Token[]; b: Token[]; alignment: Alignment };
type Range = { start: number; end: number };
/** The lines around an edit in both contents, as positions */
type Lines = { from: number; to: number; fromB: number; toB: number; isChanged: boolean };

/** Compares a content that contains edits of the user with the next version of it */
class Comparison {
	readonly #current: string;
	readonly #next: string;
	readonly #lines: { a: Line[]; b: Line[] };
	readonly #hunks: Hunk[];
	/** The text of the changed lines, without whitespace */
	readonly #removed: string;
	readonly #added: string;
	readonly #windows = new Map<string, Window | undefined>();
	readonly #budget: { work: number };
	#tokens: Token[] | undefined;
	#text: string | undefined;

	constructor(current: string, next: string, budget = { work: MAX_WORK }) {
		this.#budget = budget;
		this.#current = current;
		this.#next = next;
		const [a, b] = [linesOf(current), linesOf(next)];
		this.#lines = { a, b };
		this.#hunks = hunksOf(a, b);
		const textOf = (lines: Line[], ranges: Array<[number, number]>): string =>
			ranges
				.flatMap((range) => lines.slice(...range))
				.map((line) => line.key)
				.join("\n");
		this.#removed = textOf(
			a,
			this.#hunks.map((h) => [h.a0, h.a1]),
		);
		this.#added = textOf(
			b,
			this.#hunks.map((h) => [h.b0, h.b1]),
		);
	}

	isLost(mark: Mark): boolean {
		if (this.#isRestoredElsewhere(mark)) return true;
		const lines = this.#linesAround(mark, MARGIN);
		if (!lines.isChanged) return false;
		const window = this.#windowOf(mark, lines);
		if (window) return this.#isLostIn(mark, window);
		return this.#isMissing(mark, this.#linesAround(mark, 0).isChanged);
	}

	/** The parts of an edit that are still in the next version, or the place of a deletion */
	placesOf(mark: Mark, isLost: boolean): Range[] {
		const lines = this.#linesAround(mark, MARGIN);
		const window = lines.isChanged ? this.#windowOf(mark, lines) : undefined;
		if (window) return this.#places(mark, window, isLost);
		const own = this.#linesAround(mark, 0);
		return own.isChanged ? this.#search(mark, own) : [this.#shifted(mark, own)];
	}

	#isLostIn(mark: Mark, window: Window): boolean {
		const [from, to] = rangeOf(window.a, mark.start, mark.end);
		if (!window.a.slice(from, to).some((token) => hasWords(token.text)))
			return this.#isBack(mark, window);
		const kept = this.#isKept(mark, window, from, to);
		if (kept === "gone") return true;
		// The same number, for example, can also be there for another reason
		const isClear = kept === "moved" || strip(mark.after).length >= 2 * SHORT;
		if (isClear || !hasWords(mark.before)) return false;
		return this.#isBack(mark, window) || this.#isSwapped(mark, window, from, to);
	}

	/** Used instead of isLostIn when too much has changed to compare the texts in detail */
	#isMissing({ start, end, before, after }: Mark, isChanged: boolean): boolean {
		const left = strip(this.#current.slice(Math.max(0, start - 100), start)).slice(-CONTEXT);
		const right = strip(this.#current.slice(end, end + 100)).slice(0, CONTEXT);
		const isKept = (text: string): boolean =>
			countIn(this.#added, text) >= Math.max(1, countIn(this.#removed, text));
		const parts = after.split("\n").filter(hasWords).map(strip);
		const isShort = (text: string): boolean => text.length < 2 * SHORT;
		if (isChanged) {
			for (const [i, part] of parts.entries()) {
				const beside = isShort(part)
					? [
							...(i === 0 ? [left.slice(-SHORT) + part] : []),
							...(i === parts.length - 1 ? [part + right.slice(0, SHORT)] : []),
						]
					: [part];
				if (!beside.some(isKept) && !isKept(this.#lineOf(start))) return true;
			}
		} else if (parts.length > 0) return false;
		const isLine = before.includes("\n") && strip(before).length >= SHORT;
		const old = isLine ? strip(before) : left + strip(before) + right;
		return parts.every(isShort) && countIn(this.#added, old) > countIn(this.#removed, old);
	}

	/** Finds an edit by its text, or a deletion by the text next to it */
	#search({ start, end }: Mark, { from, to, fromB, toB }: Lines): Range[] {
		const expected = fromB + ((start - from) / Math.max(1, to - from)) * (toB - fromB);
		const own = this.#current.slice(start, end);
		if (own.trim() === "") {
			const at = this.#nearest(start, start, expected) ?? Math.round(expected);
			return [{ start: at, end: at }];
		}
		const first = start + own.length - own.trimStart().length;
		const last = first + own.trim().length;
		const at = this.#nearest(first, last, expected) ?? this.#next.indexOf(own.trim());
		return at === -1 ? [] : [{ start: at, end: at + last - first }];
	}

	/**
	 * Where a part of the current content is in the next version, even if it was moved. Of several
	 * places, takes the one with the most similar surroundings, and then the nearest one
	 */
	#nearest(start: number, end: number, expected: number, known: number[] = []): number | undefined {
		const own = this.#current.slice(start, end);
		const left = this.#current.slice(Math.max(0, start - LONG), start);
		const right = this.#current.slice(end, end + LONG);
		const size = own === "" ? CONTEXT : own.length < 2 * SHORT ? SHORT : 0;
		const [before, after] = [left.slice(left.length - size), right.slice(0, size)];
		const find = (text: string, offset: number): number[] =>
			text.trim() === "" ? [] : occurrences(this.#next, text).map((at) => at + offset);
		const found = size === 0 ? find(own, 0) : [...find(before + own, before.length), ...find(own + after, 0)];
		let best: { at: number; score: number } | undefined;
		for (const at of [...known, ...found]) {
			let score = -Math.abs(at - expected) / (this.#next.length + 1);
			score += sameLength(left.split("").reverse(), (i) => this.#next[at - 1 - i]);
			score += sameLength(right.split(""), (i) => this.#next[at + own.length + i]);
			if (!best || score > best.score) best = { at, score };
		}
		return best?.at;
	}

	/** The position of an edit in lines that are the same except for whitespace */
	#shifted({ start, end }: Mark, { from, fromB }: Lines): Range {
		const [current, next] = [this.#current, this.#next];
		const isSpace = (text: string, at: number): boolean => /\s/.test(text[at] ?? "");
		let at = fromB;
		const skip = (): void => {
			while (at < next.length && isSpace(next, at)) at++;
		};
		const advance = (first: number, last: number): void => {
			for (let i = first; i < last; i++) {
				if (isSpace(current, i)) continue;
				skip();
				at++;
			}
		};
		advance(from, start);
		// Keep a line break on the side of the edit that it was on
		if (start < end || start === 0 || current[start - 1] === "\n") skip();
		const first = at;
		advance(start, end);
		return { start: first, end: at };
	}

	#lineOf(at: number): string {
		return this.#lines.a[lineAt(this.#lines.a, at)]?.key ?? "";
	}

	#linesAround(mark: Mark, margin: number): Lines {
		const { a, b } = this.#lines;
		let from = Math.max(0, lineAt(a, mark.start) - margin);
		let to = Math.min(a.length, lineAt(a, Math.max(mark.start, mark.end - 1)) + 1 + margin);
		// Without a margin, only the lines themselves count, and not what was added next to them
		const near = this.#hunks.filter((h) =>
			margin > 0 ? h.a1 >= from && h.a0 <= to : h.a1 > from && h.a0 < to,
		);
		const [first, last] = [near[0], near.at(-1)];
		let [fromB, toB] = [from, to];
		if (first && last) {
			const isPaired = first === last && first.a1 - first.a0 === first.b1 - first.b0;
			// A change to every line, such as replacing a word, leaves the lines in the same order
			if (!isPaired) {
				from = Math.min(from, first.a0);
				to = Math.max(to, last.a1);
			}
			fromB = isPaired ? from + first.b0 - first.a0 : first.b0 - (first.a0 - from);
			toB = isPaired ? to + first.b1 - first.a1 : last.b1 + (to - last.a1);
		} else {
			const before = this.#hunks.findLast((h) => h.a1 <= from);
			const shift = before ? before.b1 - before.a1 : 0;
			[fromB, toB] = [from + shift, to + shift];
		}
		return {
			from: a[from]?.start ?? this.#current.length,
			to: a[to - 1]?.end ?? 0,
			fromB: b[fromB]?.start ?? this.#next.length,
			toB: b[toB - 1]?.end ?? 0,
			isChanged: near.length > 0,
		};
	}

	/** Returns undefined if the part is too long, or if too much has changed */
	#windowOf(mark: Mark, range: Lines): Window | undefined {
		let { from, to, fromB, toB } = range;
		if (to - from > MAX_WINDOW || toB - fromB > MAX_WINDOW) {
			// Leave out the unchanged start and end, for a document that is written on one line
			const [one, other] = [this.#current, this.#next];
			while (from < mark.start - MAX_WINDOW / 10 && fromB < toB && one[from] === other[fromB])
				[from, fromB] = [from + 1, fromB + 1];
			while (to > mark.end + MAX_WINDOW / 10 && toB > fromB && one[to - 1] === other[toB - 1])
				[to, toB] = [to - 1, toB - 1];
			if (to - from > MAX_WINDOW || toB - fromB > MAX_WINDOW) return undefined;
		}
		const key = `${from}-${to}`;
		if (this.#windows.has(key)) return this.#windows.get(key);
		const a = tokensOf(this.#current.slice(from, to), from);
		const b = tokensOf(this.#next.slice(fromB, toB), fromB);
		const alignment = this.#align(a, b);
		const window = alignment && { from, to, a, b, alignment };
		this.#windows.set(key, window);
		return window;
	}

	#align(a: Token[], b: Token[]): Alignment | undefined {
		if (this.#budget.work < 0) return undefined;
		const found = align(a, b);
		const distance = found?.distance ?? MAX_CHANGED_TOKENS;
		this.#budget.work -= a.length + b.length + distance * distance;
		return found;
	}

	/** Whether what the user wrote is still there, line by line */
	#isKept(
		mark: Mark,
		{ a, b, alignment }: Window,
		from: number,
		to: number,
	): "here" | "moved" | "gone" {
		let result: "here" | "moved" = "here";
		for (const [first, last] of linesIn(this.#current, a, from, to)) {
			const start = skipLabel(this.#current, a, first, last);
			const end = skipBreak(a, start, last);
			const part = a.slice(start, end);
			if (!part.some((token) => hasWords(token.text))) continue;
			const text = part.map((token) => token.text).join("");
			// Words of one or two characters, such as particles, are everywhere
			const isWeak = text.length < 3 && !/[\d\p{Script=Latin}]/u.test(text);
			const matches = alignment.matches.slice(start, end);
			const [low, high] = [matches[0] ?? -1, matches.at(-1) ?? -1];
			// Text can be added in the middle, but scattered matches are only a coincidence
			const breaks = matches.filter((at, i) => i > 0 && at !== (matches[i - 1] ?? 0) + 1).length;
			const isClose = high - low < 1.5 * part.length + 1 || breaks <= part.length / 8;
			const isAligned = !matches.includes(-1) && isClose;
			const isBeside = (at: number): boolean =>
				a[start - 1]?.text === b[at - 1]?.text || a[end]?.text === b[at + part.length]?.text;
			if (isAligned && (!isWeak || isBeside(low))) continue;
			const places = findTokens(b, part).filter((at) => !isWeak || isBeside(at));
			if (places.length > 0 && places.length >= findTokens(a, part).length) continue;
			const line = this.#lineOf(a[start]?.start ?? mark.start);
			const isMoved = [line, ...(text.length >= 2 * SHORT ? [strip(text)] : [])].some(
				(key) => key !== "" && countIn(this.#added, key) >= Math.max(1, countIn(this.#removed, key)),
			);
			if (!isMoved) return "gone";
			result = "moved";
		}
		return result;
	}

	/** Whether the next version is closer to the text without the edit than to the one with it */
	#isBack({ start, end, before, after }: Mark, { a, b, from, to, alignment }: Window): boolean {
		// The place of a deletion is uncertain if the text next to it has changed as well
		const whole = tokensOf(before);
		const isLong = strip(before).length >= (before.includes("\n") ? SHORT : 3 * SHORT);
		const isDeletion = !hasWords(after) && hasWords(before);
		if (isDeletion && isLong && findTokens(b, whole).length > findTokens(a, whole).length)
			return true;
		const text = this.#current.slice(from, start) + before + this.#current.slice(end, to);
		const undone = tokensOf(text, from);
		const other = this.#align(undone, b);
		if (!other) return false;
		const [first, last] = rangeOf(undone, start, start + before.length);
		const old = undone.slice(first, last);
		if (other.distance >= alignment.distance) return false;
		const words = old.flatMap(({ text: word }, i) =>
			hasWords(word) ? [{ size: word.length, isBack: other.matches[first + i] !== -1 }] : [],
		);
		const size = words.reduce((sum, word) => sum + word.size, 0);
		const back = words.reduce((sum, word) => sum + (word.isBack ? word.size : 0), 0);
		if (size > 0 && back < size * RESTORED_HERE) return false;
		if (size >= SHORT || (size > 0 && before.includes("\n"))) return true;
		// The tokens on both sides are next to it again
		const range = other.matches.slice(Math.max(0, first - 1), last + 1);
		return range.every((at, i) => at !== -1 && (i === 0 || at === (range[i - 1] ?? 0) + 1));
	}

	/** Whether the text next to a short edit is now next to what the edit replaced */
	#isSwapped({ before }: Mark, { a, b }: Window, from: number, to: number): boolean {
		const beside = (list: Token[]): number[] =>
			[
				[...a.slice(Math.max(0, from - 1), from), ...list],
				[...list, ...a.slice(to, to + 1)],
			].map((part) => findTokens(b, part).length);
		const [own, old] = [beside(a.slice(from, to)), beside(tokensOf(before))];
		return own.every((count) => count === 0) && old.some((count) => count > 0);
	}

	/** Whether a longer passage that the user deleted or replaced is back in another place */
	#isRestoredElsewhere(mark: Mark): boolean {
		const { before, after } = mark;
		const parts = before.split("\n").filter(hasWords).map(strip);
		const size = parts.reduce((sum, part) => sum + part.length, 0);
		if (size < LONG)
			return size > 0 && !hasWords(after) && parts.every((part) => this.#isBackAnywhere(part, mark));
		const back = parts.filter(
			(part) => countIn(this.#added, part) > countIn(this.#removed, part),
		);
		return back.reduce((sum, part) => sum + part.length, 0) >= size * RESTORED_ELSEWHERE;
	}

	/** Whether a short text that the user deleted is back as a line, or next to the same text */
	#isBackAnywhere(part: string, { start, end }: Mark): boolean {
		this.#text ??= this.#lines.a.map((line) => line.key).join("\n");
		if (part.length < SHORT || this.#text.includes(part)) return false;
		if (part.length > SHORT && `\n${this.#added}\n`.includes(`\n${part}\n`)) return true;
		const before = this.#current.slice(Math.max(0, start - LONG), start).split("\n").at(-1) ?? "";
		const after = this.#current.slice(end, end + LONG).split("\n")[0] ?? "";
		const [left, right] = [strip(before).slice(-SHORT), strip(after).slice(0, SHORT)];
		return (
			(left.length > 1 && this.#added.includes(left + part)) ||
			(right.length > 1 && this.#added.includes(part + right))
		);
	}

	/** What is left of an edit, without what was added between its parts */
	#places(mark: Mark, { a, b, alignment }: Window, isLost: boolean): Range[] {
		const [from, to] = rangeOf(a, mark.start, mark.end);
		const { matches } = alignment;
		const start = skipLabel(this.#current, a, from, to);
		const end = skipBreak(a, start, to);
		if (start === end) return [this.#gap(mark, b, matches, from)];
		const own = a.slice(start, end);
		const rangeAt = (tokens: Token[], at: number, length: number): Range[] => {
			const [first, last] = [tokens[at], tokens[at + length - 1]];
			return first && last ? [{ start: first.start, end: last.end }] : [];
		};
		const found = matches.slice(start, end).filter((at) => at !== -1);
		const [first, last] = [own[0], own.at(-1)];
		if (!isLost && first && last) {
			const isWhole = found.length === own.length;
			const isShort = last.end - first.start < 2 * SHORT;
			// A short text can be the same as another one nearby while the edit itself was moved
			const [low, high] = [found[0] ?? -1, found.at(-1) ?? -1];
			const isBeside = matches[start - 1] === low - 1 && matches[end] === high + 1;
			if (!isWhole || (isShort && !isBeside)) {
				const known = isWhole ? rangeAt(b, low, 1).map((range) => range.start) : [];
				const expected = known[0] ?? this.#gap(mark, b, matches, from).start;
				const at = this.#nearest(first.start, last.end, expected, known);
				if (at !== undefined) return [{ start: at, end: at + last.end - first.start }];
			}
			if (!isWhole) {
				for (const tokens of [() => b, () => (this.#tokens ??= tokensOf(this.#next))]) {
					const [at] = findTokens(tokens(), own);
					if (at !== undefined) return rangeAt(tokens(), at, own.length);
				}
			}
		}
		const runs: Array<[number, number]> = [];
		for (const at of found) {
			const last = runs.at(-1);
			if (last && last[0] + last[1] === at) last[1]++;
			else runs.push([at, 1]);
		}
		return runs.flatMap(([at, length]) => rangeAt(b, at, length));
	}

	/** Where a deletion is, next to the nearest text that is still there */
	#gap(mark: Mark, b: Token[], matches: number[], at: number): Range {
		let start = b[0]?.start ?? this.#next.length;
		for (let i = 0; i < matches.length; i++) {
			const left = b[matches[at - 1 - i] ?? -1];
			const right = b[matches[at + i] ?? -1];
			if (!left && !right) continue;
			// Keep a line break on the side of the deletion that it was on
			const isLineStart = mark.start === 0 || this.#current[mark.start - 1] === "\n";
			start = (isLineStart ? (right?.start ?? left?.end) : (left?.end ?? right?.start)) ?? start;
			break;
		}
		const isBeside = at > 0 && matches[at] !== -1 && matches[at] === (matches[at - 1] ?? -1) + 1;
		if (!isBeside && mark.start === mark.end)
			start = this.#nearest(mark.start, mark.end, start, [start]) ?? start;
		return { start, end: start };
	}
}

/** The tokens that overlap a range, or an empty range at the place where it would be */
function rangeOf(tokens: Token[], start: number, end: number): [number, number] {
	const first = tokens.findIndex((token) => token.end > start);
	if (first === -1) return [tokens.length, tokens.length];
	let last = first;
	while (last < tokens.length && (tokens[last]?.start ?? end) < end) last++;
	return [first, last];
}

function lineAt(lines: Line[], at: number): number {
	let [low, high] = [0, lines.length];
	while (low < high) {
		const middle = (low + high) >> 1;
		if ((lines[middle]?.end ?? 0) <= at) low = middle + 1;
		else high = middle;
	}
	return Math.min(low, Math.max(0, lines.length - 1));
}

/** Splits a range of tokens at the line breaks */
function linesIn(
	content: string,
	tokens: Token[],
	from: number,
	to: number,
): Array<[number, number]> {
	const lines: Array<[number, number]> = [];
	let start = from;
	for (let i = from + 1; i <= to; i++) {
		const gap = content.slice(tokens[i - 1]?.start, tokens[i]?.start);
		if (i < to && !gap.includes("\n")) continue;
		lines.push([start, i]);
		start = i;
	}
	return lines;
}

/** How many characters are the same up to the first difference. Those on other lines count less */
function sameLength(text: string[], charAt: (index: number) => string | undefined): number {
	let [length, weight] = [0, 1];
	for (let i = 0; i < text.length && charAt(i) === text[i]; i++) {
		length += weight;
		if (text[i] === "\n") weight = 0.1;
	}
	return length;
}

/** Leaves out a paragraph break at the end, which is not there if the next paragraph was removed */
function skipBreak(tokens: Token[], first: number, last: number): number {
	let end = last;
	while (end > first && tokens[end - 1]?.text === PARAGRAPH) end--;
	return end;
}

const LABEL = /^\s*(?:(?:>|#{1,6}|[-*+]|\d+(?:\.\d+)*[.)]?)\s+)+/;
/** Leaves out the mark of a list item and the number of a heading, which can change */
function skipLabel(content: string, tokens: Token[], first: number, last: number): number {
	const start = tokens[first]?.start ?? 0;
	if (start > 0 && content.slice(content.lastIndexOf("\n", start - 1) + 1, start).trim() !== "")
		return first;
	const label = LABEL.exec(content.slice(start, start + 100))?.[0].length ?? 0;
	let at = first;
	while (at < last && (tokens[at]?.start ?? 0) < start + label) at++;
	return at;
}

/**
 * Moves an edit to the start of a line if that describes the same change. A paragraph that was added
 * before another one can start after the first word if both paragraphs start with the same word
 */
function alignLines(mark: Mark, content: string, previous: number): Mark {
	const { before, after } = mark;
	const text = before + after;
	if (!text.includes("\n") || (before !== "" && after !== "")) return mark;
	let by = 0;
	while (by < mark.start && content[mark.start - by - 1] !== "\n") {
		if (content[mark.start - by - 1] !== text.at(-1 - (by % text.length))) return mark;
		by++;
	}
	if (by === 0 || by > text.length || mark.start - by < previous) return mark;
	const moved = text.slice(-by) + text.slice(0, -by);
	return {
		...mark,
		start: mark.start - by,
		end: mark.end - by,
		from: mark.from - by,
		before: before && moved,
		after: after && moved,
	};
}

/** Splits an edit into its lines, so that each one can be kept, moved, or lost separately */
function split(mark: Mark): Mark[] {
	const parts = [""];
	for (const line of mark.after.split(/(?<=\n)/)) {
		const last = parts.at(-1) ?? "";
		if (last.trim() !== "" && line.trim() !== "") parts.push(line);
		else parts[parts.length - 1] = last + line;
	}
	let { start, from, before } = mark;
	const marks = parts.map((after) => {
		const part = { ...mark, start, end: start + after.length, from, before, after };
		start = part.end;
		from += before.length;
		before = "";
		return part;
	});
	// The other lines matter only together with these, such as the second line of a table
	return marks.length === 1 ? marks : marks.filter((part) => hasWords(part.before + part.after));
}

const partsOf = (marks: Mark[], content: string): Mark[] =>
	marks.flatMap((mark, i) => split(alignLines(mark, content, marks[i - 1]?.end ?? 0)));

/** Follows the user's edits to the next version, which does not say what it changed */
function carry(marks: Mark[], comparison: Comparison, next: string): Mark[] {
	return marks.flatMap((mark) => {
		const isLost = comparison.isLost(mark);
		const places = comparison.placesOf(mark, isLost);
		if (!isLost)
			return places.map((place, i) => ({ ...mark, ...place, before: i === 0 ? mark.before : "" }));
		// The user can have asked for a change in only a part of it
		return places
			.filter(({ start, end }) => strip(next.slice(start, end)).length >= 2 * SHORT)
			.map((place) => ({ ...mark, ...place, before: "" }));
	});
}

/**
 * Returns the user's edits that are in the current content but not in the next one. steps are the
 * versions up to the current one, and content is the text before the first of them. users are the
 * versions that contain what the user wrote. next is called after the last step.
 */
export function lostEdits(
	content: string,
	steps: Iterable<Step>,
	users: ReadonlySet<number>,
	next: string | (() => string),
): LostEdit[] {
	let trace = new Trace(content);
	let current = content;
	const budget = { work: MAX_WORK };
	for (const step of steps) {
		const isFollowed = step.edits.length > 0 && trace.follow(step);
		if (!isFollowed && step.content !== current) {
			const comparison = new Comparison(current, step.content, budget);
			trace = Trace.of(step.content, carry(partsOf(trace.marks(users).marks, current), comparison, step.content));
		}
		current = step.content;
	}
	const { marks, original } = trace.marks(users);
	const target = typeof next === "string" ? next : next();
	if (marks.length === 0 || current === target) return [];
	const comparison = new Comparison(current, target);
	const lost = partsOf(marks, current).filter((mark) => comparison.isLost(mark));
	return describe(current, original, lost);
}

/** Joins the places on the same line, such as the two markers around a word in bold */
function describe(current: string, original: string, marks: Mark[]): LostEdit[] {
	const joined: Mark[] = [];
	for (const mark of marks) {
		const last = joined.at(-1);
		const between = last && current.slice(last.end, mark.start);
		if (!last || between === undefined || between.length > LONG || between.includes("\n")) {
			joined.push({ ...mark });
			continue;
		}
		// Other edits of the user can be between the two, so take both texts as a whole
		last.end = mark.end;
		last.after = current.slice(last.start, mark.end);
		last.before = original.slice(last.from, mark.from + mark.before.length);
		last.version = Math.max(last.version, mark.version);
	}
	const lineOf = lineCounter(current);
	return joined.map(({ version, start, end, before, after }) => ({
		version,
		line: lineOf(start),
		oldText: before,
		newText: after,
		...contextOf(current, start, end),
	}));
}

/** The text around a place. A reference to an embedded image means nothing if it is cut */
function contextOf(content: string, start: number, end: number): { before: string; after: string } {
	const clean = (text: string): string => text.replace(BLOB_REF, "embedded image");
	const before = clean(content.slice(Math.max(0, start - REACH), start));
	const after = clean(content.slice(end, end + REACH));
	return {
		before: textBefore(before, before.length, SHOWN_CONTEXT),
		after: textAfter(after, 0, SHOWN_CONTEXT),
	};
}
