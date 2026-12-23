// get_status の結果を、AI が次の作業に使う項目だけにする。画面と CLI は元の形のまま使う
import { locateEdit, occurrences, type Located } from "./locate.ts";
import { lineCounter } from "./plan.ts";
import type { Anchor, Comment, DocumentStatus, Edit, Proposal } from "./schema.ts";

type Context = { prefix?: string; suffix?: string };
type Place = { line?: number } & Context;
export type BriefProposal = Place & {
	id: string;
	status?: "approved" | "rejected";
	before?: string;
	after?: string;
	images?: string[];
	reason?: string;
	author: string;
};
export type BriefComment = Context & {
	id: string;
	quote?: string;
	/** 引用ではなく図や表に付けたときの、対象の名前 */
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
	lastPushedVersion: number;
	humanEdits?: Array<Place & { version: number; before?: string; after?: string }>;
	openComments?: BriefComment[];
	pendingProposals?: BriefProposal[];
	decidedProposals?: BriefProposal[];
};

const contextOf = ({ prefix, suffix }: Context): Context => ({
	...(prefix ? { prefix } : {}),
	...(suffix ? { suffix } : {}),
});
const some = <K extends string, T>(key: K, list: T[]): { [P in K]?: T[] } =>
	(list.length > 0 ? { [key]: list } : {}) as { [P in K]?: T[] };

/** 近くの別の箇所も変わっていることがあるので、前後の文を短くしながら探す */
function locate(content: string, edit: Edit): Located | undefined {
	for (const size of [500, 16, 8, 4]) {
		const [prefix, suffix] = [edit.prefix.slice(-size), edit.suffix.slice(0, size)];
		const at = locateEdit(content, { ...edit, prefix, suffix });
		if ("start" in at) return at;
	}
	return undefined;
}

/** countQuote は、引用が表示される文章の中に何か所あるかを返す */
export function briefStatus(
	{ document, ...status }: DocumentStatus,
	content: string,
	countQuote: (quote: string) => number,
): BriefStatus {
	const lineOf = lineCounter(content);
	/** 今の本文での場所。行と文で1か所に決まらないときだけ、前後の文も付ける */
	const place = (edit: Edit, isApplied: boolean): Place => {
		const text = isApplied ? edit.after : edit.before;
		const at = locate(content, { ...edit, before: text });
		if (!at) return contextOf(edit);
		const from = content.lastIndexOf("\n", at.start - 1) + 1;
		const end = content.indexOf("\n", at.end);
		const lines = content.slice(at.start === 0 ? 0 : from, end === -1 ? content.length : end);
		const isClear = occurrences(lines, text).length === 1;
		return { line: lineOf(at.start), ...(isClear ? {} : contextOf(edit)) };
	};
	const change = (edit: Edit, isApplied: boolean) => ({
		...place(edit, isApplied),
		before: edit.before,
		after: edit.after,
	});
	const proposal = (p: Proposal): BriefProposal => ({
		id: p.id,
		...(p.status === "pending" ? {} : { status: p.status }),
		...(p.edit ? change(p.edit, p.status === "approved") : {}),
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
			c.replies.map(({ author, body }) => ({ author, body })),
		),
	});
	return {
		id: document.id,
		title: document.title,
		format: document.format,
		version: document.latestVersion,
		lastPushedVersion: status.lastPushedVersion,
		...some(
			"humanEdits",
			// 画像だけを替えた版は、文の変更がない
			status.humanEdits.flatMap(({ version, edits }) =>
				edits.length === 0 ? [{ version }] : edits.map((e) => ({ version, ...change(e, true) })),
			),
		),
		...some("openComments", status.openComments.map(comment)),
		...some("pendingProposals", status.pendingProposals.map(proposal)),
		...some("decidedProposals", status.decidedProposals.map(proposal)),
	};
}
