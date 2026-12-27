import { narrowed } from "./diff.ts";
import { changedRegions, locateEdit, textAfter, textBefore } from "./locate.ts";
import type { Edit } from "./schema.ts";

/** What changed in one version. edits is empty for a pushed version */
export type Step = { version: number; content: string; edits: Edit[] };

/** A piece of text that was in the document at some point, even if it is not in the latest content */
type Piece = {
	text: string;
	/** The version that added it. 0 for the text the trace started with */
	by: number;
	/** The versions that deleted it */
	cuts: number[];
};
type Change = {
	start: number;
	end: number;
	text: string;
	/** For an insertion, the versions whose deleted text goes before it, or all of them */
	past: number[] | "all";
};

/** A place where some versions added or deleted text */
export type Mark = {
	/** The last of those versions */
	version: number;
	/** The range in the latest content. Empty if the text was only deleted */
	start: number;
	end: number;
	/** Where the place starts in the content without those versions */
	from: number;
	/** The text there without those versions, and with them */
	before: string;
	after: string;
};

/** How far a deletion can be moved to an equivalent position */
const MAX_SLIDE = 1000;

/**
 * Follows the text from version to version without discarding what was deleted, so that one version
 * can be taken back while the later ones are kept. Positions alone are not enough for this: two
 * neighboring deletions leave their marks at the same position, and only the deleted text shows
 * which one came first.
 */
export class Trace {
	#pieces: Piece[];
	/** Versions that were taken back */
	readonly #undone = new Set<number>();

	constructor(content: string) {
		this.#pieces = [{ text: content, by: 0, cuts: [] }];
	}

	/** Starts from a content in which the places of earlier versions are already known */
	static of(content: string, marks: Mark[]): Trace {
		const trace = new Trace("");
		trace.#pieces = [];
		let last = 0;
		for (const { version, start, end, before } of marks.toSorted((a, b) => a.start - b.start)) {
			// Two places can end up in the same text
			if (start < last) continue;
			trace.#pieces.push({ text: content.slice(last, start), by: 0, cuts: [] });
			if (before !== "") trace.#pieces.push({ text: before, by: 0, cuts: [version] });
			if (start < end)
				trace.#pieces.push({ text: content.slice(start, end), by: version, cuts: [] });
			last = end;
		}
		trace.#pieces.push({ text: content.slice(last), by: 0, cuts: [] });
		return trace;
	}

	/** Applies the next version. Returns false if its changes cannot be followed */
	follow({ version, content, edits }: Step): boolean {
		const undoes = edits[0]?.undoes?.version;
		if (undoes !== undefined && !this.#undone.has(undoes)) {
			this.#undone.add(undoes);
			if (this.#text() === content) return true;
			this.#undone.delete(undoes);
		}
		const before = this.#text();
		const changes = changesOf(before, content, edits);
		if (!changes) return false;
		if (edits.length === 0) this.#align(before, changes);
		// Going backward keeps the positions of the changes that are left valid
		for (const change of changes.toReversed()) this.#apply(change, version);
		return this.#text() === content;
	}

	/**
	 * Returns the edit to the latest content that takes a version back, or undefined if the text it
	 * added was changed later. past lists the versions that deleted text just before the edit
	 */
	undo(version: number): Edit | undefined {
		const pieces = this.#pieces;
		const own = pieces.flatMap((p, i) => (p.by === version || p.cuts.includes(version) ? [i] : []));
		const [first, last] = [own[0], own.at(-1)];
		if (first === undefined || last === undefined) return undefined;
		if (own.some((i) => pieces[i]?.by === version && !this.#isShown(pieces[i]))) return undefined;
		// Text that was added in the middle of the change would lose the text around it
		for (const [k, i] of own.entries()) {
			const between = pieces.slice(i + 1, own[k + 1] ?? i + 1).filter((p) => this.#isShown(p));
			if (between.length > 0 && between.every((p) => p.by !== 0)) return undefined;
		}
		const textOf = (from: number, to: number): string =>
			pieces
				.slice(from, to)
				.filter((p) => this.#isShown(p))
				.map((p) => p.text)
				.join("");
		const [head, before, tail] = [textOf(0, first), textOf(first, last + 1), textOf(last + 1, pieces.length)];
		const shown = pieces.slice(0, first).findLastIndex((p) => this.#isShown(p));
		const past = pieces.slice(shown + 1, first).flatMap((p) => p.cuts);
		this.#undone.add(version);
		const after = textOf(first, last + 1);
		this.#undone.delete(version);
		return {
			before,
			after,
			prefix: textBefore(head, head.length, 64),
			suffix: textAfter(tail, 0, 64),
			at: head.length,
			...(past.length > 0 ? { past: [...new Set(past)] } : {}),
		};
	}

	/**
	 * Returns the places where the given versions changed the text, as far as the latest content
	 * still shows it, and the content without those versions
	 */
	marks(versions: ReadonlySet<number>): { marks: Mark[]; original: string } {
		const marks: Mark[] = [];
		let mark: Mark | undefined;
		let original = "";
		let at = 0;
		for (const piece of this.#pieces) {
			const isShown = this.#isShown(piece);
			const cuts = piece.cuts.filter((version) => !this.#undone.has(version));
			const isOwn = versions.has(piece.by);
			const wasShown =
				!isOwn && !this.#undone.has(piece.by) && cuts.every((version) => versions.has(version));
			if (isShown && wasShown) mark = undefined;
			else if (isShown || wasShown) {
				if (!mark) {
					mark = { version: 0, start: at, end: at, from: original.length, before: "", after: "" };
					marks.push(mark);
				}
				mark.version = Math.max(mark.version, ...(isShown ? [piece.by] : cuts));
				if (isShown) mark.after += piece.text;
				else mark.before += piece.text;
			}
			if (wasShown) original += piece.text;
			if (isShown) at += piece.text.length;
			if (mark) mark.end = at;
		}
		return { marks, original };
	}

	#isShown(piece: Piece | undefined): boolean {
		if (!piece || this.#undone.has(piece.by)) return false;
		return piece.cuts.every((version) => this.#undone.has(version));
	}

	#text(): string {
		return this.#pieces
			.filter((p) => this.#isShown(p))
			.map((p) => p.text)
			.join("");
	}

	/**
	 * When the text next to a deletion repeats its start or end, as the period of the previous
	 * sentence does, comparing the contents cannot tell which of the two was deleted. Moves the
	 * deletion so that it does not go across a place where other text was deleted or added
	 */
	#align(before: string, changes: Change[]): void {
		const seams: number[] = [];
		let at = 0;
		let last: Piece | undefined;
		for (const piece of this.#pieces) {
			if (this.#isShown(piece)) {
				if (last && (last.by !== piece.by || !this.#isShown(last))) seams.push(at);
				at += piece.text.length;
			}
			last = piece;
		}
		for (const [i, change] of changes.entries()) {
			const { start, end, text } = change;
			if (text !== "" || start === end) continue;
			const crossed = (by: number): number =>
				seams.filter((seam) => start + by < seam && seam < end + by).length;
			const [low, high] = [changes[i - 1]?.end ?? 0, changes[i + 1]?.start ?? before.length];
			let best = 0;
			let least = crossed(0);
			for (const step of [-1, 1]) {
				for (let by = step; least > 0 && Math.abs(by) <= MAX_SLIDE; by += step) {
					const [from, to] = [start + by, end + by];
					if (from < low || to > high) break;
					const isSame = step < 0 ? before[from] === before[to] : before[from - 1] === before[to - 1];
					if (!isSame) break;
					const count = crossed(by);
					if (count < least) [best, least] = [by, count];
				}
			}
			changes[i] = { ...change, start: start + best, end: end + best };
		}
	}

	/** Splits a piece if needed so that one starts at a position. Returns the index after the text before it */
	#split(at: number): number {
		let left = at;
		for (const [i, piece] of this.#pieces.entries()) {
			if (left === 0) return i;
			if (!this.#isShown(piece)) continue;
			if (left < piece.text.length) {
				const [a, b] = [piece.text.slice(0, left), piece.text.slice(left)];
				this.#pieces.splice(
					i,
					1,
					{ ...piece, text: a },
					{ ...piece, text: b, cuts: [...piece.cuts] },
				);
				return i + 1;
			}
			left -= piece.text.length;
		}
		return this.#pieces.length;
	}

	#apply({ start, end, text, past }: Change, version: number): void {
		let at = this.#split(start);
		if (start < end) {
			this.#split(end);
			let left = end - start;
			for (; left > 0; at++) {
				const piece = this.#pieces[at];
				if (!piece) return;
				if (!this.#isShown(piece)) continue;
				left -= piece.text.length;
				piece.cuts.push(version);
			}
		} else if (past.length > 0) {
			for (let i = at; i < this.#pieces.length && !this.#isShown(this.#pieces[i]); i++) {
				if (past === "all" || this.#pieces[i]?.cuts.some((v) => past.includes(v))) at = i + 1;
			}
		}
		if (text !== "") this.#pieces.splice(at, 0, { text, by: version, cuts: [] });
	}
}

/** The parts that a version changed, in order. Narrowed down so that unchanged text is kept */
function changesOf(before: string, after: string, edits: Edit[]): Change[] | undefined {
	if (edits.length === 0) {
		return changedRegions(before, after)?.map(({ start, end, from, to }) => ({
			start,
			end,
			text: after.slice(from, to),
			past: [],
		}));
	}
	const changes: Change[] = [];
	for (const edit of edits) {
		const at = locateEdit(before, edit);
		if ("matches" in at) return undefined;
		for (const { start, end, from, to } of narrowed(edit)) {
			const text = edit.after.slice(from, to);
			changes.push({
				start: at.start + start,
				end: at.start + end,
				text,
				// An edit that keeps the text after its insertion belongs to that text
				past: start === 0 && edit.before !== "" ? "all" : (edit.past ?? []),
			});
		}
	}
	return changes.sort((a, b) => a.start - b.start || a.end - b.end);
}
