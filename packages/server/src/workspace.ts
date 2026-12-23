import { DurableObject } from "cloudflare:workers";
import { RETENTION_DAYS } from "@hikidashi/core";
import { Documents } from "./documents.ts";

type Args<K extends keyof Documents> = Parameters<Documents[K]>;

/** 文書の処理を Durable Object で動かす。アラーム、WebSocket、外から呼ぶ操作をつなぐだけ */
export class Workspace extends DurableObject {
	readonly #documents: Documents;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const { storage } = ctx;
		this.#documents = new Documents(
			{
				sql: storage.sql,
				transactionSync: (run) => storage.transactionSync(run),
				setAlarm: (at) => (at === null ? storage.deleteAlarm() : storage.setAlarm(at)),
				broadcast: (message) => {
					for (const socket of ctx.getWebSockets()) {
						try {
							socket.send(message);
						} catch {
							// 切れた接続は無視する。画面は再接続時に読み直す
						}
					}
				},
			},
			RETENTION_DAYS,
		);
	}

	override alarm(): Promise<void> {
		return this.#documents.expire();
	}

	override fetch(request: Request): Response {
		if (request.headers.get("Upgrade") !== "websocket") return new Response(null, { status: 426 });
		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server);
		return new Response(null, { status: 101, webSocket: client });
	}

	override webSocketMessage(): void {
		// 画面からは何も受け取らない
	}

	list(...args: Args<"list">) {
		return this.#documents.list(...args);
	}
	detail(...args: Args<"detail">) {
		return this.#documents.detail(...args);
	}
	status(...args: Args<"status">) {
		return this.#documents.status(...args);
	}
	version(...args: Args<"version">) {
		return this.#documents.version(...args);
	}
	missingBlobs(...args: Args<"missingBlobs">) {
		return this.#documents.missingBlobs(...args);
	}
	putBlob(...args: Args<"putBlob">) {
		return this.#documents.putBlob(...args);
	}
	blob(...args: Args<"blob">) {
		return this.#documents.blob(...args);
	}
	push(...args: Args<"push">) {
		return this.#documents.push(...args);
	}
	create(...args: Args<"create">) {
		return this.#documents.create(...args);
	}
	comment(...args: Args<"comment">) {
		return this.#documents.comment(...args);
	}
	reply(...args: Args<"reply">) {
		return this.#documents.reply(...args);
	}
	resolve(...args: Args<"resolve">) {
		return this.#documents.resolve(...args);
	}
	propose(...args: Args<"propose">) {
		return this.#documents.propose(...args);
	}
	suggest(...args: Args<"suggest">) {
		return this.#documents.suggest(...args);
	}
	decide(...args: Args<"decide">) {
		return this.#documents.decide(...args);
	}
	saveEdits(...args: Args<"saveEdits">) {
		return this.#documents.saveEdits(...args);
	}
	markRead(...args: Args<"markRead">) {
		return this.#documents.markRead(...args);
	}
	archive(...args: Args<"archive">) {
		return this.#documents.archive(...args);
	}
	remove(...args: Args<"remove">) {
		return this.#documents.remove(...args);
	}
	events(...args: Args<"events">) {
		return this.#documents.events(...args);
	}
	lastEvent(...args: Args<"lastEvent">) {
		return this.#documents.lastEvent(...args);
	}
}
