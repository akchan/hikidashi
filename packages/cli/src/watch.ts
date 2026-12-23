import { setTimeout as sleep } from "node:timers/promises";
import { serverEventSchema, type ServerEvent } from "@hikidashi/core";
import type { Api } from "./api.ts";

const LABELS: Record<ServerEvent["type"], string> = {
	created: "作成",
	pushed: "送信",
	edited: "書き換え",
	commented: "コメント",
	replied: "返信",
	resolved: "解決",
	reopened: "未解決に戻した",
	proposed: "提案",
	approved: "承認",
	rejected: "拒否",
	changed: "更新",
	deleted: "削除",
};

export const describeEvent = (e: ServerEvent): string =>
	[
		new Date(e.at).toLocaleString("ja-JP"),
		LABELS[e.type],
		`${e.documentId}（${e.title}）`,
		e.actor,
		...(e.target ? [e.target] : []),
		...(e.text ? [e.text.replace(/\s+/g, " ")] : []),
	].join("\t");

/** 知らせを受け取り続ける。切れたらつなぎ直し、その間の分も取り込む */
export async function watch(
	api: Api,
	options: {
		documentId: string | undefined;
		all: boolean;
		once: boolean;
		signal?: AbortSignal;
	},
	emit: (event: ServerEvent) => void,
	note: (line: string) => void,
): Promise<void> {
	let last = await api.lastEvent();
	let delay = 1000;
	let finished = false;
	const accept = (event: ServerEvent): void => {
		if (finished || event.seq <= last) return;
		last = event.seq;
		if (options.documentId !== undefined && event.documentId !== options.documentId) return;
		// 既定では、人の操作だけを知らせる
		if (!options.all && !event.mine) return;
		emit(event);
		if (options.once) finished = true;
	};
	while (!finished && !options.signal?.aborted) {
		try {
			const socket = await api.connect();
			await new Promise<void>((done, fail) => {
				const stop = (): void => socket.close();
				options.signal?.addEventListener("abort", stop, { once: true });
				// 取りこぼしを読み終えるまでに届いた知らせは、あとで順に渡す
				let waiting: ServerEvent[] | undefined = [];
				socket.addEventListener("open", () => {
					delay = 1000;
					void (async () => {
						for (;;) {
							const events = await api.eventsAfter(last);
							for (const event of events) accept(event);
							if (events.length === 0 || finished) break;
						}
						for (const event of waiting ?? []) accept(event);
						waiting = undefined;
						if (finished) stop();
					})().catch((error: unknown) => {
						fail(error);
						stop();
					});
				});
				socket.addEventListener("message", (message) => {
					const event = serverEventSchema.parse(JSON.parse(String(message.data)));
					if (waiting) waiting.push(event);
					else accept(event);
					if (finished) stop();
				});
				socket.addEventListener("error", () => fail(new Error("接続できません")));
				socket.addEventListener("close", () => {
					options.signal?.removeEventListener("abort", stop);
					done();
				});
			});
		} catch (error) {
			note(error instanceof Error ? error.message : String(error));
		}
		if (finished || options.signal?.aborted) return;
		note(`接続が切れました。${delay / 1000}秒後につなぎ直します`);
		await sleep(delay);
		delay = Math.min(delay * 2, 60_000);
	}
}
