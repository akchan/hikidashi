// Starts the local server (hikidashi serve) and manages the token used to connect to it
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { dataDir, readStore, updateStore, withLock, type Config, type Local } from "./store.ts";

export const DEFAULT_PORT = 4177;

/**
 * Returns the token only for the address serve last listened on, so that it is never sent to
 * another local server
 */
export async function localToken(url: string): Promise<string | undefined> {
	const { token, port } = await readStore<Local>("local");
	const { origin } = new URL(url);
	const served = `http://127.0.0.1:${port}`;
	if (origin === `http://localhost:${port}`) {
		throw new Error(
			`localhost can lead to a different server. Run: hikidashi login ${served}`,
		);
	}
	return origin === served ? token : undefined;
}

/**
 * Accepts "off" or an integer of 1 or more. null means documents are never deleted, and undefined
 * means the value is invalid
 */
export function parseRetention(value: string): number | null | undefined {
	if (value === "off") return null;
	return /^[1-9]\d{0,4}$/.test(value) ? Number(value) : undefined;
}

export async function runServe(
	options: {
		port: number;
		retentionDays: number | null | undefined;
		resetAuth: boolean;
		noCdn?: boolean;
	},
	out: (line: string) => void,
): Promise<boolean> {
	// Load the server lazily so that other commands do not pull in the UI libraries and so on
	const { serve } = await import("@hikidashi/server/local");
	const saved = (await readStore<Local>("local")).token;
	const token = options.resetAuth || !saved ? randomBytes(32).toString("base64url") : saved;
	const server = await serve({
		folder: dataDir(),
		port: options.port,
		token,
		retentionDays: options.retentionDays,
		resetSessions: options.resetAuth,
		noCdn: options.noCdn === true,
		confirmDeletion: async (count) => {
			const days = options.retentionDays === 1 ? "1 day" : `${options.retentionDays} days`;
			const documents = count === 1 ? "1 document" : `${count} documents`;
			const question = `Setting automatic deletion to ${days} will permanently delete ${documents} right away.`;
			if (!process.stdin.isTTY) {
				out(`${question} Run this command in a terminal to confirm.`);
				return false;
			}
			const prompt = createInterface({ input: process.stdin, output: process.stdout });
			const answer = await prompt.question(`${question} Continue? (y/N) `);
			prompt.close();
			return /^y(es)?$/i.test(answer.trim());
		},
	});
	if (!server) {
		out("Exited without changing any settings");
		return false;
	}
	await withLock("local", () => updateStore<Local>("local", () => ({ token, port: server.port })));

	const showLogin = (): void =>
		out(`Open this URL in your browser to sign in (works once, expires in 10 minutes):\n  ${server.loginUrl()}`);
	out(`Listening on ${server.url}`);
	out(`Data: ${dataDir()}`);
	out(
		server.retentionDays === null
			? "Automatic deletion: off"
			: `Automatic deletion: ${server.retentionDays} ${server.retentionDays === 1 ? "day" : "days"} after the last update`,
	);
	showLogin();
	const configured = (await readStore<Config>("config")).url;
	if (configured && configured !== server.url) {
		out(
			`Note: CLI is currently configured for ${configured}. Set HIKIDASHI_URL=${server.url} (or run hikidashi login ${server.url}) to target this local server.`,
		);
	}
	if (process.stdin.isTTY) {
		out("Press Enter for a new login URL, or Ctrl+C to quit");
		process.stdin.on("data", showLogin);
		// stdin is paused after the confirmation prompt has been answered
		process.stdin.resume();
	}
	await new Promise<void>((done) => {
		process.once("SIGINT", done);
		process.once("SIGTERM", done);
	});
	process.stdin.pause();
	await server.close();
	return true;
}
