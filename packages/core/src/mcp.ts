// MCP tools shared by the local hikidashi mcp command and the Worker's /mcp endpoint.
// Do not add tools for approving or rejecting; only the user in a browser can decide proposals.
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { briefStatus } from "./brief.ts";
import { visibleLines } from "./html.ts";
import {
	isSplit,
	locateEdit,
	locateQuote,
	occurrences,
	textAfter,
	textBefore,
	type Located,
} from "./locate.ts";
import { markdownText } from "./markdown.ts";
import { LINES, lineAt, planEdits, type Skipped } from "./plan.ts";
import { BROWSER, UNTITLED } from "./schema.ts";
import type {
	Anchor,
	Asset,
	Comment,
	DocumentDetail,
	DocumentFormat,
	DocumentStatus,
	DocumentSummary,
	Lost,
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
export type PushOptions = {
	/** The version that the caller has merged */
	base: number | undefined;
	/** Whether the push may undo what the user wrote */
	discardUserEdits: boolean;
};
/** Tools that work with local files. Only hikidashi mcp provides them */
export type FileTools = {
	push(path: string, options: PushOptions): Promise<Pushed>;
	/** Uploads an image and decides the name used to reference it from the content */
	image(path: string): Promise<Asset>;
};
/** Tools that take the content directly, for the Worker, which cannot read files */
export type ContentTools = {
	push(
		input: { name: string; format: "html" | "markdown"; content: string },
		options: PushOptions,
	): Promise<Pushed>;
};

const INSTRUCTIONS = `Hikidashi lets a person review HTML and Markdown written by an AI in the browser.
- After you push a document, always give the user the URL that comes back.
- Read the results of the review with get_status. open_comments are the comments that still need a response, and human_edits are the places the user rewrote. Keep what the user wrote.
- Approved proposals (decided_proposals) and the user's edits exist only in the content on the server. Before you change your local copy and push it, read the latest content with read_document and merge the differences yourself. A push that would undo the user's edits is refused.
- Push when you have regenerated the document. To revise text in the existing document, use propose_edits and wait for approval. The user approves or rejects proposals in the browser, and can take back a decision later.
- After you deal with a comment, say briefly what you did with reply_comment.`;

const imagesOf = (assets: Asset[]): string[] =>
	assets.filter((a) => a.type.startsWith("image/")).map((a) => a.ref);

const DEFAULT_LIMIT_CHARS = 50_000;
const documentArg = z.string().describe("ID or URL of the document");

export function documentId(value: string): string {
	return /\/d\/([^/?#]+)/.exec(value)?.[1] ?? value.trim();
}

/** Tool arguments are in snake_case, so return the keys of the API in the same form */
const toSnake = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(toSnake);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, inner]) => [
			key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
			toSnake(inner),
		]),
	);
};
const json = (value: unknown, indent = 1): CallToolResult => ({
	content: [{ type: "text", text: JSON.stringify(toSnake(value), null, indent) }],
});

/**
 * Explains to an AI why a push was refused, with the places it has to put back. where says where the
 * current content is, and again how to send the merged one
 */
export function userEditsMessage(
	currentVersion: number,
	{ edits, images }: Lost,
	where: string,
	again: string,
): string {
	const places = edits.map(({ oldText, newText, ...rest }) => ({
		...rest,
		old_text: oldText,
		new_text: newText,
	}));
	const lost = {
		...(places.length > 0 ? { human_edits: places } : {}),
		...(images.length > 0 ? { images } : {}),
	};
	return [
		`Not pushed, because it would undo what the user changed in the browser. The places are listed below, with their lines in version ${currentVersion}. The user replaced old_text with new_text${images.length > 0 ? ", and images lists the images that the user added or replaced" : ""}.`,
		`Keep what the user wrote: copy these places from ${where}, and then ${again}. To suggest a different wording, use propose_edits after the push. If the user asked you to change some of these places, put back the others first, and then set discard_user_edits to true.`,
		JSON.stringify(lost, null, 1),
	].join("\n");
}

/** Returns failures as text so that the AI can read them and correct its call */
async function attempt(run: () => Promise<unknown>, indent?: number): Promise<CallToolResult> {
	try {
		return json(await run(), indent);
	} catch (error) {
		const text = error instanceof Error ? error.message : String(error);
		return { content: [{ type: "text", text }], isError: true };
	}
}

/** Result of proposing an image. The text of the edit is only what the caller passed in */
const proposed = ({ id, baseVersion, assets }: Proposal) => ({
	id,
	version: baseVersion,
	images: imagesOf(assets),
});

/** A new comment, in the same form as open_comments in get_status */
const commented = ({ id, version, anchor }: Comment) => ({
	id,
	version,
	...(anchor?.quote ? { quote: anchor.quote } : {}),
	...(anchor?.prefix ? { before: anchor.prefix } : {}),
	...(anchor?.suffix ? { after: anchor.suffix } : {}),
});

const strip = (text: string): string => text.replace(/\s+/g, "");
/** The text shown in the UI, without whitespace */
const shownText = (format: DocumentFormat, source: string): string =>
	format === "html" ? strip(visibleLines(source).join("")) : markdownText(source);
/** Counts how many times a quote appears in the text shown in the UI */
function quoteCounter(format: DocumentFormat, source: string): (quote: string) => number {
	const text = shownText(format, source);
	return (quote) => occurrences(text, strip(quote)).length;
}

const ANCHOR_CONTEXT = 32;
const SHOWN_CONTEXT = 20;
const MAX_SHOWN = 10;
/**
 * Finds the one place in the displayed text that a quote refers to. before and after narrow it down
 * when the quote appears several times. Uses the same locateQuote as the UI, so a quote accepted
 * here can also be found there
 */
export function anchorOf(
	format: DocumentFormat,
	source: string,
	{ quote, before = "", after = "" }: { quote: string; before?: string; after?: string },
): Anchor {
	const text = shownText(format, source);
	const plain = { quote, prefix: "", suffix: "" };
	const needle = strip(quote);
	const all = occurrences(text, needle);
	if (all.length === 0) {
		if (locateQuote(text, plain)) return plain;
		throw new Error(
			"The comment was not added, because quote was not found in the document. Read the current content with read_document, and copy the text without tags or markup, such as the # of a heading, the - of a list, or the description of an image. Text that a script displays cannot be quoted. In that case, omit quote and describe the place in body",
		);
	}
	const places = all.filter(
		(at) =>
			text.slice(0, at).endsWith(strip(before)) &&
			text.startsWith(strip(after), at + needle.length),
	);
	const [at, ...others] = places;
	if (at === undefined || others.length > 0) {
		const shown = (at === undefined ? all : places).slice(0, MAX_SHOWN).map((place) => ({
			before: textBefore(text, place, SHOWN_CONTEXT),
			after: textAfter(text, place + needle.length, SHOWN_CONTEXT),
		}));
		const problem =
			at === undefined
				? "No place matches before and after. The text around each match of quote is listed below"
				: `quote appears ${places.length} times in the document. Use a longer quote, or pass the before and after of the right place from the list below`;
		throw new Error(`The comment was not added. ${problem}\n${JSON.stringify(shown, null, 1)}`);
	}
	if (all.length === 1) return plain;
	return {
		quote,
		prefix: textBefore(text, at, ANCHOR_CONTEXT),
		suffix: textAfter(text, at + needle.length, ANCHOR_CONTEXT),
	};
}

/** Keeps a page boundary from splitting a character such as an emoji in half */
export function pageOf(content: string, offset: number, limit: number): Located {
	const start = isSplit(content, offset) ? offset - 1 : offset;
	const end = Math.min(content.length, offset + limit);
	if (!isSplit(content, end)) return { start, end: Math.max(start, end) };
	return { start, end: end - 1 > start ? end - 1 : end + 1 };
}

/**
 * Rejects unknown arguments. If they were ignored, an AI that misspells a name would not notice
 * that its argument had no effect
 */
const args = <T extends z.ZodRawShape>(shape: T) =>
	z.strictObject(shape, {
		error: (issue) =>
			issue.code === "unrecognized_keys"
				? `Unknown argument: ${issue.keys.join(", ")}. Available arguments: ${Object.keys(shape).join(", ") || "none"}`
				: undefined,
	});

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
	// Tools are assumed to be destructive if this is omitted. Every operation only adds data, and
	// past versions remain
	const additive = { destructiveHint: false };

	server.registerTool(
		"list_documents",
		{
			description: "Lists the documents with their numbers of pending proposals and open comments",
			inputSchema: args({}),
			annotations: readOnly,
		},
		() =>
			attempt(async () =>
				(await backend.list()).map((d) => ({
					...d,
					title: d.title || UNTITLED,
					sourceHost: d.sourceHost || BROWSER,
				})),
			),
	);
	server.registerTool(
		"read_document",
		{
			description:
				"Returns the content of a document (the HTML or Markdown source). Only part of a long document is returned. To read on, pass next_offset_chars as offset_chars",
			inputSchema: args({
				document: documentArg,
				version: z.number().int().positive().optional().describe("Defaults to the latest version"),
				offset_chars: z
					.number()
					.int()
					.nonnegative()
					.default(0)
					.describe(
						"Where to start, counted in characters from the beginning, not in lines. To read on, pass the value of next_offset_chars",
					),
				limit_chars: z
					.number()
					.int()
					.positive()
					.max(200_000)
					.default(DEFAULT_LIMIT_CHARS)
					.describe("Maximum number of characters to return"),
			}),
			annotations: readOnly,
		},
		({ document, version, offset_chars: offset, limit_chars: limit }) =>
			attempt(async () => {
				const id = documentId(document);
				const found = await backend.detail(id);
				const read = await backend.version(id, version ?? found.document.latestVersion);
				const { start, end } = pageOf(read.content, offset, limit);
				return {
					id,
					title: found.document.title || UNTITLED,
					format: found.document.format,
					version: read.version,
					length: read.content.length,
					/** Line that contains the first character of content */
					line: lineAt(read.content, start),
					content: read.content.slice(start, end),
					...(end < read.content.length ? { next_offset_chars: end } : {}),
					images: imagesOf(read.assets),
				};
			}),
	);
	server.registerTool(
		"get_status",
		{
			description:
				`Returns the state of the review. Fields with nothing to report are omitted.
- open_comments: comments that still need a response. quote is the text a comment is about, and target is the figure or table. If neither is present, the comment is on the whole document
- human_edits: places the user rewrote after the last push. An entry without text means that an image was replaced
- pending_proposals: proposals waiting for approval
- decided_proposals: proposals approved or rejected after the last push
An author of "user" means that a person wrote it in the browser. line is the line number in the latest version, and is omitted if the text is no longer there. A proposal with stale set to true can no longer be approved, because the text it changes is different now. If you still need the change, propose it again with propose_edits. before and after are the surrounding text, included when the line and the text do not identify a single place.`,
			inputSchema: args({ document: documentArg }),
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
			description: `Proposes changes to parts of the content. The content does not change until the user approves them.
- Copy old_text exactly from the source, including HTML tags and Markdown markup. Keep it short: the words that change, plus just enough around them to match a single place.
- The user approves or rejects each edit separately, so put unrelated changes in separate edits.
- An edit that conflicts with a pending proposal, whether from the user or an AI, is not proposed. Check pending_proposals in get_status first.
- Edits that conflict or whose place cannot be determined are returned in skipped with a reason (code) and how to fix them. The others are proposed. Fix only the skipped edits and call the tool again.`,
			inputSchema: args({
				document: documentArg,
				edits: z
					.array(
						args({
							old_text: z.string().min(1).max(200_000).describe("The text to replace"),
							new_text: z.string().max(200_000).describe("The new text. Leave it empty to delete old_text"),
							reason: z
								.string()
								.max(5000)
								.default("")
								.describe("Reason for the change. It helps the user decide whether to approve"),
							replace_all: z
								.boolean()
								.default(false)
								.describe("Set to true to create a proposal for every match"),
							lines: z
								.string()
								.regex(LINES)
								.optional()
								.describe("Limits the lines to search. Examples: 12 / 12-20 / 3,10-12 / 120-"),
						}),
					)
					.min(1)
					.max(100)
					.describe("The edits to propose. Each one is approved or rejected separately"),
				split: z
					.enum(["word", "cjk", "char"])
					.default("word")
					.describe(
						"Unit in which the browser shows what changed. word compares word by word (character by character in Japanese, Chinese, and Korean) and merges small fragments. char compares every character and never merges. cjk does the same as char, but only for edits that contain Japanese, Chinese, or Korean",
					),
				version: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("The version you read with read_document. If the content has changed since then, nothing is proposed"),
			}),
			annotations: { ...additive, idempotentHint: true },
		},
		({ document, edits, split, version }) =>
			attempt(async () => {
				const id = documentId(document);
				const { document: found, proposals } = await backend.detail(id);
				if (version !== undefined && version !== found.latestVersion) {
					throw new Error(
						`The document is now at version ${found.latestVersion}. Read it again with read_document`,
					);
				}
				const { content } = await backend.version(id, found.latestVersion);
				const pending = proposals.filter((p) => p.status === "pending");
				const { planned, skipped } = planEdits(content, edits, split, pending);
				const created: unknown[] = [];
				for (const { edit, reason, ...rest } of planned) {
					try {
						const made = await backend.propose(id, { edit, assets: [], reason });
						created.push({ id: made.id, ...rest });
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						skipped.push({ index: rest.index, code: "failed", detail });
					}
				}
				const result = { version: found.latestVersion, proposed: created, skipped };
				const isDone = ({ code }: Skipped): boolean =>
					code === "no_change" || code === "already_proposed";
				if (created.length === 0 && !skipped.every(isDone)) {
					throw new Error(JSON.stringify(result, null, 1));
				}
				return result;
			}),
	);
	server.registerTool(
		"add_comment",
		{
			description: "Adds a comment to a document. Use it for questions to the user and points they need to decide",
			inputSchema: args({
				document: documentArg,
				body: z.string().trim().min(1).max(20_000).describe("Text of the comment"),
				quote: z
					.string()
					.max(5000)
					.default("")
					.describe(
						"The passage to comment on. Copy the text as displayed in the browser, long enough to match a single place. If it matches nothing or several places, the call fails. Omit it to comment on the whole document",
					),
				before: z
					.string()
					.max(1000)
					.default("")
					.describe("Text right before quote. Use it to pick the right place when quote appears several times"),
				after: z
					.string()
					.max(1000)
					.default("")
					.describe("Text right after quote. Used in the same way as before"),
			}),
			annotations: additive,
		},
		({ document, body, quote, before, after }) =>
			attempt(async () => {
				const id = documentId(document);
				if (quote.trim() === "")
					return commented(await backend.comment(id, { body, anchor: null }));
				const { document: found } = await backend.detail(id);
				const { content: source } = await backend.version(id, found.latestVersion);
				const anchor = anchorOf(found.format, source, { quote, before, after });
				return commented(await backend.comment(id, { body, anchor }));
			}),
	);
	server.registerTool(
		"reply_comment",
		{
			description: "Replies to a comment. Sending the same text again right after your own reply adds nothing and returns that reply. Only the user can mark a comment as done. Replying to a comment that is done makes it open again",
			inputSchema: args({
				comment_id: z.string().describe("The id in open_comments from get_status"),
				body: z.string().trim().min(1).max(20_000).describe("Text of the reply. Say briefly what you did"),
			}),
			annotations: { ...additive, idempotentHint: true },
		},
		({ comment_id: id, body }) => attempt(() => backend.reply(id, body)),
	);

	const { files, content } = tools;
	const discardArg = z
		.boolean()
		.default(false)
		.describe(
			"Allows the push to undo what the user wrote in the browser. Push without it first. If the push is refused, put back every listed place that the user did not ask you to change. Set this to true only when all the remaining ones are changes the user asked for. They are returned in discarded",
		);
	if (files) {
		server.registerTool(
			"push_file",
			{
				description:
					"Pushes a local HTML or Markdown file, together with the images and CSS it uses, and returns a URL for the review. Pushing the same path again creates a new version at the same URL. warnings lists the images and other files that the browser cannot show",
				inputSchema: args({
					path: z.string().describe("Path of the file to push"),
					base_version: z
						.number()
						.int()
						.positive()
						.optional()
						.describe("After you merge the changes on the server, the number of the version you merged"),
					discard_user_edits: discardArg,
				}),
				annotations: additive,
			},
			({ path, base_version: base, discard_user_edits: discardUserEdits }) =>
				attempt(() => files.push(path, { base, discardUserEdits })),
		);
		server.registerTool(
			"add_image",
			{
				description:
					"Proposes replacing or adding an image. Specify either replaces or insert_after",
				inputSchema: args({
					document: documentArg,
					path: z.string().describe("Path of the image to send"),
					replaces: z
						.string()
						.optional()
						.describe("The image to replace, as named in images from read_document"),
					insert_after: z
						.string()
						.optional()
						.describe("Inserts the image right after this text. It must appear exactly once in the source"),
					alt: z.string().max(1000).default("").describe("Description of the image"),
					reason: z
						.string()
						.max(5000)
						.default("")
						.describe("Reason for the change. It helps the user decide whether to approve"),
				}),
				annotations: additive,
			},
			({ document, path, replaces, insert_after: after, alt, reason }) =>
				attempt(async () => {
					if ((replaces === undefined) === (after === undefined)) {
						throw new Error("Specify either replaces or insert_after, but not both");
					}
					const id = documentId(document);
					const { document: found } = await backend.detail(id);
					const { content: source, assets } = await backend.version(id, found.latestVersion);
					const images = imagesOf(assets);
					if (replaces !== undefined && !images.includes(replaces)) {
						const list = images.length > 0
							? `Images that can be replaced: ${images.join(", ")}`
							: "It has no images that can be replaced";
						throw new Error(`The document has no image named ${replaces}. ${list}`);
					}
					if (after !== undefined) {
						const at = locateEdit(source, { before: after, prefix: "", suffix: "" });
						if ("matches" in at) throw new Error(at.matches === 0 ? "insert_after was not found in the document" : `insert_after appears ${at.matches} times in the document`);
					}
					const image = await files.image(path);
					if (replaces !== undefined) {
						return proposed(
							await backend.propose(id, {
								edit: null,
								assets: [{ ...image, ref: replaces }],
								reason,
							}),
						);
					}
					const before = after ?? "";
					const gap = found.format === "markdown" ? "\n\n" : "\n";
					const markup = imageMarkup(found.format, image.ref, alt);
					return proposed(
						await backend.propose(id, {
							edit: { before, after: `${before}${gap}${markup}`, prefix: "", suffix: "" },
							assets: [image],
							reason,
						}),
					);
				}),
		);
	}
	if (content) {
		server.registerTool(
			"push_document",
			{
				description:
					"Creates a document from the content you pass in, and returns a URL for the review. Using the same name again creates a new version at the same URL, which requires base_version. Local files cannot be sent, so embed images in the content as data URIs. warnings lists the images and other files that the browser cannot show",
				inputSchema: args({
					name: z.string().min(1).max(200).describe("Name of the document, such as report.html"),
					format: z.enum(["html", "markdown"]).describe("Format of content"),
					content: z.string().min(1).describe("The whole document, up to 7.5 MB in UTF-8"),
					base_version: z.number().int().positive().optional()
						.describe(
							"Required when you update a document with the same name: the version you read with read_document, or the version that the previous push_document returned. Omit it for a new document",
						),
					discard_user_edits: discardArg,
				}),
				annotations: additive,
			},
			({ name, format, content: body, base_version: base, discard_user_edits: discardUserEdits }) =>
				attempt(() => content.push({ name, format, content: body }, { base, discardUserEdits })),
		);
	}
	return server;
}
