// MCP のツール。手元の hikidashi mcp と、Worker の /mcp で共用する。
// 承認と拒否のツールは作らない（DESIGN.md 8章）。
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { briefStatus } from "./brief.ts";
import { visibleLines } from "./html.ts";
import { locateEdit, locateQuote, occurrences } from "./locate.ts";
import { markdownToHtml } from "./markdown.ts";
import { LINES, lineAt, planEdits, type Skipped } from "./plan.ts";
import type {
	Asset,
	Comment,
	DocumentDetail,
	DocumentFormat,
	DocumentStatus,
	DocumentSummary,
	NewComment,
	NewProposal,
	Proposal,
	PushResult,
	Reply,
	Version,
} from "./schema.ts";

export type Backend = {
	list(): Promise<DocumentSummary[]>;
	detail(id: string): Promise<DocumentDetail>;
	version(id: string, version: number): Promise<Version>;
	status(id: string): Promise<DocumentStatus>;
	comment(id: string, input: NewComment): Promise<Comment>;
	reply(commentId: string, body: string): Promise<Reply>;
	propose(id: string, input: NewProposal): Promise<Proposal>;
};
export type Pushed = PushResult & { url: string; warnings: string[] };
/** 手元のファイルを扱うツール。hikidashi mcp だけが持つ */
export type FileTools = {
	push(path: string, base: number | undefined): Promise<Pushed>;
	/** 画像を送り、本文から参照する名前を決める */
	image(path: string): Promise<Asset>;
};
/** ファイルを読めない Worker 側で、本文を直接受け取るツール */
export type ContentTools = {
	push(input: {
		name: string;
		format: "html" | "markdown";
		content: string;
		base: number | undefined;
	}): Promise<Pushed>;
};

const INSTRUCTIONS = `hikidashi は、AI が作った HTML や Markdown を人がブラウザでレビューするための道具です。
- push したら、返ってきた URL を必ずユーザーに伝えてください。
- レビューの結果は get_status で読みます。openComments は未解決のコメント、humanEdits は人が直接書き換えた箇所です。人の書き換えは残してください。
- 承認された提案（decidedProposals）と人の書き換えは、サーバーの本文だけに入っています。手元の原稿を直して push する前に、read_document で最新の本文を読み、違いを手で取り込んでください。
- 資料を作り直したときは push します。原稿の文章を直すときは propose_edits で提案し、承認を待ちます。承認と拒否は人がブラウザで行います。
- コメントに対応したら、reply_comment で何をしたかを短く返してください。`;

const DEFAULT_LIMIT_CHARS = 50_000;
const documentArg = z.string().describe("文書の ID か URL");

export function documentId(value: string): string {
	return /\/d\/([^/?#]+)/.exec(value)?.[1] ?? value.trim();
}

const json = (value: unknown, indent = 1): CallToolResult => ({
	content: [{ type: "text", text: JSON.stringify(value, null, indent) }],
});

/** 失敗は、AI が読んで直せるように本文で返す */
async function attempt(run: () => Promise<unknown>, indent?: number): Promise<CallToolResult> {
	try {
		return json(await run(), indent);
	} catch (error) {
		const text = error instanceof Error ? error.message : String(error);
		return { content: [{ type: "text", text }], isError: true };
	}
}

/** 引用が、画面に表示される文章の中に何か所あるかを数える */
function quoteCounter(format: DocumentFormat, source: string): (quote: string) => number {
	const text = visibleLines(format === "html" ? source : markdownToHtml(source))
		.join("")
		.replace(/\s+/g, "");
	return (quote) => occurrences(text, quote.replace(/\s+/g, "")).length;
}
/** 引用が、画面に表示される文章の中にあるか。画面と同じ locateQuote で探す */
export function hasQuote(format: DocumentFormat, source: string, quote: string): boolean {
	const isIn = (text: string): boolean =>
		locateQuote(text.replace(/\s+/g, ""), { quote, prefix: "", suffix: "" }) !== undefined;
	if (format === "html") return isIn(visibleLines(source).join(""));
	// 「$5と$6」や「&amp;」は、画面では元の文のまま出る。その場合は、装飾の記号だけを除いた元の文から探す
	return (
		isIn(visibleLines(markdownToHtml(source)).join("")) || isIn(source.replace(/[*_`~]/g, ""))
	);
}

export function imageMarkup(format: "html" | "markdown", ref: string, alt: string): string {
	if (format === "markdown") {
		const target = /[\s()<>]/.test(ref) ? `<${ref.replace(/[<>]/g, "")}>` : ref;
		return `![${alt.replace(/[[\]\n]/g, " ")}](${target})`;
	}
	const escape = (value: string): string =>
		value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
	return `<img src="${escape(ref)}" alt="${escape(alt)}">`;
}

export function createMcpServer(
	backend: Backend,
	tools: { files?: FileTools; content?: ContentTools },
): McpServer {
	const server = new McpServer(
		{ name: "hikidashi", version: "0.0.0" },
		{ instructions: INSTRUCTIONS },
	);
	const readOnly = { readOnlyHint: true };
	// 省略すると破壊的とみなされる。どの操作も追加だけで、過去の版は残る
	const additive = { destructiveHint: false };

	server.registerTool(
		"list_documents",
		{
			description: "文書の一覧と、未処理の提案・コメントの件数を返す",
			annotations: readOnly,
		},
		() => attempt(() => backend.list()),
	);
	server.registerTool(
		"read_document",
		{
			description:
				"文書の本文（元の HTML か Markdown）を返す。長い文書は一部だけを返すので、nextOffsetChars を offset_chars に渡して続きを読む",
			inputSchema: {
				document: documentArg,
				version: z.number().int().positive().optional().describe("省略すると最新の版"),
				offset_chars: z
					.number()
					.int()
					.nonnegative()
					.default(0)
					.describe("読み始める位置。先頭からの文字数で、行数ではない"),
				limit_chars: z
					.number()
					.int()
					.positive()
					.max(200_000)
					.default(DEFAULT_LIMIT_CHARS)
					.describe("返す本文の最大の文字数"),
			},
			annotations: readOnly,
		},
		({ document, version, offset_chars: offset, limit_chars: limit }) =>
			attempt(async () => {
				const id = documentId(document);
				const found = await backend.detail(id);
				const read = await backend.version(id, version ?? found.document.latestVersion);
				const end = offset + limit;
				return {
					id,
					title: found.document.title,
					format: found.document.format,
					version: read.version,
					length: read.content.length,
					/** content の最初の文字がある行 */
					line: lineAt(read.content, offset),
					content: read.content.slice(offset, end),
					...(end < read.content.length ? { nextOffsetChars: end } : {}),
					images: read.assets.map((a) => a.ref),
				};
			}),
	);
	server.registerTool(
		"get_status",
		{
			description:
				`レビューの状況を返す。該当するものがない項目は省く。
- openComments：未解決のコメント。quote は対象の文章、target は対象の図や表。どちらもなければ文書全体へのコメント
- humanEdits：最後の push より後に、人が直接書き換えた箇所。文の変更がなければ画像の差し替え
- pendingProposals：承認待ちの提案
- decidedProposals：最後の push より後に承認か拒否が決まった提案
author が「自分」のものは、人が書いた。line は最新の版での行。今の本文に見つからなければ付かない。prefix と suffix は前後の文で、行と文だけでは場所が決まらないときに付く。`,
			inputSchema: { document: documentArg },
			annotations: readOnly,
		},
		({ document }) => attempt(async () => {
				const status = await backend.status(documentId(document));
				const { id, format, latestVersion } = status.document;
				const { content } = await backend.version(id, latestVersion);
				return briefStatus(status, content, quoteCounter(format, content));
			}, 0),
	);
	server.registerTool(
		"propose_edits",
		{
			description: `本文の一部を変える提案を、まとめて出す。承認されるまで本文は変わらない。
- old_text は元の本文（HTML のタグや Markdown の記号を含む）からそのまま写し、1か所に決まる長さにする。変える語とその前後だけの短い文にする。
- 人は提案を1件ずつ承認か拒否する。関係のない変更は、別の件に分ける。
- 位置が決まらない件は skipped に理由（code）と直し方を返し、残りは提案する。skipped の件だけを直して、もう一度呼ぶ。`,
			inputSchema: {
				document: documentArg,
				edits: z
					.array(
						z.object({
							old_text: z.string().min(1).max(200_000).describe("変更前の文字列"),
							new_text: z.string().max(200_000).describe("変更後の文字列。空なら削除"),
							reason: z
								.string()
								.max(5000)
								.default("")
								.describe("変更の理由。人が承認するかどうかの判断に使う"),
							replace_all: z
								.boolean()
								.default(false)
								.describe("true なら、一致するすべての箇所に提案を1件ずつ出す"),
							lines: z
								.string()
								.regex(LINES)
								.optional()
								.describe("探す行を絞る。例：12、12-20、3,10-12、120-"),
						}),
					)
					.min(1)
					.max(100)
					.describe("提案の一覧。1件ずつ承認か拒否される"),
				split: z
					.enum(["word", "cjk", "char"])
					.default("word")
					.describe(
						"変わった箇所を画面に示す単位。word は語ごと（日本語などは1文字ごと）で、細切れになる箇所はまとめる。cjk は日本語などを含む件だけ、char はすべての件を、英数字も1文字ごとに示してまとめない",
					),
				version: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("read_document で読んだ版。指定すると、本文がそのあと変わっていたときに何もしない"),
			},
			annotations: { ...additive, idempotentHint: true },
		},
		({ document, edits, split, version }) =>
			attempt(async () => {
				const id = documentId(document);
				const { document: found, proposals } = await backend.detail(id);
				if (version !== undefined && version !== found.latestVersion) {
					throw new Error(
						`本文は版${found.latestVersion}に変わっています。read_document で読み直してください`,
					);
				}
				const { content } = await backend.version(id, found.latestVersion);
				const pending = proposals.filter((p) => p.status === "pending");
				const { planned, skipped } = planEdits(content, edits, split, pending);
				const proposed: unknown[] = [];
				for (const { edit, reason, overlaps, ...rest } of planned) {
					try {
						const made = await backend.propose(id, { edit, assets: [], reason });
						proposed.push({ id: made.id, ...rest, ...(overlaps.length > 0 ? { overlaps } : {}) });
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						skipped.push({ index: rest.index, code: "failed", detail });
					}
				}
				const result = { version: found.latestVersion, proposed, skipped };
				const isDone = ({ code }: Skipped): boolean =>
					code === "no_change" || code === "already_proposed";
				if (proposed.length === 0 && !skipped.every(isDone)) {
					throw new Error(JSON.stringify(result, null, 1));
				}
				return result;
			}),
	);
	server.registerTool(
		"add_comment",
		{
			description: "文書にコメントを付ける。人への質問や、判断してほしい点を書く",
			inputSchema: {
				document: documentArg,
				body: z.string().min(1).max(20_000).describe("コメントの本文"),
				quote: z
					.string()
					.max(5000)
					.default("")
					.describe(
						"対象の文章。画面に表示される文字をそのまま写す。本文になければエラーになる。省略すると文書全体へのコメントになる",
					),
			},
			annotations: additive,
		},
		({ document, body, quote }) =>
			attempt(async () => {
				const id = documentId(document);
				const anchor = quote.trim() ? { quote, prefix: "", suffix: "" } : null;
				if (anchor) {
					const { document: found } = await backend.detail(id);
					const { content: source } = await backend.version(id, found.latestVersion);
					if (!hasQuote(found.format, source, quote)) {
						throw new Error(
							"quote が本文に見つからないので、コメントを付けませんでした。read_document で今の本文を読み、タグや記号を除いた文字を写してください。スクリプトが表示する文字は引用できません。そのときは quote を省き、場所を body に書いてください",
						);
					}
				}
				return backend.comment(id, { body, anchor });
			}),
	);
	server.registerTool(
		"reply_comment",
		{
			description: "コメントに返信する。解決済みにする操作は人が行う",
			inputSchema: {
				comment_id: z.string().describe("get_status の openComments にある id"),
				body: z.string().min(1).max(20_000).describe("返信の本文。何をしたかを短く書く"),
			},
			annotations: additive,
		},
		({ comment_id: id, body }) => attempt(() => backend.reply(id, body)),
	);

	const { files, content } = tools;
	if (files) {
		server.registerTool(
			"push_file",
			{
				description:
					"手元の HTML か Markdown を、参照している画像・CSS ごと送り、レビュー用の URL を返す。同じパスから送ると、同じ URL の新しい版になる",
				inputSchema: {
					path: z.string().describe("送るファイルのパス"),
					base_version: z
						.number()
						.int()
						.positive()
						.optional()
						.describe("サーバー側の変更を取り込んだあとに、取り込んだ版の番号を指定する"),
				},
				annotations: additive,
			},
			({ path, base_version: base }) => attempt(() => files.push(path, base)),
		);
		server.registerTool(
			"add_image",
			{
				description:
					"画像の差し替えか追加を提案する。replaces か insert_after のどちらかを指定する",
				inputSchema: {
					document: documentArg,
					path: z.string().describe("送る画像のパス"),
					replaces: z
						.string()
						.optional()
						.describe("差し替える画像。read_document の images にある名前"),
					insert_after: z
						.string()
						.optional()
						.describe("この文字列の直後に画像を入れる。元の本文の中で1か所に決まる文字列にする"),
					alt: z.string().max(1000).default("").describe("画像の説明"),
					reason: z
						.string()
						.max(5000)
						.default("")
						.describe("変更の理由。人が承認するかどうかの判断に使う"),
				},
				annotations: additive,
			},
			({ document, path, replaces, insert_after: after, alt, reason }) =>
				attempt(async () => {
					if ((replaces === undefined) === (after === undefined)) {
						throw new Error("replaces か insert_after のどちらか一方を指定してください");
					}
					const id = documentId(document);
					const { document: found } = await backend.detail(id);
					const { content: source, assets } = await backend.version(id, found.latestVersion);
					if (replaces !== undefined && !assets.some((a) => a.ref === replaces)) {
						throw new Error(`${replaces} という画像はこの文書にありません`);
					}
					if (after !== undefined) {
						const at = locateEdit(source, { before: after, prefix: "", suffix: "" });
						if ("matches" in at) throw new Error(`insert_after が本文に${at.matches}か所あります`);
					}
					const image = await files.image(path);
					if (replaces !== undefined) {
						return backend.propose(id, { edit: null, assets: [{ ...image, ref: replaces }], reason });
					}
					const before = after ?? "";
					const gap = found.format === "markdown" ? "\n\n" : "\n";
					const markup = imageMarkup(found.format, image.ref, alt);
					return backend.propose(id, {
						edit: { before, after: `${before}${gap}${markup}`, prefix: "", suffix: "" },
						assets: [image],
						reason,
					});
				}),
		);
	}
	if (content) {
		server.registerTool(
			"push_document",
			{
				description:
					"本文を直接送って文書を作り、レビュー用の URL を返す。同じ name で送ると、同じ URL の新しい版になる。手元のファイルや画像は送れない",
				inputSchema: {
					name: z.string().min(1).max(200).describe("文書の名前。例：report.html"),
					format: z.enum(["html", "markdown"]).describe("content の形式"),
					content: z.string().min(1).describe("文書の全文"),
					base_version: z.number().int().positive().optional().describe("最後に見た版の番号"),
				},
				annotations: additive,
			},
			({ name, format, content: body, base_version: base }) =>
				attempt(() => content.push({ name, format, content: body, base })),
		);
	}
	return server;
}
