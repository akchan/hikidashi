// Cloudflare を使わず、手元の Node.js だけで動かすサーバー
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
	/** データを置くフォルダ */
	folder: string;
	/** 0 なら空いているポートを使う */
	port: number;
	/** CLI が使うトークン */
	token: string;
	/** 最後の更新から何日で文書を消すか。null なら消さない。省略すると前回の設定のまま */
	retentionDays?: number | null | undefined;
	/** ブラウザのログインをすべて無効にする */
	resetSessions?: boolean;
	/** 設定を変えると、すぐに消える文書があるときに呼ぶ。false を返すと、何も変えずにやめる */
	confirmDeletion(count: number): Promise<boolean>;
	/** 画面のファイルのあるフォルダ */
	ui?: string;
};
export type LocalServer = {
	url: string;
	port: number;
	retentionDays: number | null;
	/** 1回だけ使えるログイン用の URL を作る */
	loginUrl(): string;
	close(): Promise<void>;
};

/** 起動する。文書が消えることを断られたら、何も変えずに undefined を返す */
export async function serve(options: ServeOptions): Promise<LocalServer | undefined> {
	const assets = uiFiles(options.ui ?? BUILT_UI);
	const store = new LocalStore(options.folder);
	try {
		const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
		const documentsFor = (days: number | null): Documents =>
			new Documents(
				{
					...store.storage,
					// 期限は、時刻を決めずに1時間ごとに調べる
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
		}));
		const server = createAdaptorServer({
			overrideGlobalObjects: false,
			fetch: async (request: Request) => {
				const isLogin = new URL(request.url).pathname === "/login" && request.method === "GET";
				if (isLogin && isLocalHost(request.url)) return auth.login(request);
				const response = await app.fetch(request, {});
				const wantsPage = request.headers.get("Accept")?.includes("text/html");
				return response.status === 401 && wantsPage
					? loginPage(401, "ログインしていません")
					: response;
			},
		}) as Server;
		server.on("upgrade", (incoming, socket, head) => {
			socket.on("error", () => socket.destroy());
			void (async () => {
				// ログインや Origin の検査を通すため、普通のリクエストとして処理してから切り替える
				const headers = new Headers();
				for (const [name, value] of Object.entries(incoming.headers)) {
					if (value !== undefined) headers.set(name, String(value));
				}
				const url = new URL(incoming.url ?? "/", `http://${incoming.headers.host}`);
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

		// 他のコンピューターからは接続できないようにする
		await new Promise<void>((done, fail) => {
			server.once("error", fail);
			server.listen(options.port, "127.0.0.1", () => {
				server.off("error", fail);
				done();
			});
		}).catch((error: unknown) => {
			if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") {
				throw new Error(`ポート ${options.port} は使用中です。--port で別の番号を指定してください`);
			}
			throw error;
		});

		const expire = (): void =>
			void documents.expire().catch((error: unknown) => console.error(error));
		expire();
		const timer = setInterval(expire, EXPIRE_INTERVAL);
		const { port } = server.address() as AddressInfo;
		// localhost は [::1] につながることがあり、そこでは別のサーバーが待ち受けているかもしれない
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

/** 日数を変えたことで、すぐに消える文書の数 */
function newlyExpired(documents: Documents, days: number): number {
	const now = Date.now();
	return documents
		.list()
		.filter((d) => d.updatedAt <= now - days * DAY && (d.expiresAt === null || d.expiresAt > now))
		.length;
}

function uiFiles(folder: string): (request: Request) => Promise<Response> {
	if (!existsSync(join(folder, "index.html"))) {
		throw new Error("画面のファイルがありません。先に npm run build:local を実行してください");
	}
	// 最初に一覧を作り、その中のファイルだけを返す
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
				// assets の中のファイルは、中身が変わると名前も変わる
				"Cache-Control":
					file !== index && pathname.startsWith("/assets/")
						? "private, max-age=31536000, immutable"
						: "no-cache",
			},
		});
	};
}
