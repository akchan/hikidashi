// The same exports as target.ts, running on node:sqlite
import { DatabaseSync } from "node:sqlite";
import { RETENTION_DAYS } from "@hikidashi/core";
import { storageOf } from "../local/storage.ts";
import { createApp } from "../src/app.ts";
import { identify } from "../src/auth.ts";
import { Documents } from "../src/documents.ts";

const storage = storageOf(new DatabaseSync(":memory:"));
let alarm: number | null = null;
const documents = new Documents(
	{
		...storage,
		setAlarm: (at) => {
			alarm = at;
		},
		broadcast: () => undefined,
	},
	RETENTION_DAYS,
);
const app = createApp(() => ({
	workspace: documents,
	authenticate: async (r) => identify({ email: "local" }, r.headers.get("X-Hikidashi-Actor")),
	assets: async () => new Response(null, { status: 404 }),
	connect: () => new Response(null, { status: 426 }),
	isDev: false,
}));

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
	return app.request(`http://localhost${path}`, { ...init, headers }, {});
};

export const sql = async (query: string, ...bindings: Array<string | number>): Promise<void> => {
	storage.sql.exec(query, ...bindings);
};

export async function expire(): Promise<number | null> {
	await documents.expire();
	return alarm;
}
