// Server that runs on local Node.js alone, without Cloudflare
import { existsSync, globSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { createApp } from "../src/app.ts";
import { isLocalHost } from "../src/auth.ts";
import { Documents } from "../src/documents.ts";
import { LocalAuth, loginPage } from "./auth.ts";
import { LocalStore } from "./storage.ts";

const DAY = 24 * 60 * 60 * 1000;
const EXPIRE_INTERVAL = 60 * 60 * 1000;
const BUILT_UI = join(import.meta.dirname, "../dist/local");

const TYPES: Record<string, string> = {
	".css": "text/css; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".json": "application/json",
	".md": "text/markdown; charset=utf-8",
	".svg": "image/svg+xml",
	".ttf": "font/ttf",
	".woff": "font/woff",
	".woff2": "font/woff2",
};

export type ServeOptions = {
	/** Folder that holds the data */
	folder: string;
	/** 0 picks any free port */
	port: number;
	/** Token used by the CLI */
	token: string;
	/**
	 * Days after the last update before a document is deleted. null means never. If omitted, the
	 * previous setting is kept
	 */
	retentionDays?: number | null | undefined;
	/** Invalidates every browser session */
	resetSessions?: boolean;
	/** Disables external CDN scripts, styles, and fonts inside sandboxed HTML documents */
	noCdn?: boolean;
	/**
	 * Called when a new setting would delete documents right away. Returning false cancels without
	 * changing anything
	 */
	confirmDeletion(count: number): Promise<boolean>;
	/** Folder that contains the UI files */
	ui?: string;
};
export type LocalServer = {
	url: string;
	port: number;
	retentionDays: number | null;
	/** Creates a login URL that works only once */
	loginUrl(): string;
	close(): Promise<void>;
};

/**
 * Starts the server. If the user declines the deletion of documents, returns undefined without
 * changing anything
 */
export async function serve(options: ServeOptions): Promise<LocalServer | undefined> {
	const assets = uiFiles(options.ui ?? BUILT_UI);
	const store = new LocalStore(options.folder);
	try {
		const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
		const documentsFor = (days: number | null): Documents =>
			new Documents(
				{
					...store.storage,
					// Expiration is checked every hour instead of at a scheduled time
					setAlarm: () => undefined,
					broadcast: (message) => {
						for (const socket of sockets.clients) socket.send(message);
					},
				},
				days,
			);

		let documents = documentsFor(store.retentionDays);
		const days = options.retentionDays;
		if (days !== undefined && days !== store.retentionDays) {
			const count = days === null ? 0 : newlyExpired(documents, days);
			if (count > 0 && !(await options.confirmDeletion(count))) {
				store.close();
				return undefined;
			}
			store.retentionDays = days;
			documents = documentsFor(days);
		}
		if (options.resetSessions) store.deleteSessionsBefore(Number.MAX_SAFE_INTEGER);

		const auth = new LocalAuth(store, options.token);
		const app = createApp<{ upgrade?: { accepted: boolean } }>(({ upgrade }) => ({
			workspace: documents,
			authenticate: (request) => auth.authenticate(request),
			assets,
			connect: () => {
				if (!upgrade) return new Response(null, { status: 426 });
				upgrade.accepted = true;
				return new Response(null, { status: 200 });
			},
			isDev: false,
			noCdn: options.noCdn === true,
		}));
		const server = createAdaptorServer({
			overrideGlobalObjects: false,
			fetch: async (request: Request) => {
				const isLogin = new URL(request.url).pathname === "/login" && request.method === "GET";
				if (isLogin && isLocalHost(request.url)) return auth.login(request);
				const response = await app.fetch(request, {});
				const wantsPage = request.headers.get("Accept")?.includes("text/html");
				return response.status === 401 && wantsPage ? loginPage(request, "missing") : response;
			},
		}) as Server;
		server.on("upgrade", (incoming, socket, head) => {
			socket.on("error", () => socket.destroy());
			void (async () => {
				// Process it as a regular request before upgrading, so that it goes through the login and
				// Origin checks
				const headers = new Headers();
				for (const [name, value] of Object.entries(incoming.headers)) {
					if (value !== undefined) headers.set(name, String(value));
				}
				const host = incoming.headers.host;
				const rawUrl = incoming.url ?? "/";
				let parsedHost: URL | undefined;
				try {
					if (host) parsedHost = new URL(`http://${host}`);
				} catch {
					parsedHost = undefined;
				}
				if (!parsedHost || parsedHost.host !== host || !rawUrl.startsWith("/")) {
					socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
					return;
				}
				const url = new URL(rawUrl, parsedHost.origin);
				const upgrade = { accepted: false };
				const response = await app.fetch(new Request(url, { headers }), { upgrade });
				if (upgrade.accepted) {
					sockets.handleUpgrade(incoming, socket, head, (client) => {
						client.on("error", () => client.terminate());
					});
					return;
				}
				const status = response.ok ? 400 : response.status;
				socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
			})().catch(() => socket.destroy());
		});

		// Do not accept connections from other computers
		await new Promise<void>((done, fail) => {
			server.once("error", fail);
			server.listen(options.port, "127.0.0.1", () => {
				server.off("error", fail);
				done();
			});
		}).catch((error: unknown) => {
			if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") {
				throw new Error(`Port ${options.port} is already in use. Specify another one with --port`);
			}
			throw error;
		});

		const expire = (): void =>
			void documents.expire().catch((error: unknown) => console.error(error));
		expire();
		const timer = setInterval(expire, EXPIRE_INTERVAL);
		const { port } = server.address() as AddressInfo;
		// localhost can resolve to [::1], where a different server may be listening
		const url = `http://127.0.0.1:${port}`;
		return {
			url,
			port,
			retentionDays: store.retentionDays,
			loginUrl: () => url + auth.loginPath(),
			close: async () => {
				clearInterval(timer);
				for (const socket of sockets.clients) socket.terminate();
				await new Promise<void>((done) => {
					server.close(() => done());
					server.closeAllConnections();
				});
				store.close();
			},
		};
	} catch (error) {
		store.close();
		throw error;
	}
}

/** Number of documents that would be deleted right away because of the new setting */
function newlyExpired(documents: Documents, days: number): number {
	const now = Date.now();
	return documents
		.list()
		.filter((d) => d.updatedAt <= now - days * DAY && (d.expiresAt === null || d.expiresAt > now))
		.length;
}

function uiFiles(folder: string): (request: Request) => Promise<Response> {
	if (!existsSync(join(folder, "index.html"))) {
		throw new Error("The UI files are missing. Run npm run build:local first");
	}
	// List the files up front and serve only those
	const files = new Map(
		globSync("**/*", { cwd: folder })
			.filter((name) => statSync(join(folder, name)).isFile())
			.map((name) => [`/${name.replaceAll("\\", "/")}`, join(folder, name)]),
	);
	const index = join(folder, "index.html");
	return async (request) => {
		const { pathname } = new URL(request.url);
		const file = files.get(pathname) ?? index;
		return new Response(new Uint8Array(await readFile(file)), {
			headers: {
				"Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
				// Files in assets get a new name whenever their contents change
				"Cache-Control":
					file !== index && pathname.startsWith("/assets/")
						? "private, max-age=31536000, immutable"
						: "no-cache",
			},
		});
	};
}
