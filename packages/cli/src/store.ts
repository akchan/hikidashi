// Stores credentials and the last seen version numbers locally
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
	/** Credentials for each server URL */
	credentials?: Record<string, Credentials>;
};
/** Information for connecting to the local hikidashi serve */
export type Local = { token?: string; port?: number };
/** Server URL -> absolute file path -> last seen version */
export type Seen = Record<string, Record<string, { id: string; version: number }>>;

type StoreName = "config" | "seen" | "local";

const LOCK_WAIT = 30_000;
const LOCK_STALE = 60_000;

export const configDir = (): string =>
	process.env["HIKIDASHI_CONFIG_DIR"] ??
	join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "hikidashi");

/** Folder that holds the data for hikidashi serve */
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

/** Writes to a temporary name and then renames it, so that nobody reads a partially written file */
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

/** Runs a function while keeping other hikidashi processes from writing */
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
		// Remove a lock left behind by a process that exited midway
		if (age > LOCK_STALE) await rm(lock, { recursive: true, force: true });
		else if (Date.now() > deadline) throw new Error(`Another hikidashi process is taking too long (${lock})`);
		else await sleep(100);
	}
	try {
		return await run();
	} finally {
		await rm(lock, { recursive: true, force: true });
	}
}

/** Must be called while holding the lock */
export async function updateStore<T extends object>(
	name: StoreName,
	change: (current: Partial<T>) => Partial<T>,
): Promise<void> {
	await writeStore(name, change(await readStore<T>(name)));
}
