// Turns Node.js errors, which do not say what to do, into messages for the user
import { resolve } from "node:path";

const FILE_ERRORS: Record<string, string> = {
	ENOENT: "was not found. Check the path",
	ENOTDIR: "was not found. Check the path",
	EISDIR: "is a folder. Specify a file",
	EACCES: "cannot be accessed. Check its permissions",
	EPERM: "cannot be accessed. Check its permissions",
	EEXIST: "already exists. Specify another location with --out",
};

/** Explains a failed file operation. Returns other errors unchanged */
export function explain(error: unknown, path?: string): unknown {
	if (!(error instanceof Error) || !("code" in error)) return error;
	const target = path ?? ("path" in error ? String(error.path) : undefined);
	const text = FILE_ERRORS[String(error.code)];
	return text && target ? new Error(`${resolve(target)} ${text}`) : error;
}

export function connectionError(url: string, cause: unknown): Error {
	const { hostname } = new URL(url);
	const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
	const hint = isLocal
		? "Make sure hikidashi serve is running"
		: "Check your network and the URL";
	return new Error(`Cannot connect to the server (${url}). ${hint}`, { cause });
}
