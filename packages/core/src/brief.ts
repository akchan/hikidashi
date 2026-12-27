// Reduces the get_status result to the fields an AI needs for its next step. The UI and the CLI use
// the original form
import { locateEdit, occurrences, type Located } from "./locate.ts";
import { lineCounter } from "./plan.ts";
import {
	UNTITLED,
	type Anchor,
	type Comment,
	type DocumentStatus,
	type Edit,
	type Proposal,
} from "./schema.ts";

/** Text right before and after the target */
type Context = { before?: string; after?: string };
type Place = { line?: number } & Context;
export type BriefProposal = Place & {
	id: string;
	status?: "approved" | "rejected";
	/** The target is no longer in the content, so the proposal cannot be approved */
	stale?: true;
	old_text?: string;
	new_text?: string;
	images?: string[];
	reason?: string;
	author: string;
};
export type BriefComment = Context & {
	id: string;
	quote?: string;
	/** Name of the target when the comment is on a figure or table instead of a quote */
	target?: string;
	body: string;
	author: string;
	replies?: Array<{ author: string; body: string }>;
};
export type BriefStatus = {
	id: string;
	title: string;
	format: string;
	version: number;
	last_pushed_version: number;
	human_edits?: Array<Place & { version: number; old_text?: string; new_text?: string }>;
	open_comments?: BriefComment[];
	pending_proposals?: BriefProposal[];
	decided_proposals?: BriefProposal[];
};

const contextOf = ({ prefix, suffix }: { prefix: string; suffix: string }): Context => ({
	...(prefix ? { before: prefix } : {}),
	...(suffix ? { after: suffix } : {}),
});
const some = <K extends string, T>(key: K, list: T[]): { [P in K]?: T[] } =>
	(list.length > 0 ? { [key]: list } : {}) as { [P in K]?: T[] };

/**
 * Nearby text may have changed as well, so search with progressively shorter surrounding text.
 * isExact finds a place only if approving the proposal would find it too
 */
function locate(content: string, edit: Edit, isExact: boolean): Located | undefined {
	for (const size of isExact ? [Infinity] : [500, 16, 8, 4]) {
		const [prefix, suffix] = [edit.prefix.slice(-size), edit.suffix.slice(0, size)];
		const at = locateEdit(content, { ...edit, prefix, suffix });
		if ("start" in at) return at;
	}
	return undefined;
}

/** countQuote returns how many times a quote appears in the displayed text */
export function briefStatus(
	{ document, ...status }: DocumentStatus,
	content: string,
	countQuote: (quote: string) => number,
): BriefStatus {
	const lineOf = lineCounter(content);
	/**
	 * Location in the current content. The surrounding text is included only when the line and the
	 * text do not identify a single place
	 */
	const place = (edit: Edit, isApplied: boolean, isExact = false): Place => {
		const text = isApplied ? edit.after : edit.before;
		const at = locate(content, { ...edit, before: text }, isExact);
		if (!at) return contextOf(edit);
		const from = content.lastIndexOf("\n", at.start - 1) + 1;
		const end = content.indexOf("\n", at.end);
		const lines = content.slice(at.start === 0 ? 0 : from, end === -1 ? content.length : end);
		const isClear = occurrences(lines, text).length === 1;
		return { line: lineOf(at.start), ...(isClear ? {} : contextOf(edit)) };
	};
	const change = (edit: Edit, isApplied: boolean, isExact = false) => ({
		...place(edit, isApplied, isExact),
		old_text: edit.before,
		new_text: edit.after,
	});
	const proposal = (p: Proposal): BriefProposal => ({
		id: p.id,
		...(p.status === "pending" ? {} : { status: p.status }),
		...(p.edit ? change(p.edit, p.status === "approved", p.status === "pending") : {}),
		...(p.status === "pending" && p.edit && "matches" in locateEdit(content, p.edit)
			? { stale: true as const }
			: {}),
		...some(
			"images",
			p.assets.map((a) => a.ref),
		),
		...(p.reason ? { reason: p.reason } : {}),
		author: p.author,
	});
	const target = (anchor: Anchor | null) => {
		if (!anchor) return {};
		if (anchor.element) return { target: anchor.element.label };
		const isClear = countQuote(anchor.quote) === 1;
		return { quote: anchor.quote, ...(isClear ? {} : contextOf(anchor)) };
	};
	const comment = (c: Comment): BriefComment => ({
		id: c.id,
		...target(c.anchor),
		body: c.body,
		author: c.author,
		...some(
			"replies",
			c.replies.map((r) => ({ author: r.author, body: r.body })),
		),
	});
	return {
		id: document.id,
		title: document.title || UNTITLED,
		format: document.format,
		version: document.latestVersion,
		last_pushed_version: status.lastPushedVersion,
		...some(
			"human_edits",
			// A version that only replaced images has no text changes
			status.humanEdits.flatMap(({ version, edits }) =>
				edits.length === 0 ? [{ version }] : edits.map((e) => ({ version, ...change(e, true) })),
			),
		),
		...some("open_comments", status.openComments.map(comment)),
		...some("pending_proposals", status.pendingProposals.map(proposal)),
		...some("decided_proposals", status.decidedProposals.map(proposal)),
	};
}
