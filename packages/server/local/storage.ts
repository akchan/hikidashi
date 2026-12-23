import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { RETENTION_DAYS } from "@hikidashi/core";
import type { Host } from "../src/documents.ts";

export type Storage = Pick<Host, "sql" | "transactionSync">;

/** Durable Object の SQLite と同じ呼び方で、node:sqlite を使えるようにする */
export function storageOf(db: DatabaseSync): Storage {
	const statements = new Map<string, StatementSync>();
	let depth = 0;
	return {
		sql: {
			exec<T>(query: string, ...bindings: Array<string | number | null | ArrayBuffer>) {
				let statement = statements.get(query);
				if (!statement) statements.set(query, (statement = db.prepare(query)));
				const rows = statement.all(
					...bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)),
				);
				for (const row of rows) {
					for (const [name, value] of Object.entries(row)) {
						// 画像は ArrayBuffer で返す
						if (value instanceof Uint8Array) Object.assign(row, { [name]: value.slice().buffer });
					}
				}
				return { toArray: () => rows as T[] };
			},
		},
		transactionSync(run) {
			const name = `nested_${depth}`;
			db.exec(`SAVEPOINT ${name}`);
			depth++;
			try {
				const result = run();
				db.exec(`RELEASE ${name}`);
				return result;
			} catch (error) {
				db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
				throw error;
			} finally {
				depth--;
			}
		},
	};
}

/** 手元のデータベース。文書のほかに、設定とブラウザのログインも置く */
export class LocalStore {
	readonly storage: Storage;
	readonly #db: DatabaseSync;

	constructor(folder: string) {
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		this.#db = new DatabaseSync(join(folder, "documents.db"));
		try {
			// 同じデータで2つ動くと、片方の変更がもう片方の画面に届かないので、動いている間は占有する
			this.#db.exec("PRAGMA locking_mode = EXCLUSIVE");
			this.#db.exec("PRAGMA journal_mode = WAL");
			this.#db.exec("BEGIN IMMEDIATE; COMMIT");
		} catch (error) {
			this.#db.close();
			if (error instanceof Error && "errcode" in error && error.errcode === 5) {
				throw new Error(`同じデータを使う hikidashi serve が、もう動いています（${folder}）`);
			}
			throw error;
		}
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, used_at INTEGER NOT NULL);
		`);
		this.storage = storageOf(this.#db);
	}

	/** 最後の更新から何日で文書を消すか。null なら消さない */
	get retentionDays(): number | null {
		const value = this.setting("retention");
		if (value === undefined) return RETENTION_DAYS;
		return value === "off" ? null : Number(value);
	}
	set retentionDays(days: number | null) {
		this.saveSetting("retention", days === null ? "off" : String(days));
	}

	setting(name: string): string | undefined {
		const [row] = this.storage.sql
			.exec<{ value: string }>("SELECT value FROM settings WHERE name = ?", name)
			.toArray();
		return row?.value;
	}

	saveSetting(name: string, value: string): void {
		this.storage.sql.exec(
			"INSERT OR REPLACE INTO settings (name, value) VALUES (?, ?)",
			name,
			value,
		);
	}

	/** ログインを最後に使った時刻 */
	sessionUsedAt(hash: string): number | undefined {
		const [row] = this.storage.sql
			.exec<{ used_at: number }>("SELECT used_at FROM sessions WHERE hash = ?", hash)
			.toArray();
		return row?.used_at;
	}

	saveSession(hash: string, usedAt: number): void {
		this.storage.sql.exec(
			"INSERT OR REPLACE INTO sessions (hash, used_at) VALUES (?, ?)",
			hash,
			usedAt,
		);
	}

	deleteSessionsBefore(time: number): void {
		this.storage.sql.exec("DELETE FROM sessions WHERE used_at < ?", time);
	}

	close(): void {
		this.#db.close();
	}
}
