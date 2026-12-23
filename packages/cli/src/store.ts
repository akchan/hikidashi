// ログイン情報と、最後に見た版の番号を手元に置く
import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export type Credentials = {
	clientId: string;
	accessToken: string;
	refreshToken: string | undefined;
	expiresAt: number;
};
export type Config = {
	url?: string;
	/** サーバーの URL ごとのログイン情報 */
	credentials?: Record<string, Credentials>;
};
/** 手元の hikidashi serve につなぐための情報 */
export type Local = { token?: string; port?: number };
/** 「サーバーの URL」→「ファイルの絶対パス」→ 最後に見た版 */
export type Seen = Record<string, Record<string, { id: string; version: number }>>;

type StoreName = "config" | "seen" | "local";

const LOCK_WAIT = 30_000;
const LOCK_STALE = 60_000;

export const configDir = (): string =>
	process.env["HIKIDASHI_CONFIG_DIR"] ??
	join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "hikidashi");

/** hikidashi serve のデータを置くフォルダ */
export const dataDir = (): string =>
	process.env["HIKIDASHI_DATA_DIR"] ??
	join(process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local/share"), "hikidashi");

const hasCode = (error: unknown, code: string): boolean =>
	error instanceof Error && "code" in error && error.code === code;

export async function readStore<T extends object>(name: StoreName): Promise<Partial<T>> {
	try {
		return JSON.parse(await readFile(join(configDir(), `${name}.json`), "utf8")) as Partial<T>;
	} catch (error) {
		if (hasCode(error, "ENOENT")) return {};
		throw error;
	}
}

/** 書きかけのファイルを読まれないように、別名で書いてから置き換える */
async function writeStore(name: string, value: object): Promise<void> {
	const path = join(configDir(), `${name}.json`);
	const temporary = `${path}.${randomUUID()}`;
	const file = await open(temporary, "wx", 0o600);
	try {
		await file.writeFile(`${JSON.stringify(value, null, "\t")}\n`);
		await file.sync();
	} finally {
		await file.close();
	}
	await rename(temporary, path);
}

/** 他の hikidashi が同時に書き換えないようにして実行する */
export async function withLock<T>(name: StoreName, run: () => Promise<T>): Promise<T> {
	const lock = join(configDir(), `${name}.lock`);
	await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
	await chmod(dirname(lock), 0o700);
	const deadline = Date.now() + LOCK_WAIT;
	for (;;) {
		try {
			await mkdir(lock);
			break;
		} catch (error) {
			if (!hasCode(error, "EEXIST")) throw error;
		}
		const age = await stat(lock).then(
			(s) => Date.now() - s.mtimeMs,
			() => 0,
		);
		// 途中で終了したプロセスが残したロックは外す
		if (age > LOCK_STALE) await rm(lock, { recursive: true, force: true });
		else if (Date.now() > deadline) throw new Error(`他の hikidashi の処理が終わりません（${lock}）`);
		else await sleep(100);
	}
	try {
		return await run();
	} finally {
		await rm(lock, { recursive: true, force: true });
	}
}

/** ロックを取った状態で呼ぶこと */
export async function updateStore<T extends object>(
	name: StoreName,
	change: (current: Partial<T>) => Partial<T>,
): Promise<void> {
	await writeStore(name, change(await readStore<T>(name)));
}
