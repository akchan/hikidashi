import { commonEnds, narrowed } from "@hikidashi/core";
import { ChangeSet } from "@codemirror/state";
import { diffArrays } from "diff";
import type { Range } from "./syntax.ts";

/** base is the saved content, and changes holds the edits made to it */
export type Local = { base: string; changes: ChangeSet };

/** Limits on the work for one comparison, so that typing does not stop while a version is merged */
const MAX_CELLS = 1_000_000;
const MAX_CHARS = 2_000_000;
/** Lines have to be at least this similar to count as the same line */
const SIMILAR = 0.4;
const isBlank = (line: string): boolean => line.trim() === "";

/** The pairs of neighboring characters in a line, sorted */
function pairsOf(line: string): string[] {
	const chars = Array.from(line.trim());
	return chars.map((char, i) => char + (chars[i + 1] ?? "")).sort();
}
/** How much of their text two lines have in common, from 0 to 1 */
function likeness(a: string[], b: string[]): number {
	let same = 0;
	for (let [i, j] = [0, 0]; i < a.length && j < b.length;) {
		const [x, y] = [a[i] ?? "", b[j] ?? ""];
		if (x === y) same++;
		if (x <= y) i++;
		if (y <= x) j++;
	}
	return (2 * same) / Math.max(1, a.length + b.length);
}

/**
 * Finds the lines that are still the same line after a change, as pairs of indexes in order.
 * Returns undefined if there are too many lines to compare
 */
function pairLines(old: string[], now: string[]): Array<[number, number]> | undefined {
	const [n, m] = [old.length, now.length];
	const [a, b] = [old.map(pairsOf), now.map(pairsOf)];
	const score = (i: number, j: number): number => {
		const [x, y] = [old[i] ?? "", now[j] ?? ""];
		if (isBlank(x) || isBlank(y)) return x === y ? 0.01 : 0;
		const found = likeness(a[i] ?? [], b[j] ?? []);
		return found < SIMILAR ? 0 : found;
	};
	// Usually the lines were only changed
	if (n === m && old.every((_, i) => score(i, i) > 0)) return old.map((_, i) => [i, i]);
	if (n * m > MAX_CELLS) return undefined;
	// Compare each line only with those around the same place if there are many
	const size = (list: string[][]): number => list.reduce((sum, line) => sum + line.length, 0);
	const reach = Math.floor(MAX_CHARS / Math.max(1, size(a) + size(b)));
	if (reach < Math.min(n, m, 8)) return undefined;
	const [low, high] = [Math.min(0, m - n) - reach / 2, Math.max(0, m - n) + reach / 2];
	const width = m + 1;
	const scores = new Float64Array((n + 1) * width);
	// The highest total for the lines from old[i] and now[j] on
	const best = new Float64Array((n + 1) * width);
	const at = (list: Float64Array, i: number, j: number): number => list[i * width + j] ?? 0;
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--) {
			const own = j - i < low || j - i > high ? 0 : score(i, j);
			scores[i * width + j] = own;
			best[i * width + j] = Math.max(
				at(best, i + 1, j),
				at(best, i, j + 1),
				own > 0 ? own + at(best, i + 1, j + 1) : 0,
			);
		}
	const found: Array<[number, number]> = [];
	for (let [i, j] = [0, 0]; i < n && j < m;) {
		const own = at(scores, i, j);
		if (own > 0 && at(best, i, j) === own + at(best, i + 1, j + 1)) found.push([i++, j++]);
		else if (at(best, i, j) === at(best, i + 1, j)) i++;
		else j++;
	}
	return found;
}

/** Finds the difference between two texts by comparing them line by line */
export function difference(before: string, after: string): ChangeSet {
	const lines = (text: string): string[] => (text === "" ? [] : text.split(/(?<=\n)/));
	const changes: Array<{ from: number; to: number; insert: string }> = [];
	let at = 0;
	/** How much text may still be compared in detail */
	let rest = MAX_CHARS;
	const replace = (old: string, next: string, isSameLine = false): void => {
		const { head, tail } = commonEnds(old, next);
		const [from, before, after] = [
			at + head,
			old.slice(head, old.length - tail),
			next.slice(head, next.length - tail),
		];
		at += old.length;
		if (before === "" && after === "") return;
		const work = before.length * after.length;
		if (!isSameLine || work === 0 || work > rest) {
			changes.push({ from, to: from + before.length, insert: after });
			return;
		}
		rest -= work;
		for (const r of narrowed({ before, after }))
			changes.push({ from: from + r.start, to: from + r.end, insert: after.slice(r.from, r.to) });
	};
	/** Lines that were replaced, and unchanged blank lines, which do not tell what belongs together */
	type Part = { removed: string[]; added: string[]; isKept?: boolean };
	let parts: Part[] = [];
	const compare = ({ removed, added }: Part, pairs: Array<[number, number]>): void => {
		let [i, j] = [0, 0];
		for (const [a, b] of [...pairs, [removed.length, added.length] as const]) {
			// Compare line by line if possible, so that a change to every row of a table, such as an added
			// column, does not count as a change to all of its text
			const [old, now] = [removed.slice(i, a), added.slice(j, b)];
			if (old.length === now.length)
				for (const [k, line] of old.entries()) replace(line, now[k] ?? "");
			else replace(old.join(""), now.join(""));
			if (a < removed.length) replace(removed[a] ?? "", added[b] ?? "", true);
			[i, j] = [a + 1, b + 1];
		}
	};
	const flush = (): void => {
		const whole = {
			removed: parts.flatMap((p) => p.removed),
			added: parts.flatMap((p) => p.added),
		};
		const pairs = pairLines(whole.removed, whole.added);
		if (pairs) compare(whole, pairs);
		else for (const part of parts) compare(part, pairLines(part.removed, part.added) ?? []);
		parts = [];
	};
	for (const { value, added, removed } of diffArrays(lines(before), lines(after))) {
		const last = parts.at(-1);
		if (added || removed) {
			const part = !last || last.isKept ? { removed: [], added: [] } : last;
			if (part !== last) parts.push(part);
			part[added ? "added" : "removed"].push(...value);
		} else if (last && value.every(isBlank))
			parts.push({ removed: value, added: value, isKept: true });
		else {
			flush();
			at += value.join("").length;
		}
	}
	flush();
	return ChangeSet.of(changes, before.length, "\n");
}

export type Hunk = Range & { before: string; after: string };
const DELIMITER = /^[\s>]*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/m;
/**
 * Groups the edits by line, so that an AI receiving them can tell what changed. If joinTables is
 * set, adding or removing a column is one edit, because approving only a part would break the table
 */
export function hunks({ base, changes }: Local, current: string, joinTables = false): Hunk[] {
	const found: Array<{ from: number; to: number; fromB: number; toB: number }> = [];
	changes.iterChanges((fromA, toA, fromB, toB) => {
		const from = base.lastIndexOf("\n", fromA - 1) + 1;
		const end = base.indexOf("\n", toA);
		const to = end === -1 ? base.length : end;
		const last = found.at(-1);
		if (last && from <= last.to) {
			last.toB = toB + (to - toA);
			last.to = to;
		} else found.push({ from, to, fromB: fromB - (fromA - from), toB: toB + (to - toA) });
	});
	const isDelimiter = ({ from, to }: Range): boolean => {
		const text = base.slice(from, to);
		return text.includes("|") && DELIMITER.test(text);
	};
	const joined: typeof found = [];
	let isTable = false;
	for (const next of found) {
		const last = joined.at(-1);
		const isAdjacent = last !== undefined && next.from === last.to + 1;
		if (!isAdjacent) isTable = false;
		if (joinTables && isAdjacent && (isTable || isDelimiter(next))) {
			isTable = true;
			last.to = next.to;
			last.toB = next.toB;
		} else joined.push({ ...next });
	}
	return joined
		.map(({ from, to, fromB, toB }) => ({
			from,
			to,
			before: base.slice(from, to),
			after: current.slice(fromB, toB),
		}))
		.filter((h) => h.before !== h.after);
}
