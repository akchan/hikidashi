import { diffArrays } from "diff";
import { narrowed, type Region } from "./diff.ts";
import type { Edit } from "./schema.ts";

const CONTEXT = 64;

/** Whether a position falls between the two halves of a character such as an emoji */
export const isSplit = (text: string, at: number): boolean =>
	/^[\ud800-\udbff][\udc00-\udfff]$/.test(text.slice(Math.max(0, at - 1), at + 1));
/** Text just before a position, without half a character at the start */
export const textBefore = (text: string, at: number, size: number): string => {
	const from = Math.max(0, at - size);
	return text.slice(isSplit(text, from) ? from + 1 : from, at);
};
/** Text just after a position, without half a character at the end */
export const textAfter = (text: string, at: number, size: number): string =>
	text.slice(at, isSplit(text, at + size) ? at + size - 1 : at + size);

/** Converts all line breaks to LF */
export const toLf = (text: string): string => text.replace(/\r\n?/g, "\n");

export type Splice = { start: number; end: number; text: string };

export function applySplices(source: string, splices: Splice[]): string {
	let out = "";
	let last = 0;
	// At the same position, insertions (length 0) come first
	for (const s of [...splices].sort((a, b) => a.start - b.start || a.end - b.end)) {
		if (s.start < last) continue; // Inside a range that has already been replaced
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

/**
 * Returns the position of the edit's target if it can be narrowed down to one place in the content.
 * Otherwise returns the number of matches.
 */
export function locateEdit(
	content: string,
	edit: Pick<Edit, "before" | "prefix" | "suffix" | "at" | "lost">,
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
	if (edit.lost) return { matches: 0 };
	// Even if the surrounding text has changed, a target that appears only once is unambiguous
	const plain = occurrences(content, edit.before);
	const [single] = plain;
	if (plain.length === 1 && single !== undefined) {
		return { start: single, end: single + edit.before.length };
	}
	return { matches: plain.length };
}

/** Creates an edit, with its surrounding text, from a range in the content */
export function makeEdit(content: string, start: number, end: number, after: string): Edit {
	return {
		before: content.slice(start, end),
		after,
		prefix: textBefore(content, start, CONTEXT),
		suffix: textAfter(content, end, CONTEXT),
		at: start,
	};
}

export class EditError extends Error {
	readonly index: number;
	readonly matches: number;
	constructor(index: number, matches: number) {
		super(
			matches === 0
				? "The text to change was not found in the document"
				: `The text to change appears ${matches} times in the document. Include more of the surrounding text`,
		);
		this.index = index;
		this.matches = matches;
	}
}

/** Locates every edit in the original content first, then replaces them all at once */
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

/**
 * Combines edits with the ones made right after them, as if they had been made at once. next is the
 * content that the first edits create. Leaves out what the later edits changed back
 */
export function mergeEdits(content: string, first: Edit[], next: string, second: Edit[]): Edit[] {
	const splicesOf = (source: string, edits: Edit[]): Splice[] =>
		edits
			.map((edit, index) => {
				const at = locateEdit(source, edit);
				if ("matches" in at) throw new EditError(index, at.matches);
				return { ...at, text: edit.after };
			})
			.sort((a, b) => a.start - b.start || a.end - b.end);
	/** Ranges in next. gap is the difference from the same position in content, before and after it */
	let gap = 0;
	const old = splicesOf(content, first).map(({ start, end, text }) => {
		const from = start + gap;
		gap += text.length - (end - start);
		return { start: from, end: from + text.length, gap };
	});
	const later = splicesOf(next, second);
	const groups: Array<{ start: number; end: number; splices: Splice[] }> = [];
	for (const part of [...old, ...later].sort((a, b) => a.start - b.start || a.end - b.end)) {
		const splices = "text" in part ? [part] : [];
		const last = groups.at(-1);
		if (last && part.start <= last.end) {
			last.end = Math.max(last.end, part.end);
			last.splices.push(...splices);
		} else groups.push({ start: part.start, end: part.end, splices });
	}
	return groups.flatMap(({ start, end, splices }) => {
		// Every range that ends at the start of the group or later is in the group
		const before = old.findLast((o) => o.end < start)?.gap ?? 0;
		const after = old.findLast((o) => o.end <= end)?.gap ?? 0;
		const text = applySplices(
			next.slice(start, end),
			splices.map((s) => ({ ...s, start: s.start - start, end: s.end - start })),
		);
		const edit = makeEdit(content, start - before, end - after, text);
		return edit.before === edit.after ? [] : [edit];
	});
}

/**
 * Updates the position and surrounding text of another edit to match the content after edits are
 * applied. Returns undefined if the ranges overlap. When both only insert at the same position,
 * comesFirst decides whether this edit goes before the ones already applied. version is the number
 * of the version that the edits create
 */
export function rebaseEdit(
	content: string,
	edits: Edit[],
	next: string,
	edit: Edit,
	comesFirst = false,
	version?: number,
): Edit | undefined {
	const at = locateEdit(content, edit);
	if ("matches" in at) return undefined;
	let shift = 0;
	let past = edit.past ?? [];
	for (const done of edits) {
		const span = locateEdit(content, done);
		if ("matches" in span) return undefined;
		const isSamePlace = span.start === at.end && span.end === at.start;
		const undone = done.undoes?.version;
		if (undone !== undefined) {
			const wasBefore = past.includes(undone);
			past = past.filter((v) => v !== undone);
			// Deleted text returns to the side of the insertion that it was on
			if (isSamePlace && !wasBefore) continue;
		} else if (isSamePlace) {
			// Text that was deleted between two insertions decides their order
			const [mine, theirs] = [past, done.past ?? []];
			const isAfter = mine.some((v) => !theirs.includes(v));
			const isBefore = theirs.some((v) => !mine.includes(v));
			if (isAfter === isBefore ? comesFirst : isBefore) continue;
		}
		if (version !== undefined && span.start < span.end && span.end === at.start)
			past = [...new Set([...past, ...(done.past ?? []), version])];
		if (span.end <= at.start) shift += done.after.length - (span.end - span.start);
		else if (span.start < at.end) return undefined;
	}
	const moved = makeEdit(next, at.start + shift, at.end + shift, edit.after);
	if (moved.before !== edit.before) return undefined;
	const { lost: _, past: __, ...rest } = edit;
	return { ...rest, ...moved, ...(past.length > 0 ? { past } : {}) };
}

/** Give up on tracking positions when more lines than this have changed */
const MAX_CHANGED_LINES = 1000;

/** Changed parts, and a function that narrows them down to the characters that changed */
type Changes = { changed: Region[]; detail: (region: Region) => Region[] };

function changedLines(before: string, after: string): Changes | undefined {
	const lines = (text: string): string[] => text.split(/(?<=\n)/);
	const parts = diffArrays(lines(before), lines(after), { maxEditLength: MAX_CHANGED_LINES });
	if (!parts) return undefined;
	const changed: Region[] = [];
	let [start, from] = [0, 0];
	let current: Region | undefined;
	for (const part of parts) {
		const size = part.value.reduce((sum, line) => sum + line.length, 0);
		if (!part.added && !part.removed) current = undefined;
		else if (!current) changed.push((current = { start, end: start, from, to: from }));
		if (!part.added) start += size;
		if (!part.removed) from += size;
		if (current) [current.end, current.to] = [start, from];
	}
	const details = new Map<Region, Region[]>();
	const detail = (r: Region): Region[] => {
		const known = details.get(r);
		if (known) return known;
		const inner = narrowed({
			before: before.slice(r.start, r.end),
			after: after.slice(r.from, r.to),
		});
		const found = inner.map((x) => ({
			start: r.start + x.start,
			end: r.start + x.end,
			from: r.from + x.from,
			to: r.from + x.to,
		}));
		details.set(r, found);
		return found;
	};
	return { changed, detail };
}

/** The parts that differ between two versions. Returns undefined if too much has changed */
export function changedRegions(before: string, after: string): Region[] | undefined {
	const found = changedLines(before, after);
	return found?.changed.flatMap(found.detail);
}

type Follow = (edit: Edit) => Edit | undefined;

/**
 * Compares two versions of the content and returns a function that updates an edit's position and
 * surrounding text to match the new version. The function returns undefined if the target itself
 * was changed.
 */
export function followChanges(before: string, after: string): Follow {
	const found = changedLines(before, after);
	return found ? follow(before, after, found) : () => undefined;
}

/**
 * Same as followChanges for a version that edits create. Uses the places of the edits, because a
 * comparison cannot tell which of several identical lines was changed
 */
export function followEdits(before: string, edits: Edit[], after: string): Follow {
	const changed: Region[] = [];
	for (const edit of edits) {
		const at = locateEdit(before, edit);
		if ("matches" in at) return () => undefined;
		for (const r of narrowed(edit))
			changed.push({ ...r, start: at.start + r.start, end: at.start + r.end });
	}
	changed.sort((a, b) => a.start - b.start || a.end - b.end);
	// The positions in the new version depend on the changes before each one
	let shift = 0;
	for (const r of changed) {
		const size = r.to - r.from;
		r.from = r.start + shift;
		r.to = r.from + size;
		shift = r.to - r.end;
	}
	return follow(before, after, { changed, detail: (region) => [region] });
}

function follow(before: string, after: string, found: Changes): Follow {
	return (edit) => {
		const at = locateEdit(before, edit);
		if ("matches" in at) return undefined;
		// Text added to the end of a line belongs to that line, so if the new version also adds text
		// there, stay in front of it
		const isAppended = at.start === at.end && at.start > 0 && before[at.start - 1] !== "\n";
		let shift = 0;
		for (const region of found.changed) {
			if (region.start > at.end) break;
			const isBefore = region.end < at.start;
			for (const r of isBefore ? [region] : found.detail(region)) {
				if (isAppended && r.start === r.end && r.end === at.start) continue;
				if (r.end <= at.start) shift = r.to - r.end;
				else if (r.start < at.end) return undefined;
			}
		}
		const moved = makeEdit(after, at.start + shift, at.end + shift, edit.after);
		const { lost: _, ...rest } = edit;
		return moved.before === edit.before ? { ...rest, ...moved } : undefined;
	};
}

export type QuoteAnchor = { quote: string; prefix: string; suffix: string };

/**
 * Finds a quote in the displayed text. text must have all whitespace removed. Even if the quoted
 * text itself was rewritten, the position can be found as long as the surrounding text, or the
 * start and end of the quote, remain. This function is passed into the sandboxed frame as a string,
 * so it must not reference anything outside itself.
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
	// If a short quote's surrounding text does not match either, treat it as a different place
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
	// Find the longest remaining part at the start and at the end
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
