import { z } from "zod";

/** Durable Object の1行の上限（8MB）に収めるための、本文・画像1件あたりの上限 */
export const MAX_ITEM_BYTES = 7_500_000;
export const RETENTION_DAYS = 60;
export const ACTOR_HEADER = "X-Hikidashi-Actor";

/** 例：claude-code@server1 */
export const actorSchema = z.string().regex(/^[\w.-]{1,64}@[\w.-]{1,255}$/);
export const hashSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const formatSchema = z.enum(["html", "markdown"]);

export const assetSchema = z.object({
	/** 本文の中での参照。文書のフォルダからの相対パスか、埋め込み画像の代わりに置いた印 */
	ref: z.string().min(1).max(2048),
	hash: hashSchema,
	type: z.string().regex(/^[\w.+-]+\/[\w.+-]+(;[\w.+-]+=[\w.+-]+)*$/),
});

export const pushRequestSchema = z.object({
	sourceHost: z.string().min(1).max(255),
	sourcePath: z.string().min(1).max(4096),
	title: z.string().min(1).max(500),
	format: formatSchema,
	content: z.string(),
	assets: z.array(assetSchema).max(2000),
	/** 送る側が最後に見た版。新しい文書なら null */
	baseVersion: z.number().int().positive().nullable(),
});

export const pushResultSchema = z.object({
	id: z.string(),
	version: z.number(),
	created: z.boolean(),
	unchanged: z.boolean(),
});

export const conflictSchema = z.object({
	error: z.literal("conflict"),
	id: z.string(),
	currentVersion: z.number(),
	currentContent: z.string(),
});

/** 変更や提案の対象。本文（元の文）の中の文字列と、その前後で位置を表す */
export const editSchema = z.object({
	before: z.string().max(200_000),
	after: z.string().max(200_000),
	prefix: z.string().max(500).default(""),
	suffix: z.string().max(500).default(""),
	/** 作ったときの版での開始位置。同じ文が並ぶ表などで、どれかを決めるのに使う */
	at: z.number().int().nonnegative().optional(),
	/** 変わった箇所を示す単位。省略すると word */
	split: z.enum(["word", "char"]).optional(),
});

/** コメントの対象。表示された文章の引用か、図や表などの要素 */
export const anchorSchema = z.object({
	quote: z.string().max(5000).default(""),
	prefix: z.string().max(500).default(""),
	suffix: z.string().max(500).default(""),
	element: z.object({ path: z.string().max(2000), label: z.string().max(300) }).optional(),
});

const authored = { author: z.string(), mine: z.boolean(), createdAt: z.number() };
const bodySchema = z.string().trim().min(1).max(20_000);

export const replySchema = z.object({ id: z.string(), body: z.string(), ...authored });
export const commentSchema = z.object({
	id: z.string(),
	documentId: z.string(),
	version: z.number(),
	/** null は文書全体へのコメント */
	anchor: anchorSchema.nullable(),
	body: z.string(),
	...authored,
	resolvedAt: z.number().nullable(),
	replies: z.array(replySchema),
});
export const proposalSchema = z.object({
	id: z.string(),
	documentId: z.string(),
	baseVersion: z.number(),
	/** 本文の変更。画像の差し替えだけなら null */
	edit: editSchema.nullable(),
	/** 追加・差し替えする画像 */
	assets: z.array(assetSchema),
	reason: z.string(),
	...authored,
	status: z.enum(["pending", "approved", "rejected"]),
	decidedAt: z.number().nullable(),
	/** 承認でできた版 */
	resultVersion: z.number().nullable(),
});

export const newCommentSchema = z.object({
	body: bodySchema,
	anchor: anchorSchema.nullable().default(null),
});
export const newReplySchema = z.object({ body: bodySchema });
export const newProposalSchema = z
	.object({
		edit: editSchema.nullable().default(null),
		assets: z.array(assetSchema).max(100).default([]),
		reason: z.string().trim().max(5000).default(""),
	})
	.refine((p) => p.edit !== null || p.assets.length > 0, "変更の内容がありません");
export const decisionSchema = z.object({ decision: z.enum(["approved", "rejected"]) });
export const saveEditsSchema = z
	.object({
		edits: z.array(editSchema).max(500),
		assets: z.array(assetSchema).max(100).default([]),
	})
	.refine((p) => p.edits.length + p.assets.length > 0, "変更の内容がありません");

export const documentSchema = z.object({
	id: z.string(),
	title: z.string(),
	format: formatSchema,
	sourceHost: z.string(),
	sourcePath: z.string(),
	latestVersion: z.number(),
	createdAt: z.number(),
	updatedAt: z.number(),
	/** 自動削除する時刻。削除しない設定なら null */
	expiresAt: z.number().nullable(),
	archived: z.boolean(),
	pendingProposals: z.number(),
	openComments: z.number(),
	/** 自分がまだ見ていない、AI からのコメント・返信・提案 */
	unread: z.number(),
});

export const versionSummarySchema = z.object({
	version: z.number(),
	/** create：ブラウザで作った空の版、push：送られてきた版、edit：自分の書き換え、proposal：提案の承認 */
	kind: z.enum(["create", "push", "edit", "proposal"]),
	actor: z.string(),
	createdAt: z.number(),
	edits: z.array(editSchema),
});

export const versionSchema = versionSummarySchema.extend({
	documentId: z.string(),
	content: z.string(),
	assets: z.array(assetSchema),
});

export const documentListSchema = z.object({ documents: z.array(documentSchema) });
export const documentDetailSchema = z.object({
	document: documentSchema,
	versions: z.array(versionSummarySchema),
	comments: z.array(commentSchema),
	proposals: z.array(proposalSchema),
});
/** AI が次にすることを決めるための情報 */
export const documentStatusSchema = z.object({
	document: documentSchema,
	/** 最後に push された版。これより後の自分の変更が humanEdits に入る */
	lastPushedVersion: z.number(),
	humanEdits: z.array(z.object({ version: z.number(), at: z.number(), edits: z.array(editSchema) })),
	openComments: z.array(commentSchema),
	pendingProposals: z.array(proposalSchema),
	/** 最後の push より後に決まった提案 */
	decidedProposals: z.array(proposalSchema),
});
export const documentExportSchema = documentDetailSchema.extend({
	exportedAt: z.number(),
	contents: z.array(z.object({ version: z.number(), content: z.string(), assets: z.array(assetSchema) })),
});
export const missingBlobsSchema = z.object({ missing: z.array(hashSchema) });
export const meSchema = z.object({
	kind: z.enum(["browser", "client", "service"]),
	name: z.string(),
	/** JWT に oauth があるか。CLI のログインで付いていなければ、承認の制限が働かない */
	oauth: z.boolean(),
});

export type Asset = z.infer<typeof assetSchema>;
export type DocumentFormat = z.infer<typeof formatSchema>;
export type PushRequest = z.infer<typeof pushRequestSchema>;
export type PushResult = z.infer<typeof pushResultSchema>;
export type Conflict = z.infer<typeof conflictSchema>;
export type DocumentSummary = z.infer<typeof documentSchema>;
export type DocumentDetail = z.infer<typeof documentDetailSchema>;
export type VersionSummary = z.infer<typeof versionSummarySchema>;
export type Version = z.infer<typeof versionSchema>;
export type Me = z.infer<typeof meSchema>;
export type Edit = z.infer<typeof editSchema>;
export type Anchor = z.infer<typeof anchorSchema>;
export type Reply = z.infer<typeof replySchema>;
export type Comment = z.infer<typeof commentSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type NewComment = z.infer<typeof newCommentSchema>;
export type NewProposal = z.infer<typeof newProposalSchema>;
export type SaveEdits = z.infer<typeof saveEditsSchema>;
export type DocumentStatus = z.infer<typeof documentStatusSchema>;
export type DocumentExport = z.infer<typeof documentExportSchema>;

/** 画面と watch に知らせる内容 */
export const serverEventSchema = z.object({
	seq: z.number(),
	at: z.number(),
	type: z.enum([
		"created",
		"pushed",
		"edited",
		"commented",
		"replied",
		"resolved",
		"reopened",
		"proposed",
		"approved",
		"rejected",
		"changed",
		"deleted",
	]),
	documentId: z.string(),
	title: z.string(),
	actor: z.string(),
	mine: z.boolean(),
	/** 対象のコメントか提案の ID */
	target: z.string().optional(),
	text: z.string().optional(),
});
export const eventListSchema = z.object({ events: z.array(serverEventSchema), last: z.number() });
export type ServerEvent = z.infer<typeof serverEventSchema>;
