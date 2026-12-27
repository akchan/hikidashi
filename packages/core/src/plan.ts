// Turns a list of edits from an AI into proposals with a definite position in the content.
// Edits that cannot be located are not created, and are returned with a reason that explains how to
// fix them (modeled on planner.py in docx-redline-axi).
import { CONFLICTS, isConflicting } from "./conflict.ts";
import { diffRegions, resolveSplit, type SplitMode } from "./diff.ts";
import { locateEdit, makeEdit, occurrences, textAfter, textBefore, toLf } from "./locate.ts";
import type { Edit, Proposal } from "./schema.ts";

export type EditRequest = {
	old_text: string;
	new_text: string;
	reason?: string | undefined;
	replace_all?: boolean | undefined;
	/** Lines to search, such as 12, 12-20, 3,10-12, or 120- */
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
	/** The pending proposals that the edit conflicts with */
	proposals?: Array<{ id: string; author: string; old_text: string; new_text: string }>;
};
export type Planned = {
	index: number;
	line: number;
	edit: Edit;
	reason: string;
	changes: Array<{ old_text: string; new_text: string }>;
};

const CONTEXT = 20;
const MAX_QUOTED = 10;
export const MAX_PLACES = 200;

const times = (n: number): string => (n === 1 ? "once" : `${n} times`);

type Span = { start: number; end: number };
/**
 * An insertion (length 0) counts as overlapping even if it only touches the other range, because
 * their order would be ambiguous
 */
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

/**
 * Text without markup or whitespace. Used to recognize when an AI has copied the text as displayed
 * in the UI
 */
const plain = (text: string): string => text.replace(/<[^>]*>|[*_`~\s]/g, "");

/**
 * Text copied from a local file can contain CRLF even when the stored content uses LF
 */
const textsOf = (content: string, { old_text: before, new_text: after }: EditRequest) =>
	content.includes("\r") ? ([before, after] as const) : ([toLf(before), toLf(after)] as const);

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
		const { lines } = request;
		const [before, after] = textsOf(content, request);
		const skip = (code: SkipCode, detail: string, places?: number[]): void => {
			const quoted = places?.slice(0, MAX_QUOTED).map((at) => ({
				line: lineOf(at),
				before: textBefore(content, at, CONTEXT),
				after: textAfter(content, at + before.length, CONTEXT),
			}));
			skipped.push({ index, code, detail, ...(quoted ? { occurrences: quoted } : {}) });
		};
		if (before === after) {
			skip("no_change", "old_text and new_text are the same");
			continue;
		}
		const all = occurrences(content, before);
		const places = lines ? all.filter((at) => isInLines(lines, lineOf(at))) : all;
		if (places.length === 0) {
			if (all.length > 0) {
				skip("not_found", `Not found in lines ${lines}, but it appears ${times(all.length)} in other lines`, all);
			} else if (plain(before) !== "" && plain(content).includes(plain(before))) {
				skip(
					"not_found",
					"The words are in the document, but the tags, markup, spaces, or line breaks between them differ. Copy the text exactly from the content that read_document returns",
				);
			} else skip("not_found", "Not found in the document. Read the current content again with read_document");
			continue;
		}
		if (places.length > 1 && !request.replace_all) {
			skip(
				"ambiguous",
				`Found ${places.length} matches. Add surrounding text to old_text, limit the search with lines, or set replace_all to true to change them all`,
				places,
			);
			continue;
		}
		if (places.length > MAX_PLACES) {
			skip("ambiguous", `Found ${places.length} matches. At most ${MAX_PLACES} can be proposed at once`);
			continue;
		}
		if (places.some((at, i) => i > 0 && at - (places[i - 1] ?? 0) < before.length)) {
			skip("conflict", "The matches of old_text overlap each other. Use a longer old_text", places);
			continue;
		}
		for (const start of places) found.push({ index, request, start, end: start + before.length });
	}

	// Return every conflicting edit instead of deciding which one takes priority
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
		const list = [...others].sort((a, b) => a - b).join(", ");
		skipped.push({
			index,
			code: "conflict",
			detail: `The range overlaps with the edit at index ${list}. Combine them into one edit`,
		});
	}

	const existing = pending.flatMap((p) => {
		const at = p.edit && locateEdit(content, p.edit);
		return p.edit && at && "start" in at ? [{ ...at, proposal: p, edit: p.edit }] : [];
	});
	const taken = new Map<number, Map<string, Proposal & { edit: Edit }>>();
	const planned: Planned[] = [];
	const repeated = new Map<number, string>();
	for (const { index, request, start, end } of found) {
		if (conflicts.has(index)) continue;
		const [before, after] = textsOf(content, request);
		const same = existing.find(
			(p) => p.start === start && p.end === end && p.edit.after === after,
		);
		if (same) {
			repeated.set(index, same.proposal.id);
			continue;
		}
		const change = { edit: makeEdit(content, start, end, after), assets: [] };
		const rivals = existing.filter((p) => isConflicting(content, change, p.proposal));
		if (rivals.length > 0) {
			const known = taken.get(index) ?? new Map<string, Proposal & { edit: Edit }>();
			for (const { proposal, edit } of rivals) known.set(proposal.id, { ...proposal, edit });
			taken.set(index, known);
			continue;
		}
		const resolved = resolveSplit(split, before, after);
		planned.push({
			index,
			line: lineOf(start),
			edit: { ...change.edit, split: resolved },
			reason: request.reason ?? "",
			changes: diffRegions(before, after, resolved).map((r) => ({
				old_text: before.slice(r.start, r.end),
				new_text: after.slice(r.from, r.to),
			})),
		});
	}
	for (const [index, proposals] of taken) {
		skipped.push({
			index,
			code: "conflict",
			detail: CONFLICTS,
			proposals: [...proposals.values()].map(({ id, author, edit }) => ({
				id,
				author,
				old_text: edit.before,
				new_text: edit.after,
			})),
		});
	}
	for (const [index, id] of repeated) {
		skipped.push({ index, code: "already_proposed", detail: `The same change is already pending as proposal ${id}` });
	}
	return { planned, skipped: skipped.sort((a, b) => a.index - b.index) };
}
