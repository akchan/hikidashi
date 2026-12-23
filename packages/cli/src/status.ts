import type { Comment, DocumentStatus, Edit, Proposal } from "@hikidashi/core";

const quote = (text: string): string => text.replace(/^/gm, "    ");
const describeEdit = (edit: Edit): string[] => [
	"  変更前：",
	quote(edit.before),
	"  変更後：",
	quote(edit.after || "（削除）"),
];

const describeComment = (c: Comment): string[] => {
	const target = c.anchor?.element?.label ?? c.anchor?.quote;
	return [
		`- ${c.id} ${c.author}（版${c.version}）${target ? `「${target.replace(/\s+/g, " ")}」` : "文書全体"}`,
		quote(c.body),
		...c.replies.flatMap((r) => [`  返信 ${r.author}：`, quote(r.body)]),
	];
};
const describeProposal = (p: Proposal): string[] => [
	`- ${p.id} ${p.author}（版${p.baseVersion}）${{ pending: "未処理", approved: "承認", rejected: "拒否" }[p.status]}${p.reason ? `：${p.reason}` : ""}`,
	...(p.edit ? describeEdit(p.edit) : []),
	...p.assets.map((a) => `  画像：${a.ref}`),
];

/** 端末や AI が読むための文章にする */
export function describeStatus(status: DocumentStatus, url: string): string {
	const { document: d } = status;
	const section = (title: string, lines: string[]): string[] =>
		lines.length === 0 ? [] : ["", title, ...lines];
	const lines = [
		`${d.title}（版${d.latestVersion}、${status.lastPushedVersion > 0 ? `最後の push は版${status.lastPushedVersion}` : "ブラウザで作成"}）`,
		`${url}/d/${d.id}`,
		...section("未解決のコメント", status.openComments.flatMap(describeComment)),
		...section(
			"自分がブラウザで書き換えた箇所",
			status.humanEdits.flatMap((v) => [`- 版${v.version}`, ...v.edits.flatMap(describeEdit)]),
		),
		...section("未処理の提案", status.pendingProposals.flatMap(describeProposal)),
		...section("最後の push より後に決まった提案", status.decidedProposals.flatMap(describeProposal)),
	];
	if (lines.length === 2) lines.push("", "未処理のものはありません。");
	return lines.join("\n");
}
