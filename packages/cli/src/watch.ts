import { setTimeout as sleep } from "node:timers/promises";
import { UNTITLED, serverEventSchema, type ServerEvent } from "@hikidashi/core";
import type { Api } from "./api.ts";

const LABELS: Record<ServerEvent["type"], string> = {
	created: "created",
	pushed: "pushed",
	edited: "edited",
	commented: "commented",
	replied: "replied",
	resolved: "done",
	reopened: "reopened",
	proposed: "proposed",
	approved: "approved",
	rejected: "rejected",
	changed: "updated",
	deleted: "deleted",
};

export const describeEvent = (e: ServerEvent): string =>
	[
		new Date(e.at).toLocaleString("en-US"),
		LABELS[e.type],
		`${e.documentId} (${e.title || UNTITLED})`,
		e.actor,
		...(e.target ? [e.target] : []),
		...(e.text ? [e.text.replace(/\s+/g, " ")] : []),
	].join("\t");

/**
 * The browser saves while the user is typing, so an edit is reported once there have been no more
 * edits to the document for this long
 */
const QUIET = 60_000;

/**
 * Keeps receiving events. Reconnects when the connection drops and catches up on what was missed
 */
export async function watch(
	api: Api,
	options: {
		documentId: string | undefined;
		all: boolean;
		once: boolean;
		signal?: AbortSignal;
		quiet?: number;
	},
	emit: (event: ServerEvent) => void,
	note: (line: string) => void,
): Promise<void> {
	let last = await api.lastEvent();
	let delay = 1000;
	let finished = false;
	let stop = (): void => undefined;
	const report = (event: ServerEvent): void => {
		if (finished || options.signal?.aborted) return;
		// The next run would start after the edits that are still waiting
		if (options.once)
			for (const id of [...edited.keys()]) for (const e of together(forget(id))) emit(e);
		emit(event);
		if (!options.once) return;
		finished = true;
		stop();
	};
	/** The edits to report, by document */
	const edited = new Map<string, { timer: NodeJS.Timeout; events: ServerEvent[] }>();
	const forget = (id: string): ServerEvent[] => {
		const { timer, events = [] } = edited.get(id) ?? {};
		clearTimeout(timer);
		edited.delete(id);
		return events;
	};
	/** Reports the edits to a document as one event */
	const together = (events: ServerEvent[]): ServerEvent[] => {
		const last = events.at(-1);
		return last ? [{ ...last, text: events.flatMap((e) => e.text ?? []).join("\n") }] : [];
	};
	const quiet = options.quiet ?? QUIET;
	const accept = (event: ServerEvent, isLive: boolean): void => {
		if (finished || event.seq <= last) return;
		last = event.seq;
		if (options.documentId !== undefined && event.documentId !== options.documentId) return;
		if (event.type === "deleted") forget(event.documentId);
		// By default, report only actions taken by a person
		if (!options.all && !event.mine) return;
		if (event.type !== "edited") return report(event);
		const { documentId: id, since = Number.POSITIVE_INFINITY } = event;
		// The server puts edits that follow each other in one event, which replaces the earlier ones
		const events = [...forget(id).filter((e) => e.seq < since), event];
		// An edit made while the connection was down may already be old enough. For the others, do not
		// rely on the clock of the server
		const wait = isLive ? quiet : Math.max(0, Math.min(quiet, event.at + quiet - Date.now()));
		const timer = setTimeout(() => {
			for (const e of together(forget(id))) report(e);
		}, wait);
		edited.set(id, { timer, events });
	};
	const cancel = (): void => {
		for (const id of [...edited.keys()]) forget(id);
	};
	options.signal?.addEventListener("abort", cancel, { once: true });
	while (!finished && !options.signal?.aborted) {
		try {
			const socket = await api.connect();
			await new Promise<void>((done, fail) => {
				stop = (): void => socket.close();
				const close = stop;
				options.signal?.addEventListener("abort", close, { once: true });
				// Hold events that arrive while the missed ones are still being read, and deliver them in
				// order afterward
				let waiting: ServerEvent[] | undefined = [];
				socket.addEventListener("open", () => {
					delay = 1000;
					void (async () => {
						for (;;) {
							const events = await api.eventsAfter(last);
							for (const event of events) accept(event, false);
							if (events.length === 0 || finished) break;
						}
						for (const event of waiting ?? []) accept(event, true);
						waiting = undefined;
						if (finished) close();
					})().catch((error: unknown) => {
						fail(error);
						close();
					});
				});
				socket.addEventListener("message", (message) => {
					const event = serverEventSchema.parse(JSON.parse(String(message.data)));
					if (waiting) waiting.push(event);
					else accept(event, true);
				});
				socket.addEventListener("error", () => fail(new Error("Could not connect")));
				socket.addEventListener("close", () => {
					options.signal?.removeEventListener("abort", close);
					done();
				});
			});
		} catch (error) {
			note(error instanceof Error ? error.message : String(error));
		}
		if (finished || options.signal?.aborted) break;
		note(`Connection lost. Reconnecting in ${delay / 1000} s`);
		await sleep(delay);
		delay = Math.min(delay * 2, 60_000);
	}
	cancel();
}
