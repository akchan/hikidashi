import {
	EditError,
	MAX_ITEM_BYTES,
	RETENTION_DAYS,
	applyEdits,
	locateEdit,
	makeEdit,
	rebaseEdit,
	separateRegions,
	type Anchor,
	type Asset,
	type Comment,
	type Conflict,
	type DocumentDetail,
	type DocumentExport,
	type DocumentFormat,
	type DocumentStatus,
	type DocumentSummary,
	type Edit,
	type Me,
	type NewComment,
	type NewProposal,
	type Proposal,
	type PushRequest,
	type PushResult,
	type Reply,
	type SaveEdits,
	type ServerEvent,
	type Version,
	type VersionSummary,
} from "@hikidashi/core";
import { markdownTitle } from "@hikidashi/core/markdown";

const DAY = 24 * 60 * 60 * 1000;
/** 知らせの記録は、文書を消す時期の設定にかかわらず60日で消す */
const EVENT_AGE = RETENTION_DAYS * DAY;
/** push の途中で終わり、どの文書からも使われなかった画像を残しておく時間 */
const ORPHAN_BLOB_AGE = DAY;
const EVENT_PAGE = 500;

/** 保存と通知のうち、動かす環境（Cloudflare か手元の Node.js）で違うところ */
export type Host = {
	sql: {
		exec<T extends Record<string, string | number | null | ArrayBuffer>>(
			query: string,
			...bindings: Array<string | number | null | ArrayBuffer>
		): { toArray(): T[] };
	};
	/** 入れ子にできること */
	transactionSync<T>(run: () => T): T;
	/** 次に expire を呼ぶ時刻。なければ null */
	setAlarm(at: number | null): void | Promise<void>;
	broadcast(message: string): void;
};

export type Result<T> =
	| { ok: true; value: T }
	| { ok: false; status: 404 | 409 | 422; error: string };
const done = <T>(value: T): Result<T> => ({ ok: true, value });
const failed = (status: 404 | 409 | 422, error: string): Result<never> => ({
	ok: false,
	status,
	error,
});
const NO_DOCUMENT = failed(404, "文書がありません");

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
// JSON で保存した列は、保存する前に検証済み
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

/** 履歴に残す名前。メールアドレスを AI に渡さないように、ブラウザの操作は「自分」とする */
const authorOf = (me: Me): string => (me.kind === "browser" ? "自分" : me.name);
const isMine = (me: Me): boolean => me.kind === "browser";
const excerpt = (text: string): string => (text.length > 200 ? `${text.slice(0, 200)}…` : text);
const shortId = (prefix: string): string => `${prefix}${randomName(10)}`;

function randomName(length: number): string {
	const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
	const bytes = crypto.getRandomValues(new Uint8Array(length));
	return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function newId(sourcePath: string): string {
	// 130ビット。URL から、ほかの文書の URL を推測できないようにする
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

/** ブラウザで作った文書の、作成元の表示。ホスト名と重ならない文字列にする */
const BROWSER_HOST = "ブラウザで作成";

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
`;

/** 文書、版、コメント、提案の保存と操作。どの環境でも同じものを使う */
export class Documents {
	readonly #host: Host;
	readonly #sql: Host["sql"];
	/** 最後の更新から文書を消すまでの時間（ミリ秒）。null なら消さない */
	readonly #retention: number | null;

	constructor(host: Host, retentionDays: number | null) {
		this.#host = host;
		this.#sql = host.sql;
		this.#retention = retentionDays === null ? null : retentionDays * DAY;
		for (const statement of SCHEMA.split(";")) {
			if (statement.trim()) this.#sql.exec(statement);
		}
	}

	list(): DocumentSummary[] {
		return this.#sql
			.exec<DocumentRow>(`${SELECT_DOCUMENTS} ORDER BY d.updated_at DESC, d.id`)
			.toArray()
			.map((row) => toSummary(row, this.#retention));
	}

	detail(id: string): DocumentDetail | null {
		const row = this.#find(id);
		if (!row) return null;
		return {
			document: toSummary(row, this.#retention),
			versions: this.#versions(id),
			comments: this.#comments("document_id = ?", id),
			proposals: this.#sql
				.exec<ProposalRow>(
					"SELECT * FROM proposals WHERE document_id = ? ORDER BY created_at, id",
					id,
				)
				.toArray()
				.map(toProposal),
		};
	}

	status(id: string): DocumentStatus | null {
		const detail = this.detail(id);
		if (!detail) return null;
		const pushed = detail.versions.find((v) => v.kind === "push");
		const since = pushed?.createdAt ?? 0;
		return {
			document: detail.document,
			lastPushedVersion: pushed?.version ?? 0,
			humanEdits: detail.versions
				.filter((v) => v.kind === "edit" && v.version > (pushed?.version ?? 0))
				.map((v) => ({ version: v.version, at: v.createdAt, edits: v.edits }))
				.reverse(),
			openComments: detail.comments.filter((c) => c.resolvedAt === null),
			pendingProposals: detail.proposals.filter((p) => p.status === "pending"),
			decidedProposals: detail.proposals.filter((p) => (p.decidedAt ?? -1) >= since),
		};
	}

	/** 履歴ごと書き出す（DESIGN.md 5章） */
	history(id: string): Omit<DocumentExport, "contents"> | null {
		const detail = this.detail(id);
		return detail && { ...detail, exportedAt: Date.now() };
	}

	version(id: string, version: number): Version | null {
		const [row] = this.#sql
			.exec<VersionRow & { content: string }>(
				"SELECT * FROM versions WHERE document_id = ? AND version = ?",
				id,
				version,
			)
			.toArray();
		if (!row) return null;
		return {
			documentId: id,
			...toVersion(row),
			content: row.content,
			assets: this.#assets(id, version),
		};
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

	/** 本文と、参照する画像の一覧を保存する。画像の中身は putBlob で先に送っておくこと。 */
	async push(
		request: PushRequest,
		me: Me,
	): Promise<
		| { ok: true; result: PushResult }
		| { ok: false; conflict: Conflict }
		| { ok: false; missing: string[] }
	> {
		const missing = this.missingBlobs(request.assets.map((a) => a.hash));
		if (missing.length > 0) return { ok: false, missing };

		const now = Date.now();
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
			// 中身が同じなら、最後に見た版が違っても上書きで失うものはない
			if (!unchanged && request.baseVersion !== latest) {
				const currentContent = current?.content ?? "";
				return {
					ok: false,
					conflict: { error: "conflict", id, currentVersion: latest, currentContent },
				};
			}
			const version = unchanged ? latest : latest + 1;
			this.#host.transactionSync(() => {
				if (!unchanged) this.#insertVersion(id, version, "push", [], request, me, now);
				this.#sql.exec(
					"UPDATE documents SET title = ?, format = ?, archived = 0, updated_at = ? WHERE id = ?",
					request.title,
					request.format,
					now,
					id,
				);
			});
			await this.#schedule();
			this.#notify(id, unchanged ? "changed" : "pushed", me, { text: `版${version}` });
			return { ok: true, result: { id, version, created: false, unchanged } };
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
		this.#notify(id, "pushed", me, { text: "版1" });
		return { ok: true, result: { id, version: 1, created: true, unchanged: false } };
	}

	/** ブラウザから、空の Markdown の文書を作る */
	async create(me: Me): Promise<{ id: string }> {
		const id = newId("document.md");
		const now = Date.now();
		this.#host.transactionSync(() => {
			this.#sql.exec(
				"INSERT INTO documents (id, source_host, source_path, title, format, latest_version, created_at, updated_at) VALUES (?, ?, ?, '無題', 'markdown', 1, ?, ?)",
				id,
				BROWSER_HOST,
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
			return failed(422, "送られていない画像があります");
		}
		let edit: Edit | null = null;
		if (input.edit) {
			const at = locateEdit(current.content, input.edit);
			if ("matches" in at) {
				return failed(422, new EditError(0, at.matches).message);
			}
			if (input.edit.before === input.edit.after) return failed(422, "変更前と変更後が同じです");
			// 本文が変わっても探せるように、位置と前後の文を付けておく
			edit = makeEdit(current.content, at.start, at.end, input.edit.after);
			if (input.edit.split) edit.split = input.edit.split;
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

	/** 自分の書き換えを、変わった箇所ごとの提案にする。1つでも対象が見つからなければ、何も作らない */
	async suggest(id: string, input: SaveEdits, me: Me): Promise<Result<Proposal[]>> {
		const row = this.#find(id);
		const current = row && this.version(id, row.latest_version);
		if (!current) return NO_DOCUMENT;
		if (this.missingBlobs(input.assets.map((a) => a.hash)).length > 0) {
			return failed(422, "送られていない画像があります");
		}
		const edits: Edit[] = [];
		for (const [index, edit] of input.edits.entries()) {
			const at = locateEdit(current.content, edit);
			if ("matches" in at) return failed(409, new EditError(index, at.matches).message);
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
		const proposals: Proposal[] = [];
		for (const one of inputs) {
			const made = await this.propose(id, { ...one, reason: "" }, me);
			if (!made.ok) return made;
			proposals.push(made.value);
		}
		return done(proposals);
	}

	/** 承認か拒否。呼び出し側で、ブラウザからの操作かを調べておくこと */
	async decide(
		proposalId: string,
		decision: "approved" | "rejected",
		me: Me,
	): Promise<Result<Proposal>> {
		const found = this.#proposal(proposalId);
		if (!found.ok) return found;
		const proposal = found.value;
		if (proposal.status !== "pending") return failed(409, "この提案はもう決まっています");
		// 版だけができて、提案が未処理のまま残ることのないように、まとめて書き込む
		const revised = this.#host.transactionSync((): Result<null> => {
			let version: number | null = null;
			if (decision === "approved") {
				const edits = proposal.edit ? [proposal.edit] : [];
				const saved = this.#revise(proposal.documentId, "proposal", edits, proposal.assets, me);
				if (!saved.ok) return saved;
				version = saved.value;
			}
			this.#sql.exec(
				"UPDATE proposals SET status = ?, decided_at = ?, result_version = ? WHERE id = ?",
				decision,
				Date.now(),
				version,
				proposalId,
			);
			return done(null);
		});
		if (!revised.ok) return revised;
		await this.#touch(proposal.documentId);
		this.#notify(proposal.documentId, decision, me, {
			target: proposalId,
			text: excerpt(proposal.edit?.after ?? proposal.reason),
		});
		return this.#proposal(proposalId);
	}

	/** 自分の書き換えを保存する */
	async saveEdits(id: string, input: SaveEdits, me: Me): Promise<Result<{ version: number }>> {
		if (this.missingBlobs(input.assets.map((a) => a.hash)).length > 0) {
			return failed(422, "送られていない画像があります");
		}
		const saved = this.#revise(id, "edit", input.edits, input.assets, me);
		if (!saved.ok) return saved;
		await this.#touch(id);
		this.#notify(id, "edited", me, {
			text: excerpt(input.edits.map((e) => `${e.before} → ${e.after}`).join("\n")),
		});
		return done({ version: saved.value });
	}

	/** 開いたことを記録する。最後の更新には含めない */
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

	/** 指定した番号より後の知らせ。watch がつなぎ直したときに使う */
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

	/** 期限を過ぎた文書と、どの文書からも使われていない画像を消す（DESIGN.md 5章） */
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
		const system: Me = { kind: "service", name: "自動削除", oauth: false };
		for (const row of rows) this.#broadcast(this.#event(row.id, row.title, "deleted", system));
	}

	/** 本文に変更を当てて新しい版を作り、その番号を返す */
	#revise(
		id: string,
		kind: "edit" | "proposal",
		edits: Edit[],
		added: Asset[],
		me: Me,
	): Result<number> {
		const row = this.#find(id);
		const current = row && this.version(id, row.latest_version);
		if (!current) return NO_DOCUMENT;
		let content: string;
		try {
			content = applyEdits(current.content, edits);
		} catch (error) {
			if (!(error instanceof EditError)) throw error;
			return failed(409, `${error.message}。本文が先に変わった可能性があります`);
		}
		if (new TextEncoder().encode(content).byteLength > MAX_ITEM_BYTES) {
			return failed(422, "本文が1件の上限（7.5MB）を超えます");
		}
		const refs = new Set(added.map((a) => a.ref));
		const assets = [...current.assets.filter((a) => !refs.has(a.ref)), ...added];
		const version = current.version + 1;
		this.#host.transactionSync(() => {
			this.#insertVersion(id, version, kind, edits, { content, assets }, me, Date.now());
			// 同じ文が何か所もあると、位置がずれたときに対象が決まらなくなるので、残りの提案の位置を付け直す
			for (const { id: other, edit } of this.#pendingEdits(id)) {
				const moved = rebaseEdit(current.content, edits, content, edit);
				if (!moved) continue;
				this.#sql.exec("UPDATE proposals SET edit = ? WHERE id = ?", JSON.stringify(moved), other);
			}
			if (row?.format !== "markdown") return;
			// 見出しを書き換えたら、一覧の題名も合わせる。ブラウザで作った文書では、見出しがなければ最初の行を使う
			const firstLine = row.source_host === BROWSER_HOST ? content.match(/\S.*/)?.[0] : undefined;
			const title = (markdownTitle(content) ?? firstLine)?.trim().slice(0, 500);
			if (title) this.#sql.exec("UPDATE documents SET title = ? WHERE id = ?", title, id);
		});
		return done(version);
	}

	#pendingEdits(id: string): Array<{ id: string; edit: Edit }> {
		return this.#sql
			.exec<{ id: string; edit: string }>(
				"SELECT id, edit FROM proposals WHERE document_id = ? AND status = 'pending' AND edit IS NOT NULL",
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
		return comment ? done(comment) : failed(404, "コメントがありません");
	}

	#proposal(id: string): Result<Proposal> {
		const [row] = this.#sql.exec<ProposalRow>("SELECT * FROM proposals WHERE id = ?", id).toArray();
		return row ? done(toProposal(row)) : failed(404, "提案がありません");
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
			"DELETE FROM documents WHERE id = ?",
		]) {
			this.#sql.exec(statement, id);
		}
	}

	async #touch(id: string): Promise<void> {
		this.#sql.exec("UPDATE documents SET updated_at = ? WHERE id = ?", Date.now(), id);
		await this.#schedule();
	}

	/** 次に消すものがある時刻にアラームを合わせる */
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
		more: Pick<ServerEvent, "target" | "text"> = {},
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
		more?: Pick<ServerEvent, "target" | "text">,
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
