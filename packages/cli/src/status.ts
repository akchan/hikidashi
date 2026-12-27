import {
	UNTITLED,
	type Comment,
	type DocumentStatus,
	type Edit,
	type Proposal,
} from "@hikidashi/core";

const quote = (text: string, sign = ""): string =>
	text
		.split("\n")
		.map((line) => `    ${sign}${line}`)
		.join("\n");
/** Marks the lines with - and +, as the diff command does */
export const describeEdit = (edit: Pick<Edit, "before" | "after">): string[] => [
	...(edit.before ? [quote(edit.before, "-")] : []),
	...(edit.after ? [quote(edit.after, "+")] : []),
];

const describeComment = (c: Comment): string[] => {
	const target = c.anchor?.element?.label ?? c.anchor?.quote;
	return [
		`- ${c.id} ${c.author} (version ${c.version}) ${target ? `on "${target.replace(/\s+/g, " ")}"` : "on the whole document"}`,
		quote(c.body),
		...c.replies.flatMap((r) => [`  Reply from ${r.author}:`, quote(r.body)]),
	];
};
const describeProposal = (p: Proposal): string[] => [
	`- ${p.id} ${p.author} (version ${p.baseVersion}) ${p.status}${p.reason ? `: ${p.reason}` : ""}`,
	...(p.edit ? describeEdit(p.edit) : []),
	...p.assets.map((a) => `  Image: ${a.ref}`),
];

/** Formats the status as text for a terminal or an AI to read */
export function describeStatus(status: DocumentStatus, url: string): string {
	const { document: d } = status;
	const section = (title: string, lines: string[]): string[] =>
		lines.length === 0 ? [] : ["", title, ...lines];
	const lines = [
		`${d.title || UNTITLED} (version ${d.latestVersion}, ${status.lastPushedVersion > 0 ? `last pushed as version ${status.lastPushedVersion}` : "created in the browser"})`,
		`${url}/d/${d.id}`,
		...section("Open comments", status.openComments.flatMap(describeComment)),
		...section(
			"Edits made by the user in the browser",
			status.humanEdits.flatMap((v) => [`- version ${v.version}`, ...v.edits.flatMap(describeEdit)]),
		),
		...section("Pending proposals", status.pendingProposals.flatMap(describeProposal)),
		...section("Proposals decided after the last push", status.decidedProposals.flatMap(describeProposal)),
	];
	if (lines.length === 2) lines.push("", "Nothing is pending.");
	return lines.join("\n");
}
