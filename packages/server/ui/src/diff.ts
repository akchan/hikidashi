import { diffRegions, type Edit } from "@hikidashi/core";
import { structuredPatch, type StructuredPatchHunk } from "diff";

/** Part of a line. isMarked shows the words that changed inside the line */
type Part = { text: string; isMarked: boolean };
export type Row = {
	/** "note" is a remark about the line above it, which is not part of the text */
	kind: "same" | "removed" | "added" | "note";
	parts: Part[];
	/** Line numbers. A removed line has none in the new text, and an added line none in the old text */
	before?: number;
	after?: number;
};
/** A group of nearby changes, with the unchanged lines around them */
export type Hunk = { header: string; rows: Row[] };

/** Lines longer than this in total are not compared word by word */
const MAX_LENGTH = 20_000;
/** Limits the comparison of words in one diff, as the sum of the products of the two lengths */
const MAX_WORK = 100_000_000;
/** With more changed lines than this, comparing them takes too long while the user waits */
const MAX_CHANGED_LINES = 2000;

/** Splits the lines at the changed ranges, which are positions in the lines joined by \n */
function split(lines: string[], ranges: Array<[number, number]>): Part[][] {
	let offset = 0;
	return lines.map((line) => {
		const parts: Part[] = [];
		const push = (from: number, to: number, isMarked: boolean): void => {
			if (from < to) parts.push({ text: line.slice(from, to), isMarked });
		};
		let last = 0;
		for (const [start, end] of ranges) {
			const from = Math.max(last, Math.min(start - offset, line.length));
			const to = Math.max(from, Math.min(end - offset, line.length));
			push(last, from, false);
			push(from, to, true);
			last = to;
		}
		push(last, line.length, false);
		offset += line.length + 1;
		// The color of the line is enough if all of its words changed. Always mark changes of spaces and
		// symbols alone, because the two lines can look the same
		const hasWord = (isMarked: boolean): boolean =>
			parts.some((part) => part.isMarked === isMarked && /[\p{L}\p{N}]/u.test(part.text));
		return hasWord(true) && !hasWord(false) ? [{ text: line, isMarked: false }] : parts;
	});
}

/**
 * Marks the words that differ between the removed lines and the added lines that replace them.
 * Returns how much of the limit it used
 */
function markWords(removed: Row[], added: Row[], mode: Edit["split"], limit: number): number {
	const [a, b] = [removed, added].map((rows) =>
		rows.map((row) => row.parts.map((part) => part.text).join("")),
	);
	if (!a?.length || !b?.length) return 0;
	const [before, after] = [a.join("\n"), b.join("\n")];
	const work = before.length * after.length;
	if (before.length + after.length > MAX_LENGTH || work > limit) return 0;
	const regions = diffRegions(before, after, mode);
	for (const [rows, parts] of [
		[
			removed,
			split(
				a,
				regions.map((r) => [r.start, r.end]),
			),
		],
		[
			added,
			split(
				b,
				regions.map((r) => [r.from, r.to]),
			),
		],
	] as const) {
		for (const [i, row] of rows.entries()) row.parts = parts[i] ?? row.parts;
	}
	return work;
}

/** Shows everything between the first and the last changed line as changed */
function roughPatch(before: string, after: string, context: number): StructuredPatchHunk[] {
	const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	const [a, b] = [linesOf(before), linesOf(after)];
	const room = Math.min(a.length, b.length);
	let head = 0;
	while (head < room && a[head] === b[head]) head++;
	let tail = 0;
	while (tail < room - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++;
	const start = Math.max(0, head - context);
	const end = Math.min(tail, context);
	const signed = (sign: string, lines: string[]): string[] =>
		lines.flatMap((line) =>
			line.endsWith("\n")
				? [sign + line.slice(0, -1)]
				: [sign + line, "\\ No newline at end of file"],
		);
	return [
		{
			oldStart: start + 1,
			oldLines: a.length - tail + end - start,
			newStart: start + 1,
			newLines: b.length - tail + end - start,
			lines: [
				...signed(" ", a.slice(start, head)),
				...signed("-", a.slice(head, a.length - tail)),
				...signed("+", b.slice(head, b.length - tail)),
				...signed(" ", a.slice(a.length - tail, a.length - tail + end)),
			],
		},
	];
}

/**
 * Compares two texts line by line, in the same way as diff -u and GitHub. context is the number of
 * unchanged lines to keep around each change
 */
export function hunksOf(
	before: string,
	after: string,
	{ context = 3, mode }: { context?: number; mode?: Edit["split"] } = {},
): Hunk[] {
	const patch = structuredPatch("", "", before, after, "", "", {
		context,
		maxEditLength: MAX_CHANGED_LINES,
	});
	let limit = MAX_WORK;
	return (patch?.hunks ?? roughPatch(before, after, context)).map(
		({ oldStart, oldLines, newStart, newLines, lines }) => {
			const rows: Row[] = [];
			let [oldLine, newLine] = [oldStart, newStart];
			let removed: Row[] = [];
			let added: Row[] = [];
			const flush = (): void => {
				limit -= markWords(removed, added, mode, limit);
				[removed, added] = [[], []];
			};
			for (const line of lines) {
				const parts = [{ text: line.slice(1), isMarked: false }];
				if (line.startsWith("-")) {
					removed.push({ kind: "removed", parts, before: oldLine++ });
					rows.push(...removed.slice(-1));
				} else if (line.startsWith("+")) {
					added.push({ kind: "added", parts, after: newLine++ });
					rows.push(...added.slice(-1));
				} else if (line.startsWith("\\")) {
					rows.push({ kind: "note", parts: [{ text: line, isMarked: false }] });
				} else {
					flush();
					rows.push({ kind: "same", parts, before: oldLine++, after: newLine++ });
				}
			}
			flush();
			// As in diff -u, a side without lines points to the line above, and the count is left out if it is 1
			const range = (start: number, count: number): string =>
				count === 1 ? `${start}` : `${count === 0 ? start - 1 : start},${count}`;
			return {
				header: `@@ -${range(oldStart, oldLines)} +${range(newStart, newLines)} @@`,
				rows,
			};
		},
	);
}

/** Compares two pieces of text that are not whole files, and keeps every line */
export function rowsOf(before: string, after: string, mode?: Edit["split"]): Row[] {
	// End both with a newline. Otherwise, the last lines would differ only because one of them is last
	const [a, b] = [before, after].map((text) => (text === "" ? "" : `${text}\n`));
	return hunksOf(a ?? "", b ?? "", {
		context: Number.MAX_SAFE_INTEGER,
		...(mode && { mode }),
	}).flatMap((hunk) => hunk.rows);
}
