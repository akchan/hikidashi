import { anchorSchema, type Anchor } from "@hikidashi/core";
import {
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
	type ReactNode,
	type Ref,
	type RefObject,
} from "react";
import { z } from "zod";
import type {
	Box,
	Caret,
	FrameItem,
	FrameMode,
	FromFrame,
	ImageTarget,
	ToFrame,
} from "./frame-agent.ts";
import { t } from "./i18n.ts";
import type { Look } from "./look.ts";
import { Modal } from "./parts.tsx";
import { lastLine, usePopup } from "./popup.ts";
import { withFrameAgent } from "./render.ts";
import { toggleSidebar } from "./stored.ts";

const index = z.number().int().nonnegative();
const text = z.string().max(200_000);
const targetSchema = z.union([z.object({ image: index }), z.object({ hk: index })]);
const channel = z.number().int().min(0).max(255);
const rgbSchema = z.tuple([channel, channel, channel]);
const boxSchema = z.object({
	left: z.number(),
	top: z.number(),
	right: z.number(),
	bottom: z.number(),
});
/**
 * The document's scripts can send messages in the same form, so check the shape before using them
 */
const messageSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("hikidashi:ready") }),
	z.object({ type: z.literal("hikidashi:loaded") }),
	z.object({ type: z.literal("hikidashi:colors"), background: rgbSchema, ink: rgbSchema }),
	z.object({ type: z.literal("hikidashi:open"), key: z.string(), url: z.string() }),
	z.object({
		type: z.literal("hikidashi:selection"),
		anchor: anchorSchema.nullable(),
		box: boxSchema.nullable(),
		items: z.array(z.string()),
	}),
	z.object({ type: z.literal("hikidashi:pick"), key: z.string(), anchor: anchorSchema }),
	z.object({
		type: z.literal("hikidashi:located"),
		boxes: z.record(z.string(), boxSchema),
		hidden: z.array(z.string()),
		contentRight: z.number(),
		max: z.number().nonnegative(),
	}),
	z.object({ type: z.literal("hikidashi:select"), id: z.string().optional() }),
	z.object({ type: z.literal("hikidashi:scrolled"), y: z.number(), max: z.number().nonnegative() }),
	z.object({
		type: z.literal("hikidashi:edit"),
		key: z.string(),
		hk: index,
		index,
		before: text,
		after: text,
		patches: index,
	}),
	z.object({ type: z.literal("hikidashi:dropped") }),
	z.object({ type: z.literal("hikidashi:patched"), patches: index }),
	z.object({ type: z.literal("hikidashi:save-key"), key: z.string(), patches: index }),
	z.object({ type: z.literal("hikidashi:sidebar-key") }),
	z.object({ type: z.literal("hikidashi:settled"), key: z.string(), hks: z.array(z.number()) }),
	z.object({
		type: z.literal("hikidashi:flushed"),
		caret: z.object({ hk: index, at: index }).optional(),
		isBusy: z.boolean(),
	}),
	z.object({ type: z.literal("hikidashi:idle") }),
	z.object({ type: z.literal("hikidashi:uneditable") }),
	z.object({ type: z.literal("hikidashi:edit-image"), key: z.string(), image: index }),
	z.object({
		type: z.literal("hikidashi:drop"),
		key: z.string(),
		target: targetSchema,
		name: z.string().max(500),
		mime: z.string().regex(/^image\/[\w.+-]+$/),
		data: z.instanceof(ArrayBuffer),
	}),
]);

/** Where the items are in the content */
export type Placement = {
	boxes: Record<string, Box>;
	contentRight: number;
	/** Items whose target is out of view, although it is in the content */
	hidden?: string[];
	/** Height of the content, if marks below it could not be scrolled to */
	height?: number;
	/** Proposals that the content does not show completely */
	unseen?: string[];
};
export type FrameHandle = {
	post: (message: ToFrame) => void;
	/** Whether the content is loaded. Until then, the frame ignores messages */
	isLoaded: () => boolean;
	/**
	 * Waits until every edit made in the frame has arrived. skip lists elements waiting for a patch.
	 * Returns the position of the caret if the user is typing in the frame
	 */
	flush: (skip?: number[]) => Promise<{ caret?: Caret | undefined; isBusy?: boolean | undefined }>;
};
export type FrameEvents = {
	onComment: (anchor: Anchor) => void;
	/** Shows the proposals in the selected range together */
	onBatch: (ids: string[], box: Box) => void;
	onLocated: (placement: Placement) => void;
	onColors: (look: Look) => void;
	onSelect: (id: string | undefined) => void;
	onScroll: (y: number) => void;
	onEdit: (edit: Extract<FromFrame, { type: "hikidashi:edit" }>) => void;
	onSaveKey: (patches: number) => void;
	onEditImage: (image: number) => void;
	onDrop: (target: ImageTarget, file: { name: string; mime: string; data: ArrayBuffer }) => void;
	/** The user left an element. hks lists the ones to record in suggestion mode */
	onSettled: (hks: number[]) => void;
	onUneditable: () => void;
	onIdle: () => void;
	/** Text typed while a proposal was being recorded was lost */
	onDropped: () => void;
	onPatched: (patches: number) => void;
};

/**
 * Returns the URL if the link may be opened. Relative links point to local files, so they cannot be
 * opened.
 */
export function externalUrl(value: string): string | undefined {
	if (!URL.canParse(value)) return undefined;
	const url = new URL(value);
	return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : undefined;
}

export function Frame({
	ref,
	html,
	title,
	mode,
	suggesting,
	showEdits,
	items,
	proposals,
	active,
	scrollTo,
	caret,
	events,
	children,
}: {
	ref: Ref<FrameHandle>;
	html: string;
	title: string;
	mode: FrameMode;
	suggesting: boolean;
	/** Whether to highlight what the user typed */
	showEdits: boolean;
	items: FrameItem[];
	/** The items that are proposals the user can decide on */
	proposals: ReadonlySet<string>;
	active: string | undefined;
	scrollTo: number;
	/** Where the user was typing before the content was reloaded */
	caret: RefObject<Caret | undefined>;
	events: FrameEvents;
	/** Shown over the content and scrolled with it */
	children: ReactNode;
}) {
	const frame = useRef<HTMLIFrameElement>(null);
	const layer = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const track = useRef<HTMLDivElement>(null);
	/** The position synced with the frame, and when the scrollbar was last moved */
	const sync = useRef({ y: 0, movedAt: -Infinity });
	const [loaded, setLoaded] = useState(false);
	const [link, setLink] = useState<Link>();
	const [selection, setSelection] = useState<{
		anchor: Anchor | null;
		box: Box;
		items: string[];
	}>();
	const latest = useRef({ events, scrollTo });
	useEffect(() => {
		latest.current = { events, scrollTo };
	});

	const post = (message: ToFrame): void => {
		// The frame's origin is null, so the target has to be "*"
		frame.current?.contentWindow?.postMessage(message, "*");
	};
	const onFlushed =
		useRef<(at: { caret?: Caret | undefined; isBusy?: boolean | undefined }) => void>(undefined);
	const isLoaded = useRef(false);
	useImperativeHandle(
		ref,
		() => ({
			post,
			isLoaded: () => isLoaded.current,
			flush: (skip) =>
				new Promise((done) => {
					onFlushed.current = done;
					post({ type: "hikidashi:flush", skip });
					// If the document's scripts are slow and no reply comes, do not wait forever
					setTimeout(() => done({}), 1000);
				}),
		}),
		[],
	);
	const resize = (max: number): void => {
		track.current?.style.setProperty("height", `calc(100cqh + ${max}px)`);
	};
	/** Reflects scrolling inside the frame in the scrollbar at the right edge of the screen */
	const follow = (y: number): void => {
		// While the user is moving the scrollbar, do not pull it back to a position that arrived late
		if (!scroller.current || performance.now() - sync.current.movedAt < 200) return;
		scroller.current.scrollTop = y;
		sync.current.y = scroller.current.scrollTop;
	};

	useEffect(() => {
		let sent = false;
		const saveKey = crypto.randomUUID();
		const onMessage = (event: MessageEvent<unknown>): void => {
			const target = frame.current?.contentWindow;
			if (!target || event.source !== target) return;
			const parsed = messageSchema.safeParse(event.data);
			if (!parsed.success) return;
			const message = parsed.data;
			const { events: on, scrollTo: y } = latest.current;
			switch (message.type) {
				case "hikidashi:ready":
					if (!sent) target.postMessage({ html: withFrameAgent(html, saveKey) }, "*");
					sent = true;
					break;
				case "hikidashi:loaded":
					setLoaded(true);
					isLoaded.current = true;
					post({ type: "hikidashi:scroll", y });
					break;
				case "hikidashi:colors":
					on.onColors({ background: message.background, ink: message.ink });
					break;
				case "hikidashi:open":
					if (message.key === saveKey) setLink(linkOf(message.url));
					break;
				case "hikidashi:selection":
					setSelection(
						message.box
							? { anchor: message.anchor, box: message.box, items: message.items }
							: undefined,
					);
					break;
				case "hikidashi:pick":
					if (message.key === saveKey) on.onComment(message.anchor);
					break;
				case "hikidashi:located":
					resize(message.max);
					on.onLocated({
						boxes: message.boxes,
						contentRight: message.contentRight,
						hidden: message.hidden,
						height: (scroller.current?.clientHeight ?? 0) + message.max,
					});
					break;
				case "hikidashi:select":
					on.onSelect(message.id);
					break;
				case "hikidashi:scrolled":
					if (layer.current) layer.current.style.transform = `translateY(${-message.y}px)`;
					resize(message.max);
					follow(message.y);
					on.onScroll(message.y);
					break;
				case "hikidashi:edit":
					if (message.key === saveKey) on.onEdit(message);
					break;
				case "hikidashi:settled":
					if (message.key === saveKey) on.onSettled(message.hks);
					break;
				case "hikidashi:flushed":
					onFlushed.current?.(message);
					break;
				case "hikidashi:sidebar-key":
					toggleSidebar();
					break;
				case "hikidashi:save-key":
					if (message.key === saveKey) on.onSaveKey(message.patches);
					break;
				case "hikidashi:edit-image":
					if (message.key === saveKey) on.onEditImage(message.image);
					break;
				case "hikidashi:drop":
					if (message.key === saveKey) on.onDrop(message.target, message);
					break;
				case "hikidashi:dropped":
					on.onDropped();
					break;
				case "hikidashi:idle":
					on.onIdle();
					break;
				case "hikidashi:patched":
					on.onPatched(message.patches);
					break;
				case "hikidashi:uneditable":
					on.onUneditable();
					break;
			}
		};
		window.addEventListener("message", onMessage);
		// Load the frame only after it is possible to receive its messages
		if (frame.current) frame.current.src = "/frame";
		return () => window.removeEventListener("message", onMessage);
	}, [html]);

	useEffect(() => {
		if (loaded) post({ type: "hikidashi:state", mode, suggesting, showEdits, items, active });
	}, [loaded, mode, suggesting, showEdits, items, active]);
	useEffect(() => {
		if (!loaded || mode !== "edit" || !caret.current) return;
		const { activeElement } = document;
		const at = caret.current;
		caret.current = undefined;
		if (activeElement !== document.body && activeElement !== frame.current) return;
		frame.current?.focus();
		post({ type: "hikidashi:caret", caret: at });
	}, [loaded, mode, caret]);

	const clearSelection = (): void => {
		setSelection(undefined);
		post({ type: "hikidashi:clear-selection" });
	};
	const { anchor: selected, items: inSelection = [] } = selection ?? {};
	const chosen = inSelection.filter((id) => proposals.has(id));
	return (
		<div
			ref={scroller}
			data-testid="scroller"
			data-scroller
			className="[container-type:size] min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
			onScroll={(event) => {
				if (event.target !== event.currentTarget) return;
				const y = event.currentTarget.scrollTop;
				if (Math.abs(y - sync.current.y) < 1.5) return;
				sync.current = { y, movedAt: performance.now() };
				post({ type: "hikidashi:scroll-to", y });
			}}
		>
			<div ref={track}>
				{/* With hidden instead of clip, moving the focus could scroll the frame out of place */}
				<div className="sticky top-0 h-[100cqh] overflow-clip">
					<iframe
						ref={frame}
						title={title}
						sandbox="allow-scripts"
						className="h-full w-full bg-white scheme-light"
					/>
					<div
						ref={layer}
						className="pointer-events-none absolute inset-x-0 top-0 *:pointer-events-auto"
					>
						{loaded && children}
						{selection && mode === "read" && (selected || chosen.length > 1) && (
							<SelectionButtons box={selection.box}>
								<BatchButton
									ids={chosen}
									onClick={() => {
										events.onBatch(chosen, selection.box);
										clearSelection();
									}}
								/>
								{selected && (
									<button
										type="button"
										className="btn btn-primary btn-sm shadow-md"
										onClick={() => {
											events.onComment(selected);
											clearSelection();
										}}
									>
										{t("コメントする", "Comment")}
									</button>
								)}
							</SelectionButtons>
						)}
					</div>
				</div>
			</div>
			{link && <LinkDialog link={link} onClose={() => setLink(undefined)} />}
		</div>
	);
}

/** Opens the proposals in the selected range. A single one can be opened with its own mark */
export const BatchButton = ({ ids, onClick }: { ids: string[]; onClick: () => void }) =>
	ids.length > 1 && (
		<button
			type="button"
			className="btn border-base-300 bg-base-100 btn-sm shadow-md"
			title={t("まとめて承認か拒否をする", "Approve or reject them together")}
			onMouseDown={(event) => event.preventDefault()}
			onClick={onClick}
		>
			{t(`${ids.length}件の提案を確認`, `Review ${ids.length} proposals`)}
		</button>
	);

/**
 * Buttons shown below or above the selected range. before, if given, is placed to the left of children
 */
export function SelectionButtons(props: { box: Box; before?: ReactNode; children: ReactNode }) {
	const { box } = props;
	const bar = useRef<HTMLDivElement>(null);
	const main = useRef<HTMLDivElement>(null);
	const place = usePopup(bar, { top: box.top, bottom: box.bottom, near: lastLine(box) });
	useLayoutEffect(() => {
		const parent = bar.current?.offsetParent;
		if (!bar.current || !main.current || !parent) return;
		const most = parent.clientWidth - bar.current.offsetWidth - 8;
		const left = Math.max(8, Math.min(box.right - main.current.offsetLeft, most));
		bar.current.style.left = `${left}px`;
	});
	return (
		<div
			ref={bar}
			className="selection-buttons absolute z-20 flex w-max max-w-[calc(100%-1rem)] flex-wrap gap-1"
			style={place}
		>
			{props.before}
			<div ref={main} className="flex flex-wrap gap-1">
				{props.children}
			</div>
		</div>
	);
}

export type Link = { url: string | undefined; text: string };
export const linkOf = (text: string): Link => ({
	url: externalUrl(text),
	text: text.slice(0, 2000),
});

export function LinkDialog({ link, onClose }: { link: Link; onClose: () => void }) {
	return (
		<Modal
			title={
				link.url
					? t("文書の中のリンクを開きますか？", "Open this link from the document?")
					: t("このリンクは開けません", "This link cannot be opened")
			}
			onClose={onClose}
		>
			<p className="rounded-field bg-base-200 px-3 py-2 font-mono text-[0.8125rem] break-all">
				{link.url ?? link.text}
			</p>
			{!link.url && (
				<p className="mt-3 text-sm">
					{t(
						"開けるのは http、https、mailto のリンクだけです。",
						"Only http, https, and mailto links can be opened.",
					)}
				</p>
			)}
			<div className="modal-action">
				<button type="button" className="btn btn-ghost" onClick={onClose}>
					{link.url ? t("やめる", "Cancel") : t("閉じる", "Close")}
				</button>
				{link.url && (
					<a
						className="btn btn-primary"
						href={link.url}
						target="_blank"
						rel="noopener noreferrer"
						onClick={onClose}
					>
						{t("開く", "Open")}
					</a>
				)}
			</div>
		</Modal>
	);
}
