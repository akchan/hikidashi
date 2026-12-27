import {
	EditError,
	MAX_ITEM_BYTES,
	RETENTION_DAYS,
	USER,
	applyEdits,
	conflictsAmong,
	CONFLICTS,
	findBlobRefs,
	followChanges,
	followEdits,
	isConflicting,
	type Decided,
	type Decisions,
	occurrences,
	locateEdit,
	lostEdits,
	makeEdit,
	mergeEdits,
	narrowed,
	rebaseEdit,
	separateRegions,
	toBase64,
	toLf,
	Trace,
	type Anchor,
	type Asset,
	type Comment,
	type DocumentDetail,
	type DocumentExport,
	type DocumentFormat,
	type DocumentStatus,
	type DocumentSummary,
	type Edit,
	type ErrorCode,
	ImageNames,
	type Lost,
	type Me,
	type NewComment,
	type NewProposal,
	type Proposal,
	type PushRequest,
	type PushResult,
	type Refusal,
	type Reply,
	type SaveEdits,
	type ServerEvent,
	type Step,
	type Version,
	type VersionSummary,
} from "@hikidashi/core";
import { localRefs } from "@hikidashi/core/html";
import { markdownTitle, markdownToHtml } from "@hikidashi/core/markdown";

const DAY = 24 * 60 * 60 * 1000;
/** Events are deleted after 60 days regardless of the document retention setting */
const EVENT_AGE = RETENTION_DAYS * DAY;
/** How long to keep images that no document uses because a push stopped partway */
const ORPHAN_BLOB_AGE = DAY;
const EVENT_PAGE = 500;
/**
 * The browser saves while the user is typing. A save this soon after the previous one replaces the
 * version that the previous one created, so that the history stays short
 */
const SAME_EDIT = 10 * 60 * 1000;
/** How long the result of a request is kept, in case the browser sends the request again */
const REQUEST_AGE = 24 * 60 * 60 * 1000;
/**
 * How many characters of earlier versions to compare when looking for the user's edits that a push
 * would undo. Edits made since the last push are always included
 */
const MAX_TRACED = 20_000_000;
/** Larger embedded images are taken out of the content on push */
const MAX_EMBEDDED = 4096;

const isEmbedded = (ref: string): boolean => ref.startsWith("hikidashi-blob:");

/** What differs between environments (Cloudflare or local Node.js) for storage and notifications */
export type Host = {
	sql: {
		exec<T extends Record<string, string | number | null | ArrayBuffer>>(
			query: string,
			...bindings: Array<string | number | null | ArrayBuffer>
		): { toArray(): T[] };
	};
	/** Must support nesting */
	transactionSync<T>(run: () => T): T;
	/** When to call expire next. null if there is nothing to schedule */
	setAlarm(at: number | null): void | Promise<void>;
	broadcast(message: string): void;
};

export type Result<T> =
	| { ok: true; value: T }
	| { ok: false; status: 404 | 409 | 422; code: ErrorCode; error: string };
const done = <T>(value: T): Result<T> => ({ ok: true, value });
const failed = (status: 404 | 409 | 422, code: ErrorCode, error: string): Result<never> => ({
	ok: false,
	status,
	code,
	error,
});
const NO_PROPOSAL = failed(404, "no_proposal", "The proposal was not found");
const NO_DOCUMENT = failed(404, "no_document", "The document was not found");
const notLocated = (status: 409 | 422, index: number, matches: number): Result<never> =>
	failed(
		status,
		matches === 0 ? "target_not_found" : "target_ambiguous",
		new EditError(index, matches).message,
	);
const CANNOT_UNDO = failed(
	409,
	"cannot_undo",
	"This part of the document has changed since the approval, so the approval cannot be undone. Edit the document instead",
);

type DocumentRow = {
	id: string;
	title: string;
	format: DocumentFormat;
	source_host: string;
	source_path: string;
	latest_version: number;
	created_at: number;
	updated_at: number;
	read_at: number;
	archived: number;
	pending: number;
	open: number;
	unread: number;
};
type VersionRow = {
	version: number;
	kind: VersionSummary["kind"];
	actor: string;
	created_at: number;
	edits: string;
};
type CommentRow = {
	id: string;
	document_id: string;
	version: number;
	anchor: string | null;
	body: string;
	author: string;
	mine: number;
	created_at: number;
	resolved_at: number | null;
};
type ReplyRow = {
	id: string;
	comment_id: string;
	body: string;
	author: string;
	mine: number;
	created_at: number;
};
type ProposalRow = {
	id: string;
	document_id: string;
	base_version: number;
	edit: string | null;
	assets: string;
	reason: string;
	author: string;
	mine: number;
	created_at: number;
	status: Proposal["status"];
	decided_at: number | null;
	result_version: number | null;
};

const SELECT_DOCUMENTS = `SELECT d.*,
	(SELECT COUNT(*) FROM proposals p WHERE p.document_id = d.id AND p.status = 'pending') AS pending,
	(SELECT COUNT(*) FROM comments c WHERE c.document_id = d.id AND c.resolved_at IS NULL) AS open,
	(SELECT COUNT(*) FROM proposals p WHERE p.document_id = d.id AND p.mine = 0 AND p.created_at > d.read_at)
	+ (SELECT COUNT(*) FROM comments c WHERE c.document_id = d.id AND c.mine = 0 AND c.created_at > d.read_at)
	+ (SELECT COUNT(*) FROM replies r JOIN comments c ON c.id = r.comment_id
		WHERE c.document_id = d.id AND r.mine = 0 AND r.created_at > d.read_at) AS unread
	FROM documents d`;

const toSummary = (row: DocumentRow, retention: number | null): DocumentSummary => ({
	id: row.id,
	title: row.title,
	format: row.format,
	sourceHost: row.source_host,
	sourcePath: row.source_path,
	latestVersion: row.latest_version,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
	expiresAt: retention === null ? null : row.updated_at + retention,
	archived: row.archived === 1,
	pendingProposals: row.pending,
	openComments: row.open,
	unread: row.unread,
});
// Columns stored as JSON were validated before they were saved
const parseJson = <T>(value: string): T => JSON.parse(value) as T;
const toVersion = (row: VersionRow): VersionSummary => ({
	version: row.version,
	kind: row.kind,
	actor: row.actor,
	createdAt: row.created_at,
	edits: parseJson<Edit[]>(row.edits),
});
const toReply = (row: ReplyRow): Reply => ({
	id: row.id,
	body: row.body,
	author: row.author,
	mine: row.mine === 1,
	createdAt: row.created_at,
});
const toProposal = (row: ProposalRow): Proposal => ({
	id: row.id,
	documentId: row.document_id,
	baseVersion: row.base_version,
	edit: row.edit === null ? null : parseJson<Edit>(row.edit),
	assets: parseJson<Asset[]>(row.assets),
	reason: row.reason,
	author: row.author,
	mine: row.mine === 1,
	createdAt: row.created_at,
	status: row.status,
	decidedAt: row.decided_at,
	resultVersion: row.result_version,
});

/**
 * Name recorded in the history. The user's email address is never recorded, so that it is not
 * passed to an AI
 */
const authorOf = (me: Me): string => (me.kind === "browser" ? USER : me.name);
const isMine = (me: Me): boolean => me.kind === "browser";
const excerpt = (text: string): string => (text.length > 200 ? `${text.slice(0, 200)}…` : text);
const shortId = (prefix: string): string => `${prefix}${randomName(10)}`;

function randomName(length: number): string {
	const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
	const bytes = crypto.getRandomValues(new Uint8Array(length));
	return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function newId(sourcePath: string): string {
	// 130 bits, so that a document's URL cannot be used to guess the URLs of others
	const random = randomName(26);
	const name = (sourcePath.split(/[\\/]/).at(-1) ?? "")
		.replace(/\.[^.]*$/, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/, "");
	return name ? `${random}-${name}` : random;
}

/** Source of documents created in the browser. A push always has a host name */
const NO_HOST = "";

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS documents (
		id TEXT PRIMARY KEY,
		source_host TEXT NOT NULL,
		source_path TEXT NOT NULL,
		title TEXT NOT NULL,
		format TEXT NOT NULL,
		latest_version INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		read_at INTEGER NOT NULL DEFAULT 0,
		archived INTEGER NOT NULL DEFAULT 0,
		UNIQUE (source_host, source_path)
	);
	CREATE TABLE IF NOT EXISTS versions (
		document_id TEXT NOT NULL,
		version INTEGER NOT NULL,
		content TEXT NOT NULL,
		kind TEXT NOT NULL,
		edits TEXT NOT NULL,
		actor TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (document_id, version)
	);
	CREATE TABLE IF NOT EXISTS version_assets (
		document_id TEXT NOT NULL,
		version INTEGER NOT NULL,
		ref TEXT NOT NULL,
		hash TEXT NOT NULL,
		type TEXT NOT NULL,
		PRIMARY KEY (document_id, version, ref)
	);
	CREATE INDEX IF NOT EXISTS version_assets_hash ON version_assets (hash);
	CREATE TABLE IF NOT EXISTS blobs (
		hash TEXT PRIMARY KEY,
		data BLOB NOT NULL,
		created_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS comments (
		id TEXT PRIMARY KEY,
		document_id TEXT NOT NULL,
		version INTEGER NOT NULL,
		anchor TEXT,
		body TEXT NOT NULL,
		author TEXT NOT NULL,
		mine INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		resolved_at INTEGER
	);
	CREATE INDEX IF NOT EXISTS comments_document ON comments (document_id);
	CREATE TABLE IF NOT EXISTS replies (
		id TEXT PRIMARY KEY,
		comment_id TEXT NOT NULL,
		body TEXT NOT NULL,
		author TEXT NOT NULL,
		mine INTEGER NOT NULL,
		created_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS replies_comment ON replies (comment_id);
	CREATE TABLE IF NOT EXISTS proposals (
		id TEXT PRIMARY KEY,
		document_id TEXT NOT NULL,
		base_version INTEGER NOT NULL,
		edit TEXT,
		assets TEXT NOT NULL,
		reason TEXT NOT NULL,
		author TEXT NOT NULL,
		mine INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		status TEXT NOT NULL,
		decided_at INTEGER,
		result_version INTEGER
	);
	CREATE INDEX IF NOT EXISTS proposals_document ON proposals (document_id);
	CREATE TABLE IF NOT EXISTS proposal_assets (
		proposal_id TEXT NOT NULL,
		hash TEXT NOT NULL,
		PRIMARY KEY (proposal_id, hash)
	);
	CREATE TABLE IF NOT EXISTS events (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		document_id TEXT NOT NULL,
		at INTEGER NOT NULL,
		data TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS requests (
		id TEXT PRIMARY KEY,
		document_id TEXT NOT NULL,
		at INTEGER NOT NULL,
		result TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY);
`;

/** Changes to data stored by earlier versions. Each one runs once */
const MIGRATIONS: Record<string, string[]> = {
	// Names were stored in Japanese. The UI now shows them in the language of the browser
	names: [
		...[
			"versions SET actor",
			"comments SET author",
			"replies SET author",
			"proposals SET author",
		].map((target) => `UPDATE ${target} = '${USER}' WHERE ${target.split(" ").at(-1)} = '自分'`),
		`UPDATE events SET data = replace(data, '"actor":"自分"', '"actor":"${USER}"')`,
		"UPDATE documents SET title = '' WHERE source_host = 'ブラウザで作成' AND title = '無題'",
		`UPDATE documents SET source_host = '${NO_HOST}' WHERE source_host = 'ブラウザで作成'`,
	],
	// Whether the version was given to a program, which may refer to it later
	seen: [
		"ALTER TABLE versions ADD COLUMN seen INTEGER NOT NULL DEFAULT 0",
		"UPDATE versions SET seen = 1",
	],
};

/**
 * For a proposal whose target was changed. If the same words also appear elsewhere, keeps the
 * proposal from moving there
 */
const lostIn = (old: string, edit: Edit): Edit | undefined => {
	const wasFound = !("matches" in locateEdit(old, edit));
	return wasFound && occurrences(old, edit.before).length > 1 ? { ...edit, lost: true } : undefined;
};

/**
 * Stores and operates on documents, versions, comments, and proposals. The same code runs in every
 * environment
 */
export class Documents {
	readonly #host: Host;
	readonly #sql: Host["sql"];
	/** Time in milliseconds from the last update until a document is deleted. null means never */
	readonly #retention: number | null;

	constructor(host: Host, retentionDays: number | null) {
		this.#host = host;
		this.#sql = host.sql;
		this.#retention = retentionDays === null ? null : retentionDays * DAY;
		for (const statement of SCHEMA.split(";")) {
			if (statement.trim()) this.#sql.exec(statement);
		}
		for (const [name, statements] of Object.entries(MIGRATIONS)) {
			if (this.#sql.exec("SELECT 1 FROM migrations WHERE name = ?", name).toArray().length > 0)
				continue;
			host.transactionSync(() => {
				for (const statement of statements) this.#sql.exec(statement);
				this.#sql.exec("INSERT INTO migrations (name) VALUES (?)", name);
			});
		}
	}

	list(): DocumentSummary[] {
		return this.#sql
			.exec<DocumentRow>(`${SELECT_DOCUMENTS} ORDER BY d.updated_at DESC, d.id`)
			.toArray()
			.map((row) => toSummary(row, this.#retention));
	}

	detail(id: string, me?: Me): DocumentDetail | null {
		const row = this.#find(id);
		if (!row) return null;
		this.#markSeen(id, row.latest_version, me);
		return {
			document: toSummary(row, this.#retention),
			versions: this.#versions(id),
			comments: this.#comments("document_id = ?", id),
			proposals: this.#sql
				.exec<ProposalRow>(
					"SELECT * FROM proposals WHERE document_id = ? ORDER BY created_at, rowid",
					id,
				)
				.toArray()
				.map(toProposal),
		};
	}

	status(id: string, me?: Me): DocumentStatus | null {
		const detail = this.detail(id, me);
		if (!detail) return null;
		const pushed = detail.versions.find((v) => v.kind === "push");
		const since = pushed?.createdAt ?? 0;
		return {
			document: detail.document,
			lastPushedVersion: pushed?.version ?? 0,
			humanEdits: detail.versions
				.filter((v) => v.kind === "edit" && v.version > (pushed?.version ?? 0))
				.filter((v) => v.edits.length > 0 || !this.#isUnchanged(id, v.version))
				.map((v) => ({ version: v.version, at: v.createdAt, edits: v.edits }))
				.reverse(),
			openComments: detail.comments.filter((c) => c.resolvedAt === null),
			pendingProposals: detail.proposals.filter((p) => p.status === "pending"),
			decidedProposals: detail.proposals.filter((p) => (p.decidedAt ?? -1) >= since),
		};
	}

	/** Exports the document with its full history */
	history(id: string): Omit<DocumentExport, "contents"> | null {
		const detail = this.detail(id);
		return detail && { ...detail, exportedAt: Date.now() };
	}

	/**
	 * Keeps a version that a program has seen. It may push a new version based on this one, or read
	 * it again
	 */
	#markSeen(id: string, version: number, me: Me | undefined): void {
		if (!me || isMine(me)) return;
		this.#sql.exec(
			"UPDATE versions SET seen = 1 WHERE document_id = ? AND version = ? AND seen = 0",
			id,
			version,
		);
	}

	/** The number of the version before this one. Some numbers are missing (see #mergeInto) */
	#previous(id: string, version: number): number | undefined {
		const [row] = this.#sql
			.exec<{ version: number | null }>(
				"SELECT MAX(version) AS version FROM versions WHERE document_id = ? AND version < ?",
				id,
				version,
			)
			.toArray();
		return row?.version ?? undefined;
	}

	/** Whether the user changed everything back, so that the version is the same as the one before it */
	#isUnchanged(id: string, version: number): boolean {
		const number = this.#previous(id, version);
		const previous = number === undefined ? null : this.version(id, number);
		const now = this.version(id, version);
		if (!previous || !now || previous.content !== now.content) return false;
		const used = this.#usedRefs(now);
		const hashes = new Map(previous.assets.map((a) => [a.ref, a.hash]));
		// An image that was added and removed again stays in the list
		return now.assets.every(({ ref, hash }) =>
			hashes.has(ref) ? hashes.get(ref) === hash : !used.has(ref),
		);
	}

	version(id: string, version: number, me?: Me): Version | null {
		this.#markSeen(id, version, me);
		const [row] = this.#sql
			.exec<VersionRow & { content: string }>(
				"SELECT * FROM versions WHERE document_id = ? AND version = ?",
				id,
				version,
			)
			.toArray();
		if (!row) return null;
		if (row.content.includes("\r") && this.#find(id)?.format === "markdown") {
			this.#convertToLf(id);
			row.content = toLf(row.content);
		}
		return {
			documentId: id,
			...toVersion(row),
			content: row.content,
			assets: this.#assets(id, version),
		};
	}

	/** Converts a Markdown document stored before push started converting line breaks */
	#convertToLf(id: string): void {
		this.#host.transactionSync(() => {
			const pending = this.#openEdits(id).map(({ id: key, edit }) => {
				const [before, after] = [toLf(edit.before), toLf(edit.after)];
				const [prefix, suffix] = [toLf(edit.prefix), toLf(edit.suffix)];
				// The recorded position no longer applies, so rely on the surrounding text
				const { at: _at, ...rest } = edit;
				return { id: key, edit: { ...rest, before, after, prefix, suffix } };
			});
			this.#sql.exec(
				"UPDATE versions SET content = replace(replace(content, char(13, 10), char(10)), char(13), char(10)) WHERE document_id = ?",
				id,
			);
			this.#moveProposals(pending, (edit) => edit);
		});
	}

	/** Updates the positions of proposals. Leaves those that cannot be found unchanged */
	#moveProposals(
		proposals: Array<{ id: string; edit: Edit }>,
		move: (edit: Edit, id: string) => Edit | undefined,
	): void {
		for (const { id, edit } of proposals) {
			const moved = move(edit, id);
			if (!moved) continue;
			this.#sql.exec("UPDATE proposals SET edit = ? WHERE id = ?", JSON.stringify(moved), id);
		}
	}

	missingBlobs(hashes: string[]): string[] {
		return [...new Set(hashes)].filter((hash) => !this.#hasBlob(hash));
	}

	async putBlob(hash: string, data: ArrayBuffer): Promise<void> {
		this.#sql.exec(
			"INSERT OR IGNORE INTO blobs (hash, data, created_at) VALUES (?, ?, ?)",
			hash,
			data,
			Date.now(),
		);
		await this.#schedule();
	}

	blob(hash: string): ArrayBuffer | null {
		const [row] = this.#sql
			.exec<{ data: ArrayBuffer }>("SELECT data FROM blobs WHERE hash = ?", hash)
			.toArray();
		return row?.data ?? null;
	}

	/**
	 * Saves the content and the list of images it references. The image data must be sent with
	 * putBlob beforehand.
	 */
	async push(
		request: PushRequest,
		me: Me,
	): Promise<
		| { ok: true; result: PushResult }
		| { ok: false; refusal: Refusal }
		| { ok: false; missing: string[] }
	> {
		const missing = this.missingBlobs(request.assets.map((a) => a.hash));
		if (missing.length > 0) return { ok: false, missing };

		const now = Date.now();
		// The Markdown editor works with LF only
		if (request.format === "markdown") request = { ...request, content: toLf(request.content) };
		const [existing] = this.#sql
			.exec<{ id: string }>(
				"SELECT id FROM documents WHERE source_host = ? AND source_path = ?",
				request.sourceHost,
				request.sourcePath,
			)
			.toArray();
		const row = existing && this.#find(existing.id);

		if (row) {
			const id = row.id;
			const latest = row.latest_version;
			const current = this.version(id, latest);
			const unchanged =
				current?.content === request.content &&
				row.format === request.format &&
				sameAssets(current.assets, request.assets);
			// If the content is identical, overwriting loses nothing even if the last seen version
			// differs
			if (!unchanged && request.baseVersion !== latest) {
				const currentContent = current?.content ?? "";
				this.#markSeen(id, latest, me);
				return {
					ok: false,
					refusal: { error: "conflict", id, currentVersion: latest, currentContent },
				};
			}
			const lost = unchanged || !current ? undefined : this.#lostIn(current, request);
			if (lost && !request.discardUserEdits) {
				this.#markSeen(id, latest, me);
				return { ok: false, refusal: { error: "user_edits", id, currentVersion: latest, ...lost } };
			}
			const version = unchanged ? latest : latest + 1;
			if (unchanged) this.#markSeen(id, latest, me);
			this.#host.transactionSync(() => {
				if (!unchanged) {
					this.#insertVersion(id, version, "push", [], request, me, now);
					const open = this.#openEdits(id);
					if (open.length > 0) {
						const old = current?.content ?? "";
						const follow = followChanges(old, request.content);
						this.#moveProposals(open, (edit) => follow(edit) ?? lostIn(old, edit));
					}
				}
				this.#sql.exec(
					"UPDATE documents SET title = ?, format = ?, archived = 0, updated_at = ? WHERE id = ?",
					request.title,
					request.format,
					now,
					id,
				);
			});
			await this.#schedule();
			this.#notify(id, unchanged ? "changed" : "pushed", me, { text: `version ${version}` });
			const discarded = lost ? { discarded: lost } : {};
			return { ok: true, result: { id, version, created: false, unchanged, ...discarded } };
		}

		const id = newId(request.sourcePath);
		this.#host.transactionSync(() => {
			this.#sql.exec(
				"INSERT INTO documents (id, source_host, source_path, title, format, latest_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
				id,
				request.sourceHost,
				request.sourcePath,
				request.title,
				request.format,
				now,
				now,
			);
			this.#insertVersion(id, 1, "push", [], request, me, now);
		});
		await this.#schedule();
		this.#notify(id, "pushed", me, { text: "version 1" });
		return { ok: true, result: { id, version: 1, created: true, unchanged: false } };
	}

	/** What the user wrote or deleted in the browser that a push would undo */
	#lostIn(current: Version, { content, assets }: PushRequest): Lost | undefined {
		const id = current.documentId;
		const users = this.#sql
			.exec<{ version: number }>(
				`SELECT version FROM versions WHERE document_id = ? AND kind = 'edit' UNION
				SELECT result_version FROM proposals
				WHERE document_id = ? AND status = 'approved' AND mine = 1 AND result_version IS NOT NULL
				ORDER BY version`,
				id,
				id,
			)
			.toArray()
			.map((row) => row.version);
		const [pushed] = this.#sql
			.exec<{ version: number | null }>(
				"SELECT MAX(version) AS version FROM versions WHERE document_id = ? AND kind = 'push'",
				id,
			)
			.toArray();
		const reach = Math.floor(MAX_TRACED / Math.max(1, current.content.length));
		// Count the versions that exist, because some numbers are missing (see #mergeInto)
		const [traced] = this.#sql
			.exec<{ version: number | null }>(
				`SELECT MIN(version) AS version FROM
				(SELECT version FROM versions WHERE document_id = ? ORDER BY version DESC LIMIT ?)`,
				id,
				reach + 1,
			)
			.toArray();
		const oldest = Math.min(traced?.version ?? 0, (pushed?.version ?? 0) + 1);
		const first = users.find((version) => version >= oldest);
		const start = first === undefined ? undefined : this.#previous(id, first);
		const before = start === undefined ? null : this.version(id, start);
		if (first === undefined || !before) return undefined;

		/** The hash of each image that the user added or replaced, by reference */
		const images = new Map<string, string>();
		/** The hashes that each reference has had */
		const past = new Map<string, Set<string>>();
		const names = new ImageNames();
		const small = new Map<string, { uri: string; base64: string }>();
		let last = before;
		let restore = (text: string): string => text;
		const learn = (step: Pick<Version, "assets">, isPush: boolean): void => {
			names.next(step.assets, isPush);
			for (const { ref, hash } of step.assets)
				past.set(ref, (past.get(ref) ?? new Set()).add(hash));
		};
		learn(before, true);
		const steps = function* (this: Documents): Generator<Step> {
			for (const v of this.#numbers(id, first)) {
				const step = v === current.version ? current : this.version(id, v);
				if (!step) return;
				learn(step, step.kind === "push");
				if (users.includes(v)) {
					for (const { ref, hash, type } of step.assets) {
						if (last.assets.some((a) => a.ref === ref && a.hash === hash)) continue;
						images.set(ref, hash);
						const base64 = this.#smallImage(hash);
						if (base64 === undefined) continue;
						const uri = `data:${type};base64,${base64}`;
						small.set(hash, { uri, base64 });
						names.addInline(uri, hash);
					}
				} else if (step.kind === "push") {
					// A push can rename an image. The name of an embedded one is made from its content
					const added = step.assets.filter((a) => !last.assets.some((b) => b.ref === a.ref));
					for (const { ref, hash } of added)
						if ([...images.values()].includes(hash)) images.set(ref, hash);
				}
				last = step;
				if (step === current) restore = names.restorer(current.content);
				yield {
					version: v,
					content: names.rename(step.content),
					edits: step.edits.map((e) => ({
						...e,
						before: names.rename(e.before),
						after: names.rename(e.after),
						prefix: names.rename(e.prefix),
						suffix: names.rename(e.suffix),
					})),
				};
			}
		}.call(this);
		const renamed = names.rename(before.content);
		const next = (): string => {
			names.next(assets, true);
			return names.rename(content);
		};
		const edits = lostEdits(renamed, steps, new Set(users), next).map((edit) => ({
			...edit,
			oldText: restore(edit.oldText),
			newText: restore(edit.newText),
		}));

		const files = current.assets.filter(
			({ ref, hash }) => !isEmbedded(ref) && images.get(ref) === hash,
		);
		const used = files.length === 0 ? undefined : this.#usedRefs(current);
		const lost = files.filter(({ ref, hash }) => {
			const now = assets.find((a) => a.ref === ref)?.hash;
			if (!used?.has(ref) || now === hash) return false;
			// The old image is back, even if the user's image is also used in another place
			if (now !== undefined && past.get(ref)?.has(now)) return true;
			// Renamed, or small enough to stay embedded in the content
			const base64 = small.get(hash)?.base64;
			const isInline = base64 !== undefined && content.includes(base64);
			return !assets.some((a) => a.hash === hash) && !isInline;
		});
		// The same embedded image can be in several places
		const usesIn = (version: Pick<Version, "content" | "assets">, hash: string): number => {
			const base64 = small.get(hash)?.base64;
			return [
				...version.assets.filter((a) => a.hash === hash && isEmbedded(a.ref)).map((a) => a.ref),
				...(base64 === undefined ? [] : [base64]),
			].reduce((sum, text) => sum + occurrences(version.content, text).length, 0);
		};
		const embedded = [...new Set(images.values())].flatMap((hash) => {
			const uses = usesIn(current, hash);
			if (uses === 0 || usesIn({ content, assets }, hash) >= uses) return [];
			if (assets.some((a) => a.hash === hash && !isEmbedded(a.ref))) return [];
			const asset = current.assets.find((a) => a.hash === hash && isEmbedded(a.ref));
			return [asset?.ref ?? small.get(hash)?.uri ?? ""];
		});
		if (edits.length + lost.length + embedded.length === 0) return undefined;
		return { edits, images: [...lost.map(({ ref }) => ref), ...embedded] };
	}

	/** The images that the content shows, by the names that assets have */
	#usedRefs({ documentId, content }: Version): Set<string> {
		const isMarkdown = this.#find(documentId)?.format === "markdown";
		const refs = new Set(localRefs(isMarkdown ? markdownToHtml(content) : content));
		findBlobRefs(content, (ref) => {
			refs.add(ref);
			return undefined;
		});
		return refs;
	}

	#smallImage(hash: string): string | undefined {
		const data = this.blob(hash);
		if (!data || data.byteLength > MAX_EMBEDDED) return undefined;
		return toBase64(new Uint8Array(data));
	}

	/** Creates an empty Markdown document from the browser */
	async create(me: Me): Promise<{ id: string }> {
		const id = newId("document.md");
		const now = Date.now();
		this.#host.transactionSync(() => {
			this.#sql.exec(
				"INSERT INTO documents (id, source_host, source_path, title, format, latest_version, created_at, updated_at) VALUES (?, ?, ?, '', 'markdown', 1, ?, ?)",
				id,
				NO_HOST,
				`${id}.md`,
				now,
				now,
			);
			this.#insertVersion(id, 1, "create", [], { content: "", assets: [] }, me, now);
		});
		await this.#schedule();
		this.#notify(id, "created", me);
		return { id };
	}

	async comment(id: string, input: NewComment, me: Me): Promise<Result<Comment>> {
		const row = this.#find(id);
		if (!row) return NO_DOCUMENT;
		const commentId = shortId("c");
		this.#sql.exec(
			"INSERT INTO comments (id, document_id, version, anchor, body, author, mine, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			commentId,
			id,
			row.latest_version,
			input.anchor && JSON.stringify(input.anchor),
			input.body,
			authorOf(me),
			isMine(me) ? 1 : 0,
			Date.now(),
		);
		await this.#touch(id);
		this.#notify(id, "commented", me, { target: commentId, text: excerpt(input.body) });
		return this.#comment(commentId);
	}

	async reply(commentId: string, body: string, me: Me): Promise<Result<Reply>> {
		const found = this.#comment(commentId);
		if (!found.ok) return found;
		// An AI that did not receive the response sends the same reply again. A reply to a resolved
		// comment is always new, because it makes the comment open again
		const last = found.value.resolvedAt === null ? found.value.replies.at(-1) : undefined;
		if (last?.body === body && last.author === authorOf(me) && last.mine === isMine(me))
			return done(last);
		const row: ReplyRow = {
			id: shortId("r"),
			comment_id: commentId,
			body,
			author: authorOf(me),
			mine: isMine(me) ? 1 : 0,
			created_at: Date.now(),
		};
		this.#sql.exec(
			"INSERT INTO replies (id, comment_id, body, author, mine, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			row.id,
			row.comment_id,
			row.body,
			row.author,
			row.mine,
			row.created_at,
		);
		// A reply to a resolved comment would go unnoticed, so make the comment open again
		this.#sql.exec("UPDATE comments SET resolved_at = NULL WHERE id = ?", commentId);
		await this.#touch(found.value.documentId);
		this.#notify(found.value.documentId, "replied", me, { target: commentId, text: excerpt(body) });
		return done(toReply(row));
	}

	async resolve(commentId: string, resolved: boolean, me: Me): Promise<Result<Comment>> {
		const found = this.#comment(commentId);
		if (!found.ok) return found;
		this.#sql.exec(
			"UPDATE comments SET resolved_at = ? WHERE id = ?",
			resolved ? Date.now() : null,
			commentId,
		);
		await this.#touch(found.value.documentId);
		this.#notify(found.value.documentId, resolved ? "resolved" : "reopened", me, {
			target: commentId,
			text: excerpt(found.value.body),
		});
		return this.#comment(commentId);
	}

	async propose(id: string, input: NewProposal, me: Me): Promise<Result<Proposal>> {
		const row = this.#find(id);
		const current = row && this.version(id, row.latest_version);
		if (!current) return NO_DOCUMENT;
		if (this.missingBlobs(input.assets.map((a) => a.hash)).length > 0) {
			return failed(422, "missing_files", "Some images have not been uploaded");
		}
		let edit: Edit | null = null;
		if (input.edit) {
			if (row?.format === "markdown") input.edit.after = toLf(input.edit.after);
			const at = locateEdit(current.content, input.edit);
			if ("matches" in at) {
				return notLocated(422, 0, at.matches);
			}
			if (input.edit.before === input.edit.after)
				return failed(422, "same_text", "The text before and after the change is the same");
			// Record the position and surrounding text so that the target can still be found after the
			// content changes
			edit = makeEdit(current.content, at.start, at.end, input.edit.after);
			if (input.edit.split) edit.split = input.edit.split;
		}
		// The user can propose alternatives, because they are the one who chooses between them
		if (me.kind !== "browser") {
			const rival = this.#pending(id).find((p) =>
				isConflicting(current.content, { edit, assets: input.assets }, p),
			);
			if (rival)
				return failed(409, "proposal_conflict", `${CONFLICTS} (${rival.id} by ${rival.author})`);
		}
		const proposalId = shortId("p");
		this.#host.transactionSync(() => {
			this.#sql.exec(
				"INSERT INTO proposals (id, document_id, base_version, edit, assets, reason, author, mine, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')",
				proposalId,
				id,
				current.version,
				edit && JSON.stringify(edit),
				JSON.stringify(input.assets),
				input.reason,
				authorOf(me),
				isMine(me) ? 1 : 0,
				Date.now(),
			);
			for (const asset of input.assets) {
				this.#sql.exec(
					"INSERT OR IGNORE INTO proposal_assets (proposal_id, hash) VALUES (?, ?)",
					proposalId,
					asset.hash,
				);
			}
		});
		await this.#touch(id);
		this.#notify(id, "proposed", me, { target: proposalId, text: excerpt(input.reason) });
		return this.#proposal(proposalId);
	}

	/**
	 * Turns the user's edits into one proposal per changed part. Creates nothing if any of the
	 * targets cannot be found
	 */
	async suggest(id: string, input: SaveEdits, me: Me): Promise<Result<Proposal[]>> {
		const answered = this.#answered<Proposal[]>(id, input);
		if (answered) return done(answered);
		const row = this.#find(id);
		const current = row && this.version(id, row.latest_version);
		if (!current) return NO_DOCUMENT;
		if (this.missingBlobs(input.assets.map((a) => a.hash)).length > 0) {
			return failed(422, "missing_files", "Some images have not been uploaded");
		}
		const edits: Edit[] = [];
		for (const [index, edit] of input.edits.entries()) {
			const at = locateEdit(current.content, edit);
			if ("matches" in at) return notLocated(409, index, at.matches);
			for (const { start, end, from, to } of separateRegions(edit.before, edit.after)) {
				const after = edit.after.slice(from, to);
				edits.push(makeEdit(current.content, at.start + start, at.start + end, after));
			}
		}
		const isInserted = (asset: Asset): boolean => edits.some((e) => e.after.includes(asset.ref));
		const inputs = [
			...edits.map((edit) => ({
				edit,
				assets: input.assets.filter((a) => edit.after.includes(a.ref)),
			})),
			...input.assets.filter((a) => !isInserted(a)).map((a) => ({ edit: null, assets: [a] })),
		];
		// The user may already have decided on some of them
		const decided = this.#withdraw(id, input.replaces ?? []);
		const proposals: Proposal[] = [];
		for (const one of inputs) {
			const same = decided.findIndex(
				({ edit, assets }) =>
					edit?.before === one.edit?.before &&
					edit?.after === one.edit?.after &&
					sameAssets(assets, one.assets),
			);
			if (same !== -1) {
				decided.splice(same, 1);
				continue;
			}
			const made = await this.propose(id, { ...one, reason: "" }, me);
			if (!made.ok) return made;
			proposals.push(made.value);
		}
		this.#remember(id, input, proposals);
		return done(proposals);
	}

	/** Approves or rejects a proposal. The caller must check that the request came from a browser */
	async decide(
		proposalId: string,
		decision: "approved" | "rejected",
		me: Me,
	): Promise<Result<Proposal>> {
		const found = this.#proposal(proposalId);
		if (!found.ok) return found;
		const proposal = found.value;
		if (proposal.status !== "pending")
			return failed(409, "already_decided", "This proposal has already been approved or rejected");
		const decided = this.#host.transactionSync(() => this.#decide(proposal, decision, me));
		if (!decided.ok) return decided;
		await this.#touch(proposal.documentId);
		this.#notifyProposal(proposal, decision, me);
		return this.#proposal(proposalId);
	}

	/**
	 * Approves, rejects, or takes back the decisions on several proposals of a document. Leaves out
	 * those for which this is not possible, and proposals that conflict with each other, because the
	 * user has to choose one of them. The caller must check that the request came from a browser
	 */
	async decideAll(id: string, { ids, decision }: Decisions, me: Me): Promise<Result<Decided>> {
		const row = this.#find(id);
		const current = row && this.version(id, row.latest_version);
		if (!current) return NO_DOCUMENT;
		const proposals = [...new Set(ids)].flatMap((key) => {
			const found = this.#proposal(key);
			return found.ok && found.value.documentId === id ? [found.value] : [];
		});
		if (proposals.length < new Set(ids).size) return NO_PROPOSAL;
		// The last approval is the easiest one to take back
		if (decision === "pending")
			proposals.sort((a, b) => (b.resultVersion ?? 0) - (a.resultVersion ?? 0));
		const isOpen = (p: Proposal): boolean => p.status === "pending";
		const conflicts =
			decision === "approved"
				? conflictsAmong(current.content, proposals.filter(isOpen))
				: new Set<string>();
		const changed: Proposal[] = [];
		const skipped: string[] = [];
		this.#host.transactionSync(() => {
			for (const { id: key } of proposals) {
				// Approving one proposal moves the others
				const found = this.#proposal(key);
				if (!found.ok) continue;
				const { value: proposal } = found;
				// Decided in the meantime, for example in another tab
				if (isOpen(proposal) === (decision === "pending")) continue;
				if (conflicts.has(key)) {
					skipped.push(key);
					continue;
				}
				const result =
					decision === "pending"
						? this.#reopen(proposal, me)
						: this.#decide(proposal, decision, me);
				if (result.ok) changed.push(proposal);
				else skipped.push(key);
			}
		});
		if (changed.length > 0) await this.#touch(id);
		for (const proposal of changed)
			this.#notifyProposal(proposal, decision === "pending" ? "reopened" : decision, me);
		return done({ done: changed.map((p) => p.id), skipped });
	}

	#notifyProposal(
		{ id, documentId, edit, reason }: Proposal,
		type: "approved" | "rejected" | "reopened",
		me: Me,
	): void {
		this.#notify(documentId, type, me, { target: id, text: excerpt(edit?.after ?? reason) });
	}

	/**
	 * Runs inside a transaction, so that a new version never exists while its proposal is still
	 * pending. Changes nothing if it fails
	 */
	#decide(proposal: Proposal, decision: "approved" | "rejected", me: Me): Result<null> {
		let version: number | null = null;
		if (decision === "approved") {
			const edits = proposal.edit ? [proposal.edit] : [];
			// Of the insertions at the same position, the newest one comes first, as shown in the UI
			const newer = this.#newerThan(proposal.id);
			const saved = this.#revise(proposal.documentId, "proposal", edits, proposal.assets, me, {
				first: newer,
			});
			if (!saved.ok) return saved;
			version = saved.value;
		}
		this.#sql.exec(
			"UPDATE proposals SET status = ?, decided_at = ?, result_version = ? WHERE id = ?",
			decision,
			Date.now(),
			version,
			proposal.id,
		);
		return done(null);
	}

	/**
	 * Makes a decided proposal pending again. If it was approved, its change is also taken back out of
	 * the latest content, in a new version. The caller must check that the request came from a browser
	 */
	async reopen(proposalId: string, me: Me): Promise<Result<Proposal>> {
		const found = this.#proposal(proposalId);
		if (!found.ok) return found;
		const proposal = found.value;
		if (proposal.status === "pending") return found;
		const reopened = this.#host.transactionSync(() => this.#reopen(proposal, me));
		if (!reopened.ok) return reopened;
		await this.#touch(proposal.documentId);
		this.#notifyProposal(proposal, "reopened", me);
		return this.#proposal(proposalId);
	}

	/** Runs inside a transaction. Changes nothing if it fails */
	#reopen(proposal: Proposal, me: Me): Result<null> {
		let { edit } = proposal;
		if (proposal.status === "approved") {
			const undone = this.#undo(proposal, me);
			if (!undone.ok) return undone;
			edit = undone.value;
		}
		this.#sql.exec(
			"UPDATE proposals SET status = 'pending', decided_at = NULL, result_version = NULL, edit = ? WHERE id = ?",
			edit && JSON.stringify(edit),
			proposal.id,
		);
		return done(null);
	}

	/**
	 * Reverts an approved change in the latest content, keeping everything that changed after it.
	 * Returns the proposal's edit, positioned in the new content
	 */
	#undo({ id, documentId, edit, assets, resultVersion }: Proposal, me: Me): Result<Edit | null> {
		const approved = resultVersion ?? 0;
		const before = this.version(documentId, this.#previous(documentId, approved) ?? 0);
		const after = this.version(documentId, approved);
		const row = this.#find(documentId);
		if (!before || !after || !row) return CANNOT_UNDO;

		let inverse: Edit | undefined;
		const [applied] = after.edits;
		if (edit && applied) {
			const trace = new Trace(before.content);
			let latest = before;
			let isTraced = true;
			for (const v of this.#numbers(documentId, approved)) {
				const next = this.version(documentId, v);
				if (!next) return CANNOT_UNDO;
				isTraced &&= trace.follow(next);
				latest = next;
			}
			inverse = isTraced ? trace.undo(approved) : undefined;
			if (!inverse) {
				// The text may have been changed and then changed back by hand
				const at = locateEdit(before.content, applied);
				if ("matches" in at) return CANNOT_UNDO;
				const end = at.start + applied.after.length;
				const whole = makeEdit(after.content, at.start, end, applied.before);
				inverse = followChanges(after.content, latest.content)(whole);
			}
			if (!inverse) return CANNOT_UNDO;
			inverse.undoes = { version: approved, proposal: id };
		}

		const current = this.#assets(documentId, row.latest_version);
		const restored: Asset[] = [];
		const removed = new Set<string>();
		for (const { ref, hash } of assets) {
			const now = current.find((a) => a.ref === ref);
			const old = before.assets.find((a) => a.ref === ref);
			// An added image is no longer used once the edit is reverted
			if (!old) removed.add(ref);
			else if (now?.hash === hash) restored.push(old);
			else return CANNOT_UNDO;
		}
		const edits = inverse ? [inverse] : [];
		const saved = this.#revise(documentId, "undo", edits, restored, me, { removed });
		if (!saved.ok || !edit || !applied || !inverse) return saved.ok ? done(edit) : saved;
		const content = this.version(documentId, saved.value)?.content ?? "";
		const start = inverse.at ?? 0;
		// The inverse leaves out what the approval kept. Put it back unless it has changed since
		const head = narrowed(applied)[0]?.start ?? 0;
		const from = start - head;
		const whole = makeEdit(content, from, from + applied.before.length, applied.after);
		const isWhole =
			from >= 0 &&
			whole.before === applied.before &&
			applyEdits(content, [whole]) === this.version(documentId, row.latest_version)?.content;
		const part = makeEdit(content, start, start + inverse.after.length, inverse.before);
		// The trace does not include what was deleted before the approval
		const undone = new Set(
			this.#versions(documentId).flatMap((v) => v.edits.map((e) => e.undoes?.version)),
		);
		const past = new Set([
			...((isWhole && applied.past) || []),
			...((!(isWhole && head > 0) && inverse.past) || []),
		]);
		// Those deletions may in turn have had others in front of them
		for (const v of past)
			for (const e of this.version(documentId, v)?.edits ?? [])
				for (const earlier of e.past ?? []) past.add(earlier);
		const active = [...past].filter((v) => !undone.has(v));
		const extra = {
			...(active.length > 0 ? { past: active } : {}),
			...(edit.split ? { split: edit.split } : {}),
		};
		return done({ ...(isWhole ? whole : part), ...extra });
	}

	/** Saves the user's edits */
	async saveEdits(id: string, input: SaveEdits, me: Me): Promise<Result<{ version: number }>> {
		const answered = this.#answered<{ version: number }>(id, input);
		if (answered) return done(answered);
		if (this.missingBlobs(input.assets.map((a) => a.hash)).length > 0) {
			return failed(422, "missing_files", "Some images have not been uploaded");
		}
		const [previous] = this.#sql
			.exec<{ seq: number; data: string }>(
				`SELECT seq, data FROM events
				WHERE document_id = ? AND json_extract(data, '$.type') = 'edited'
				ORDER BY seq DESC LIMIT 1`,
				id,
			)
			.toArray();
		const saved = this.#revise(id, "edit", input.edits, input.assets, me);
		if (!saved.ok) return saved;
		this.#remember(id, input, { version: saved.value });
		await this.#touch(id);
		const isReplaced =
			previous !== undefined &&
			this.#sql.exec("SELECT 1 FROM events WHERE seq = ?", previous.seq).toArray().length === 0;
		// The edits include those of the version that this one replaced
		const [row] = this.#sql
			.exec<{ edits: string }>(
				"SELECT edits FROM versions WHERE document_id = ? AND version = ?",
				id,
				saved.value,
			)
			.toArray();
		const edits = row ? parseJson<Edit[]>(row.edits) : input.edits;
		this.#notify(id, "edited", me, {
			text: excerpt(edits.map((e) => `${e.before} → ${e.after}`).join("\n")),
			...(isReplaced ? { since: parseJson<ServerEvent>(previous.data).since ?? previous.seq } : {}),
		});
		return done({ version: saved.value });
	}

	/** What was returned for a request that the browser sends again, as it did not get the response */
	#answered<T>(id: string, { request }: Pick<SaveEdits, "request">): T | undefined {
		if (request === undefined) return undefined;
		const [row] = this.#sql
			.exec<{ result: string }>(
				"SELECT result FROM requests WHERE id = ? AND document_id = ?",
				request,
				id,
			)
			.toArray();
		return row && parseJson<T>(row.result);
	}

	/**
	 * Deletes the open proposals that the requests made, and ignores the requests from now on. Returns
	 * the proposals that are no longer open
	 */
	#withdraw(id: string, requests: string[]): Proposal[] {
		const decided: Proposal[] = [];
		this.#host.transactionSync(() => {
			for (const request of requests) {
				for (const proposal of this.#answered<Proposal[]>(id, { request }) ?? []) {
					const [open] = this.#sql
						.exec<{ id: string }>(
							"SELECT id FROM proposals WHERE id = ? AND document_id = ? AND status = 'pending'",
							proposal.id,
							id,
						)
						.toArray();
					if (!open) {
						decided.push(proposal);
						continue;
					}
					for (const statement of [
						"DELETE FROM proposal_assets WHERE proposal_id = ?",
						"DELETE FROM proposals WHERE id = ?",
						"DELETE FROM events WHERE json_extract(data, '$.target') = ?",
					])
						this.#sql.exec(statement, open.id);
				}
				this.#remember(id, { request }, []);
			}
		});
		return decided;
	}

	#remember(id: string, { request }: Pick<SaveEdits, "request">, result: unknown): void {
		if (request === undefined) return;
		const now = Date.now();
		this.#sql.exec("DELETE FROM requests WHERE at <= ?", now - REQUEST_AGE);
		this.#sql.exec(
			"INSERT OR REPLACE INTO requests (id, document_id, at, result) VALUES (?, ?, ?, ?)",
			request,
			id,
			now,
			JSON.stringify(result),
		);
	}

	/** Records that the document was opened. This does not count as an update */
	markRead(id: string): void {
		this.#sql.exec("UPDATE documents SET read_at = ? WHERE id = ?", Date.now(), id);
	}

	archive(id: string, archived: boolean, me: Me): Result<null> {
		if (!this.#find(id)) return NO_DOCUMENT;
		this.#sql.exec("UPDATE documents SET archived = ? WHERE id = ?", archived ? 1 : 0, id);
		this.#notify(id, "changed", me);
		return done(null);
	}

	async remove(id: string, me: Me): Promise<Result<null>> {
		const row = this.#find(id);
		if (!row) return NO_DOCUMENT;
		this.#host.transactionSync(() => this.#delete(id));
		await this.#schedule();
		this.#broadcast(this.#event(id, row.title, "deleted", me));
		return done(null);
	}

	/** Returns events after the given number. Used when watch reconnects */
	events(after: number): { events: ServerEvent[]; last: number } {
		const events = this.#sql
			.exec<{ data: string; seq: number }>(
				"SELECT seq, data FROM events WHERE seq > ? ORDER BY seq LIMIT ?",
				after,
				EVENT_PAGE,
			)
			.toArray()
			.map((row): ServerEvent => ({ ...parseJson<ServerEvent>(row.data), seq: row.seq }));
		const [max] = this.#sql
			.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events")
			.toArray();
		return { events, last: events.at(-1)?.seq ?? Math.max(after, max?.seq ?? 0) };
	}

	lastEvent(): number {
		const [row] = this.#sql
			.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events")
			.toArray();
		return row?.seq ?? 0;
	}

	/** Deletes expired documents and images that no document uses */
	async expire(): Promise<void> {
		const now = Date.now();
		const rows =
			this.#retention === null
				? []
				: this.#sql
						.exec<{ id: string; title: string }>(
							"SELECT id, title FROM documents WHERE updated_at <= ?",
							now - this.#retention,
						)
						.toArray();
		this.#host.transactionSync(() => {
			for (const row of rows) this.#delete(row.id);
			this.#sql.exec("DELETE FROM events WHERE at <= ?", now - EVENT_AGE);
			this.#sql.exec(
				`DELETE FROM blobs WHERE created_at <= ? AND ${UNUSED_BLOB}`,
				now - ORPHAN_BLOB_AGE,
			);
		});
		await this.#schedule();
		const system: Me = { kind: "service", name: "auto-delete", oauth: false };
		for (const row of rows) this.#broadcast(this.#event(row.id, row.title, "deleted", system));
	}

	/** Applies edits to the content, creates a new version, and returns its number */
	#revise(
		id: string,
		kind: "edit" | "proposal" | "undo",
		edits: Edit[],
		added: Asset[],
		me: Me,
		{
			first,
			removed,
		}: {
			/** Open proposals that go before the edits when both insert at the same position */
			first?: ReadonlySet<string>;
			/** Images that the content no longer uses */
			removed?: ReadonlySet<string>;
		} = {},
	): Result<number> {
		const row = this.#find(id);
		const current = row && this.version(id, row.latest_version);
		if (!current) return NO_DOCUMENT;
		if (row?.format === "markdown") edits = edits.map((e) => ({ ...e, after: toLf(e.after) }));
		let content: string;
		try {
			content = applyEdits(current.content, edits);
		} catch (error) {
			if (!(error instanceof EditError)) throw error;
			return failed(
				409,
				"content_changed",
				`${error.message}. The document may have changed in the meantime`,
			);
		}
		// It only says how to find the place, which is known now
		if (kind === "edit") {
			edits = edits.map((edit) => {
				const { lost: _, ...rest } = edit;
				return rest;
			});
		}
		if (new TextEncoder().encode(content).byteLength > MAX_ITEM_BYTES) {
			return failed(422, "too_large", "The content would exceed the limit of 7.5 MB");
		}
		const refs = new Set(added.map((a) => a.ref));
		const kept = current.assets.filter(
			(a) => !refs.has(a.ref) && !(removed?.has(a.ref) && !content.includes(a.ref)),
		);
		const assets = [...kept, ...added];
		const version = current.version + 1;
		const merged = kind === "edit" ? this.#mergeInto(current, edits, content, me) : undefined;
		this.#host.transactionSync(() => {
			if (merged) this.#dropVersion(id, current.version);
			this.#insertVersion(id, version, kind, merged ?? edits, { content, assets }, me, Date.now());
			// Where the same text appears several times, shifted positions would make the targets
			// ambiguous, so update the positions of the remaining proposals
			let follow: ReturnType<typeof followEdits> | undefined;
			this.#moveProposals(this.#openEdits(id), (edit, other) => {
				const isFirst = first?.has(other);
				const moved = rebaseEdit(current.content, edits, content, edit, isFirst, version);
				if (moved) return moved;
				if (kind === "edit") return lostIn(current.content, edit);
				if ("matches" in locateEdit(current.content, edit)) return undefined;
				// The change can leave the target of another proposal as it is. If it does not, keep that
				// proposal from finding the same words elsewhere
				follow ??= followEdits(current.content, edits, content);
				return follow(edit) ?? { ...edit, lost: true };
			});
			if (merged) this.#replaceVersion(id, current.version, version);
			if (row?.format !== "markdown") return;
			// When the heading is edited, update the title in the list as well. If there is no heading,
			// use the file name, as a push does, or the first line of a document created in the browser
			const isPushed = row.source_host !== NO_HOST;
			const other = isPushed ? row.source_path.split(/[\\/]/).at(-1) : content.match(/\S.*/)?.[0];
			const title = (markdownTitle(content) ?? other)?.trim().slice(0, 500);
			if (title) this.#sql.exec("UPDATE documents SET title = ? WHERE id = ?", title, id);
		});
		return done(version);
	}

	/**
	 * If the edits continue the ones in the latest version, returns them together. The new version
	 * then takes the place of that version. It still gets a new number, because the content of a
	 * numbered version never changes, and a push based on the old content has to be refused
	 */
	#mergeInto(current: Version, edits: Edit[], content: string, me: Me): Edit[] | undefined {
		const { documentId: id, version, kind, actor, createdAt } = current;
		if (kind !== "edit" || actor !== authorOf(me) || Date.now() - createdAt >= SAME_EDIT)
			return undefined;
		const [row] = this.#sql
			.exec<{ seen: number }>(
				"SELECT seen FROM versions WHERE document_id = ? AND version = ?",
				id,
				version,
			)
			.toArray();
		const before = this.version(id, this.#previous(id, version) ?? 0);
		if (row?.seen !== 0 || !before) return undefined;
		try {
			const merged = mergeEdits(before.content, current.edits, current.content, edits);
			return applyEdits(before.content, merged) === content ? merged : undefined;
		} catch (error) {
			if (error instanceof EditError) return undefined;
			throw error;
		}
	}

	#dropVersion(id: string, version: number): void {
		for (const table of ["version_assets", "versions"])
			this.#sql.exec(`DELETE FROM ${table} WHERE document_id = ? AND version = ?`, id, version);
	}

	/** Points everything that refers to a dropped version to the one that replaced it */
	#replaceVersion(id: string, old: number, version: number): void {
		this.#sql.exec(
			"UPDATE comments SET version = ? WHERE document_id = ? AND version = ?",
			version,
			id,
			old,
		);
		this.#sql.exec(
			"UPDATE proposals SET base_version = ? WHERE document_id = ? AND base_version = ?",
			version,
			id,
			old,
		);
		this.#moveProposals(this.#openEdits(id), (edit) =>
			edit.past?.includes(old)
				? { ...edit, past: [...new Set(edit.past.map((v) => (v === old ? version : v)))] }
				: undefined,
		);
		// The event for the new version describes all of the edits
		this.#sql.exec(
			`DELETE FROM events WHERE seq = (SELECT MAX(seq) FROM events
			WHERE document_id = ? AND json_extract(data, '$.type') = 'edited')`,
			id,
		);
	}

	/** The numbers of the versions from this one on, in order */
	#numbers(id: string, from: number): number[] {
		return this.#sql
			.exec<{ version: number }>(
				"SELECT version FROM versions WHERE document_id = ? AND version >= ? ORDER BY version",
				id,
				from,
			)
			.toArray()
			.map((row) => row.version);
	}

	#newerThan(proposalId: string): ReadonlySet<string> {
		const rows = this.#sql
			.exec<{ id: string }>(
				`SELECT p.id FROM proposals p JOIN proposals q ON q.id = ? AND q.document_id = p.document_id
				WHERE p.status <> 'approved' AND (p.created_at, p.rowid) > (q.created_at, q.rowid)`,
				proposalId,
			)
			.toArray();
		return new Set(rows.map((row) => row.id));
	}

	/** Proposals that can still be approved, including rejected ones that the user may take back */
	#openEdits(id: string): Array<{ id: string; edit: Edit }> {
		return this.#sql
			.exec<{ id: string; edit: string }>(
				"SELECT id, edit FROM proposals WHERE document_id = ? AND status <> 'approved' AND edit IS NOT NULL",
				id,
			)
			.toArray()
			.map((row) => ({ id: row.id, edit: JSON.parse(row.edit) as Edit }));
	}

	#find(id: string): DocumentRow | undefined {
		return this.#sql.exec<DocumentRow>(`${SELECT_DOCUMENTS} WHERE d.id = ?`, id).toArray()[0];
	}

	#versions(id: string): VersionSummary[] {
		return this.#sql
			.exec<VersionRow>(
				"SELECT version, kind, actor, created_at, edits FROM versions WHERE document_id = ? ORDER BY version DESC",
				id,
			)
			.toArray()
			.map(toVersion);
	}

	#comments(where: "id = ?" | "document_id = ?", value: string): Comment[] {
		const comments = this.#sql
			.exec<CommentRow>(`SELECT * FROM comments WHERE ${where} ORDER BY created_at, id`, value)
			.toArray();
		const replies = Map.groupBy(
			this.#sql
				.exec<ReplyRow>(
					`SELECT * FROM replies WHERE comment_id IN (SELECT id FROM comments WHERE ${where}) ORDER BY created_at, id`,
					value,
				)
				.toArray(),
			(reply) => reply.comment_id,
		);
		return comments.map((row) => ({
			id: row.id,
			documentId: row.document_id,
			version: row.version,
			anchor: row.anchor === null ? null : parseJson<Anchor>(row.anchor),
			body: row.body,
			author: row.author,
			mine: row.mine === 1,
			createdAt: row.created_at,
			resolvedAt: row.resolved_at,
			replies: (replies.get(row.id) ?? []).map(toReply),
		}));
	}

	#comment(id: string): Result<Comment> {
		const [comment] = this.#comments("id = ?", id);
		return comment ? done(comment) : failed(404, "no_comment", "The comment was not found");
	}

	#pending(id: string): Proposal[] {
		return this.#sql
			.exec<ProposalRow>("SELECT * FROM proposals WHERE document_id = ? AND status = 'pending'", id)
			.toArray()
			.map(toProposal);
	}

	#proposal(id: string): Result<Proposal> {
		const [row] = this.#sql.exec<ProposalRow>("SELECT * FROM proposals WHERE id = ?", id).toArray();
		return row ? done(toProposal(row)) : NO_PROPOSAL;
	}

	#assets(id: string, version: number): Asset[] {
		return this.#sql
			.exec<Asset>(
				"SELECT ref, hash, type FROM version_assets WHERE document_id = ? AND version = ? ORDER BY ref",
				id,
				version,
			)
			.toArray();
	}

	#hasBlob(hash: string): boolean {
		return this.#sql.exec("SELECT 1 FROM blobs WHERE hash = ?", hash).toArray().length > 0;
	}

	#insertVersion(
		id: string,
		version: number,
		kind: VersionSummary["kind"],
		edits: Edit[],
		body: { content: string; assets: Asset[] },
		me: Me,
		now: number,
	): void {
		this.#sql.exec(
			"INSERT INTO versions (document_id, version, content, kind, edits, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			id,
			version,
			body.content,
			kind,
			JSON.stringify(edits),
			authorOf(me),
			now,
		);
		for (const asset of body.assets) {
			this.#sql.exec(
				"INSERT INTO version_assets (document_id, version, ref, hash, type) VALUES (?, ?, ?, ?, ?)",
				id,
				version,
				asset.ref,
				asset.hash,
				asset.type,
			);
		}
		this.#sql.exec("UPDATE documents SET latest_version = ? WHERE id = ?", version, id);
	}

	#delete(id: string): void {
		for (const statement of [
			"DELETE FROM replies WHERE comment_id IN (SELECT id FROM comments WHERE document_id = ?)",
			"DELETE FROM comments WHERE document_id = ?",
			"DELETE FROM proposal_assets WHERE proposal_id IN (SELECT id FROM proposals WHERE document_id = ?)",
			"DELETE FROM proposals WHERE document_id = ?",
			"DELETE FROM version_assets WHERE document_id = ?",
			"DELETE FROM versions WHERE document_id = ?",
			"DELETE FROM events WHERE document_id = ?",
			"DELETE FROM requests WHERE document_id = ?",
			"DELETE FROM documents WHERE id = ?",
		]) {
			this.#sql.exec(statement, id);
		}
	}

	async #touch(id: string): Promise<void> {
		this.#sql.exec("UPDATE documents SET updated_at = ? WHERE id = ?", Date.now(), id);
		await this.#schedule();
	}

	/** Sets the alarm for the next time there is something to delete */
	async #schedule(): Promise<void> {
		const [row] = this.#sql
			.exec<{ document: number | null; blob: number | null }>(
				`SELECT (SELECT MIN(updated_at) FROM documents) AS document,
				(SELECT MIN(created_at) FROM blobs WHERE ${UNUSED_BLOB}) AS blob`,
			)
			.toArray();
		const times = [
			row?.document == null || this.#retention === null
				? undefined
				: row.document + this.#retention,
			row?.blob == null ? undefined : row.blob + ORPHAN_BLOB_AGE,
		].filter((t) => t !== undefined);
		await this.#host.setAlarm(times.length === 0 ? null : Math.min(...times));
	}

	#event(
		documentId: string,
		title: string,
		type: ServerEvent["type"],
		me: Me,
		more: Pick<ServerEvent, "target" | "text" | "since"> = {},
	): ServerEvent {
		const event = {
			at: Date.now(),
			type,
			documentId,
			title,
			actor: authorOf(me),
			mine: isMine(me),
		};
		const [row] = this.#sql
			.exec<{ seq: number }>(
				"INSERT INTO events (document_id, at, data) VALUES (?, ?, ?) RETURNING seq",
				documentId,
				event.at,
				JSON.stringify({ ...event, ...more }),
			)
			.toArray();
		return { ...event, ...more, seq: row?.seq ?? 0 };
	}

	#notify(
		id: string,
		type: ServerEvent["type"],
		me: Me,
		more?: Pick<ServerEvent, "target" | "text" | "since">,
	): void {
		this.#broadcast(this.#event(id, this.#find(id)?.title ?? "", type, me, more));
	}

	#broadcast(event: ServerEvent): void {
		this.#host.broadcast(JSON.stringify(event));
	}
}

const UNUSED_BLOB =
	"hash NOT IN (SELECT hash FROM version_assets UNION SELECT hash FROM proposal_assets)";

function sameAssets(a: Asset[], b: Asset[]): boolean {
	const key = (assets: Asset[]): string =>
		JSON.stringify(assets.map((x) => [x.ref, x.hash, x.type].join("\n")).sort());
	return key(a) === key(b);
}
