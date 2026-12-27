// Access to the server for the document tests.
// To run the same tests on local Node.js, vitest.local.config.ts replaces this file with
// target.local.ts
import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { app } from "../src/cloudflare.ts";

const local = { ...env, LOCAL_DEV: "1" } as Env;
const stub = () => exports.Workspace.getByName("default");

export const request = async (path: string, init: RequestInit = {}): Promise<Response> => {
	const headers = new Headers(init.headers);
	const method = (init.method ?? "GET").toUpperCase();
	if (
		!["GET", "HEAD"].includes(method) &&
		!headers.has("X-Hikidashi-Actor") &&
		!headers.has("Origin")
	) {
		headers.set("Origin", "http://localhost");
	}
	return app.request(`http://localhost${path}`, { ...init, headers }, local);
};

export const sql = (query: string, ...bindings: Array<string | number>): Promise<void> =>
	runInDurableObject(stub(), (_, state) => {
		state.storage.sql.exec(query, ...bindings);
	});

/** Runs the cleanup of expired documents and returns the time of the next run */
export async function expire(): Promise<number | null> {
	await runDurableObjectAlarm(stub());
	return runInDurableObject(stub(), (_, state) => state.storage.getAlarm());
}
