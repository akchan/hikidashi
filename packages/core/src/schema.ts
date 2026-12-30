import { z } from "zod";

/**
 * Size limit for the content and for each image, so that they fit in a Durable Object row (8 MB)
 */
export const MAX_ITEM_BYTES = 7_500_000;
export const RETENTION_DAYS = 60;
export const ACTOR_HEADER = "X-Hikidashi-Actor";

/** Author recorded for actions taken in the browser. Other authors always contain an @ */
export const USER = "user";
/** Shown for a document that has no title yet */
export const UNTITLED = "Untitled";
/** Shown as the source of a document created in the browser, whose source host is empty */
export const BROWSER = "(browser)";

/**
 * Reasons for which the server refuses a request. The messages are in English, and the UI uses the
 * code to show its own message in the language of the browser
 */
export type ErrorCode =
	| "no_document"
	| "no_version"
	| "no_comment"
	| "no_proposal"
	| "no_file"
	| "missing_files"
	| "same_text"
	| "already_decided"
	| "proposal_conflict"
	| "target_not_found"
	| "target_ambiguous"
	| "content_changed"
	| "cannot_undo"
	| "too_large"
	| "invalid_input"
	| "browser_only"
	| "other_site"
	| "server_error"
	| "not_logged_in"
	| "login_unavailable";
export const failureSchema = z.object({ error: z.string(), code: z.string().default("") });

/** Example: claude-code@server1 */
export const actorSchema = z.string().regex(/^[\w.-]{1,64}@[\w.-]{1,255}$/);
export const hashSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const formatSchema = z.enum(["html", "markdown"]);

export const assetSchema = z.object({
	/**
	 * Reference used in the content. Either a path relative to the document's folder or the
	 * placeholder left for an embedded image
	 */
	ref: z.string().min(1).max(2048),
	hash: hashSchema,
	type: z.string().max(255).regex(/^[\w.+-]+\/[\w.+-]+(;[\w.+-]+=[\w.+-]+)*$/),
});

export const pushRequestSchema = z.object({
	sourceHost: z.string().min(1).max(255),
	sourcePath: z.string().min(1).max(4096),
	title: z.string().min(1).max(500),
	format: formatSchema,
	content: z.string(),
	assets: z.array(assetSchema).max(2000),
	/** The version the sender last saw. null for a new document */
	baseVersion: z.number().int().positive().nullable(),
	/** Pushes even if this undoes what the user wrote in the browser */
	discardUserEdits: z.boolean().optional(),
});

/** A place in the current version where a push would undo what the user wrote or deleted */
export const lostEditSchema = z.object({
	version: z.number(),
	line: z.number(),
	oldText: z.string(),
	newText: z.string(),
	/** Text right before and after the place */
	before: z.string(),
	after: z.string(),
});
const lostSchema = z.object({
	edits: z.array(lostEditSchema),
	/** Images that the user added or replaced */
	images: z.array(z.string()),
});

export const pushResultSchema = z.object({
	id: z.string(),
	version: z.number(),
	created: z.boolean(),
	unchanged: z.boolean(),
	/** What discardUserEdits allowed the push to undo */
	discarded: lostSchema.optional(),
});

export const conflictSchema = z.object({
	error: z.literal("conflict"),
	id: z.string(),
	currentVersion: z.number(),
	currentContent: z.string(),
});

export const userEditsSchema = lostSchema.extend({
	error: z.literal("user_edits"),
	id: z.string(),
	currentVersion: z.number(),
});
/** Why a push was refused. Neither can be sent again without merging something */
export const refusalSchema = z.discriminatedUnion("error", [conflictSchema, userEditsSchema]);

/**
 * Target of an edit or proposal. The position is expressed by a string in the content (the source
 * text) and the text around it
 */
export const editSchema = z.object({
	before: z.string().max(200_000),
	after: z.string().max(200_000),
	prefix: z.string().max(500).default(""),
	suffix: z.string().max(500).default(""),
	/**
	 * Start position in the version the edit was made against. Used to pick the right match where the
	 * same text repeats, as in a table
	 */
	at: z.number().int().nonnegative().optional(),
	/** Unit used to show what changed. Defaults to word */
	split: z.enum(["word", "char"]).optional(),
});

/** An edit as the server stores it, with what it needs to take approvals back */
export const storedEditSchema = editSchema.extend({
	// Merged edits can be longer than one request allows
	before: z.string(),
	after: z.string(),
	/**
	 * The versions that deleted text just before the position. If one of them is taken back, an
	 * insertion stays after the text that returns
	 */
	past: z.array(z.number()).optional(),
	/** An approval changed the target, so do not look for the same words elsewhere */
	lost: z.boolean().optional(),
	/** For a version of the kind undo, the approval that it took back */
	undoes: z.object({ version: z.number(), proposal: z.string() }).optional(),
});

/**
 * Target of a comment. Either a quote from the displayed text or an element such as a figure or
 * table
 */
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
	/** null for a comment on the whole document */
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
	/** Change to the content. null if only images are replaced */
	edit: storedEditSchema.nullable(),
	/** Images to add or replace */
	assets: z.array(assetSchema),
	reason: z.string(),
	...authored,
	status: z.enum(["pending", "approved", "rejected"]),
	decidedAt: z.number().nullable(),
	/** The version created by approval */
	resultVersion: z.number().nullable(),
});

export const newCommentSchema = z.object({
	body: bodySchema,
	anchor: anchorSchema.nullable().default(null),
});
export const newReplySchema = z.object({ body: bodySchema });
const NO_CHANGES = "The request contains no changes";
export const newProposalSchema = z
	.object({
		edit: editSchema.nullable().default(null),
		assets: z.array(assetSchema).max(100).default([]),
		reason: z.string().trim().max(5000).default(""),
	})
	.refine((p) => p.edit !== null || p.assets.length > 0, NO_CHANGES);
export const decisionSchema = z.object({ decision: z.enum(["approved", "rejected"]) });
/** Decides several proposals of a document at once. pending takes the decisions back */
export const decisionsSchema = z.object({
	ids: z.array(z.string()).min(1).max(1000),
	decision: z.enum(["approved", "rejected", "pending"]),
});
export type Decisions = z.infer<typeof decisionsSchema>;
/**
 * IDs of the proposals that were changed, and of those that could not be. Leaves out proposals that
 * had already been decided, or were already pending when taking decisions back
 */
export const decidedSchema = z.object({ done: z.array(z.string()), skipped: z.array(z.string()) });
export type Decided = z.infer<typeof decidedSchema>;
export const saveEditsSchema = z
	.object({
		/** The same for a request that is sent again, because the first response may have been lost */
		request: z.string().min(1).max(64).optional(),
		/**
		 * For suggestions, earlier requests without a response that this one takes the place of. If the
		 * server carried them out, their proposals are withdrawn
		 */
		replaces: z.array(z.string().min(1).max(64)).max(50).optional(),
		/** lost requires the context to match exactly, so that no edit goes into another place */
		edits: z.array(editSchema.extend({ lost: z.boolean().optional() })).max(500),
		assets: z.array(assetSchema).max(100).default([]),
	})
	.refine((p) => p.edits.length + p.assets.length > 0, NO_CHANGES)
	.refine(
		(p) =>
			p.edits.reduce((sum, e) => sum + e.before.length + e.after.length, 0) <= MAX_ITEM_BYTES,
		"The edits exceed the size limit",
	);

export const documentSchema = z.object({
	id: z.string(),
	/** Empty for a document created in the browser until something is written */
	title: z.string(),
	format: formatSchema,
	/** Empty for a document created in the browser */
	sourceHost: z.string(),
	sourcePath: z.string(),
	latestVersion: z.number(),
	createdAt: z.number(),
	updatedAt: z.number(),
	/** When the document will be deleted automatically. null if automatic deletion is off */
	expiresAt: z.number().nullable(),
	archived: z.boolean(),
	pendingProposals: z.number(),
	openComments: z.number(),
	/** Comments, replies, and proposals from an AI that the user has not seen yet */
	unread: z.number(),
});

export const versionSummarySchema = z.object({
	version: z.number(),
	/**
	 * create: an empty version made in the browser, push: a pushed version, edit: the user's own
	 * edit, proposal: an approved proposal, undo: the approval of a proposal was undone
	 */
	kind: z.enum(["create", "push", "edit", "proposal", "undo"]),
	actor: z.string(),
	createdAt: z.number(),
	edits: z.array(storedEditSchema),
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
/** Information an AI uses to decide what to do next */
export const documentStatusSchema = z.object({
	document: documentSchema,
	/** The last pushed version. The user's own changes after it are listed in humanEdits */
	lastPushedVersion: z.number(),
	humanEdits: z.array(z.object({ version: z.number(), at: z.number(), edits: z.array(storedEditSchema) })),
	openComments: z.array(commentSchema),
	pendingProposals: z.array(proposalSchema),
	/** Proposals decided after the last push */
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
	/**
	 * Whether the JWT has an oauth claim. If it is missing on a CLI login, the restriction on
	 * approvals does not work
	 */
	oauth: z.boolean(),
});

export type Asset = z.infer<typeof assetSchema>;
export type DocumentFormat = z.infer<typeof formatSchema>;
export type PushRequest = z.infer<typeof pushRequestSchema>;
export type PushResult = z.infer<typeof pushResultSchema>;
export type Conflict = z.infer<typeof conflictSchema>;
export type LostEdit = z.infer<typeof lostEditSchema>;
export type Lost = z.infer<typeof lostSchema>;
export type UserEdits = z.infer<typeof userEditsSchema>;
export type Refusal = z.infer<typeof refusalSchema>;
export type DocumentSummary = z.infer<typeof documentSchema>;
export type DocumentDetail = z.infer<typeof documentDetailSchema>;
export type VersionSummary = z.infer<typeof versionSummarySchema>;
export type Version = z.infer<typeof versionSchema>;
export type Me = z.infer<typeof meSchema>;
export type Edit = z.infer<typeof storedEditSchema>;
export type Anchor = z.infer<typeof anchorSchema>;
export type Reply = z.infer<typeof replySchema>;
export type Comment = z.infer<typeof commentSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type NewComment = z.infer<typeof newCommentSchema>;
export type NewProposal = z.infer<typeof newProposalSchema>;
export type SaveEdits = z.infer<typeof saveEditsSchema>;
export type DocumentStatus = z.infer<typeof documentStatusSchema>;
export type DocumentExport = z.infer<typeof documentExportSchema>;

/** Events sent to the UI and to watch */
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
	/** ID of the comment or proposal the event is about */
	target: z.string().optional(),
	text: z.string().optional(),
	/** For edits, the first of the events that this one replaces */
	since: z.number().optional(),
});
export const eventListSchema = z.object({ events: z.array(serverEventSchema), last: z.number() });
export type ServerEvent = z.infer<typeof serverEventSchema>;
