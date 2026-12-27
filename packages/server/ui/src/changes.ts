import {
	commonEnds,
	type Anchor,
	type DocumentDetail,
	type DocumentFormat,
	type Edit,
} from "@hikidashi/core";
import { visibleLines } from "@hikidashi/core/html";
import { diffArrays } from "diff";

/** What the last push and the operations after it changed from the previous version */
export type Change = {
	id: string;
	author: string;
	mine: boolean;
	before: string;
	after: string;
	anchor: Anchor;
};
type Pair = { before: string; after: string; previous: string; next: string };

async function linesOf(content: string, format: DocumentFormat): Promise<string[]> {
	if (format === "html") return visibleLines(content);
	const { markdownToHtml } = await import("@hikidashi/core/markdown");
	return visibleLines(markdownToHtml(content));
}

/** Compares the visible text line by line and returns the changed parts in pairs */
async function compare(before: string, after: string, format: DocumentFormat): Promise<Pair[]> {
	const pairs: Pair[] = [];
	let current: Pair | undefined;
	let previous = "";
	for (const part of diffArrays(await linesOf(before, format), await linesOf(after, format))) {
		if (!part.added && !part.removed) {
			if (current) current.next = part.value[0] ?? "";
			current = undefined;
			previous = part.value.at(-1) ?? "";
			continue;
		}
		if (!current) pairs.push((current = { before: "", after: "", previous, next: "" }));
		const side = part.added ? "after" : "before";
		current[side] = [current[side], ...part.value].filter((l) => l !== "").join("\n");
	}
	return pairs;
}

/**
 * Quotes only the part that changed. If text was only deleted, uses the remaining text around it
 */
function anchorOf({ before, after, previous, next }: Pair): Anchor {
	const { head, tail } = commonEnds(before, after);
	const end = after.length - tail;
	const context = (start: number, stop: number): Anchor => ({
		quote: after.slice(start, stop).slice(0, 4000),
		prefix: `${previous}${after.slice(0, start)}`.slice(-32),
		suffix: `${after.slice(stop)}${next}`.slice(0, 32),
	});
	if (after.slice(head, end).trim() !== "") return context(head, end);
	if (after !== "") return context(Math.max(0, head - 8), Math.min(after.length, end + 8));
	return previous !== ""
		? {
				quote: previous.slice(-16),
				prefix: previous.slice(0, -16).slice(-32),
				suffix: next.slice(0, 32),
			}
		: { quote: next.slice(0, 16), prefix: "", suffix: next.slice(16, 48) };
}

export async function changesOf(
	detail: DocumentDetail,
	shown: number,
	load: (version: number) => Promise<string>,
): Promise<Change[]> {
	const { format } = detail.document;
	const upTo = detail.versions.filter((v) => v.version <= shown);
	const push = upTo.find((v) => v.kind === "push");
	const changes: Change[] = [];
	if (push && push.version > 1) {
		const pairs = await compare(await load(push.version - 1), await load(push.version), format);
		for (const [i, pair] of pairs.entries()) {
			const { before, after } = pair;
			changes.push({
				id: `change-${push.version}-${i}`,
				author: push.actor,
				mine: false,
				before,
				after,
				anchor: anchorOf(pair),
			});
		}
	}
	for (const version of upTo.filter((v) => v.version > (push?.version ?? 0))) {
		const proposal = detail.proposals.find((p) => p.resultVersion === version.version);
		// An approval that was undone, and the version that undid it, cancel each other out
		if (version.kind === "undo" || (version.kind === "proposal" && !proposal)) continue;
		// In a document the user started, all of the user's own text would be colored, so show only the
		// changes made by an AI
		if (!push && !proposal) continue;
		for (const [i, edit] of version.edits.entries()) {
			changes.push({
				id: `change-${version.version}-${i}`,
				// Show an approved proposal as a change by the AI that proposed it
				author: proposal?.author ?? version.actor,
				mine: proposal?.mine ?? true,
				before: edit.before,
				after: edit.after,
				anchor: anchorOf(await pairOf(edit, format)),
			});
		}
	}
	return changes;
}

async function pairOf(edit: Edit, format: DocumentFormat): Promise<Pair> {
	const text = async (source: string) => (await linesOf(source, format)).join("");
	// The surrounding text may be cut off in the middle of a tag, so drop the fragments before
	// converting it to text
	const [before, after, previous, next] = await Promise.all([
		text(edit.before),
		text(edit.after),
		text(edit.prefix.replace(/^[^<]*>/, "")),
		text(edit.suffix.replace(/<[^>]*$/, "")),
	]);
	return { before, after, previous, next };
}
