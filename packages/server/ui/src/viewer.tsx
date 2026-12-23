import { anchorSchema, type Anchor } from "@hikidashi/core";
import {
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
	type ReactNode,
	type Ref,
} from "react";
import { z } from "zod";
import type { Box, FrameItem, FrameMode, FromFrame, ImageTarget, ToFrame } from "./frame-agent.ts";
import { Modal } from "./parts.tsx";
import { toggleSidebar } from "./stored.ts";

const index = z.number().int().nonnegative();
const text = z.string().max(200_000);
const targetSchema = z.union([z.object({ image: index }), z.object({ hk: index })]);
const boxSchema = z.object({
	left: z.number(),
	top: z.number(),
	right: z.number(),
	bottom: z.number(),
});
/** 資料のスクリプトも同じ形で送れるので、形を調べてから使う */
const messageSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("hikidashi:ready") }),
	z.object({ type: z.literal("hikidashi:loaded") }),
	z.object({ type: z.literal("hikidashi:open"), url: z.string() }),
	z.object({
		type: z.literal("hikidashi:selection"),
		anchor: anchorSchema.nullable(),
		box: boxSchema.nullable(),
	}),
	z.object({ type: z.literal("hikidashi:pick"), anchor: anchorSchema }),
	z.object({
		type: z.literal("hikidashi:located"),
		boxes: z.record(z.string(), boxSchema),
		contentRight: z.number(),
		max: z.number().nonnegative(),
	}),
	z.object({ type: z.literal("hikidashi:select"), id: z.string().optional() }),
	z.object({ type: z.literal("hikidashi:scrolled"), y: z.number(), max: z.number().nonnegative() }),
	z.object({ type: z.literal("hikidashi:edit"), hk: index, index, before: text, after: text }),
	z.object({ type: z.literal("hikidashi:save-key") }),
	z.object({ type: z.literal("hikidashi:sidebar-key") }),
	z.object({ type: z.literal("hikidashi:settled"), hks: z.array(z.number()) }),
	z.object({ type: z.literal("hikidashi:flushed") }),
	z.object({ type: z.literal("hikidashi:uneditable") }),
	z.object({ type: z.literal("hikidashi:edit-image"), image: index }),
	z.object({
		type: z.literal("hikidashi:drop"),
		target: targetSchema,
		name: z.string().max(500),
		mime: z.string().regex(/^image\/[\w.+-]+$/),
		data: z.instanceof(ArrayBuffer),
	}),
]);

export type FrameHandle = {
	post: (message: ToFrame) => void;
	/** 枠の中でした書き換えが、すべて届くまで待つ */
	flush: () => Promise<void>;
};
export type FrameEvents = {
	onComment: (anchor: Anchor) => void;
	onLocated: (boxes: Record<string, Box>, contentRight: number) => void;
	onSelect: (id: string | undefined) => void;
	onScroll: (y: number) => void;
	onEdit: (edit: Extract<FromFrame, { type: "hikidashi:edit" }>) => void;
	onSaveKey: () => void;
	onEditImage: (image: number) => void;
	onDrop: (target: ImageTarget, file: { name: string; mime: string; data: ArrayBuffer }) => void;
	/** 提案モードで、書き換えた要素を離れた */
	onSettled: (hks: number[]) => void;
	onUneditable: () => void;
};

/** 開いてよいリンクなら URL を返す。相対リンクは手元のファイルを指すので開けない。 */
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
	items,
	active,
	scrollTo,
	events,
	children,
}: {
	ref: Ref<FrameHandle>;
	html: string;
	title: string;
	mode: FrameMode;
	suggesting: boolean;
	items: FrameItem[];
	active: string | undefined;
	scrollTo: number;
	events: FrameEvents;
	/** 本文に重ねて、一緒にスクロールするもの */
	children: ReactNode;
}) {
	const frame = useRef<HTMLIFrameElement>(null);
	const layer = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const track = useRef<HTMLDivElement>(null);
	/** 枠に合わせた位置と、最後にスクロールバーを動かした時刻 */
	const sync = useRef({ y: 0, movedAt: -Infinity });
	const [loaded, setLoaded] = useState(false);
	const [link, setLink] = useState<Link>();
	const [selection, setSelection] = useState<{ anchor: Anchor; box: Box }>();
	const latest = useRef({ events, scrollTo });
	useEffect(() => {
		latest.current = { events, scrollTo };
	});

	const post = (message: ToFrame): void => {
		// 枠の origin は null なので、宛先は "*" にする
		frame.current?.contentWindow?.postMessage(message, "*");
	};
	const onFlushed = useRef<() => void>(undefined);
	useImperativeHandle(
		ref,
		() => ({
			post,
			flush: () =>
				new Promise((done) => {
					onFlushed.current = done;
					post({ type: "hikidashi:flush" });
					// 資料のスクリプトが重く、返事がないときは待ち続けない
					setTimeout(done, 1000);
				}),
		}),
		[],
	);
	const resize = (max: number): void => {
		track.current?.style.setProperty("height", `calc(100cqh + ${max}px)`);
	};
	/** 枠の中のスクロールを、画面の右端のスクロールバーに反映する */
	const follow = (y: number): void => {
		// 動かしている途中に、遅れて届いた位置へ引き戻さない
		if (!scroller.current || performance.now() - sync.current.movedAt < 200) return;
		scroller.current.scrollTop = y;
		sync.current.y = scroller.current.scrollTop;
	};

	useEffect(() => {
		let sent = false;
		const onMessage = (event: MessageEvent<unknown>): void => {
			const target = frame.current?.contentWindow;
			if (!target || event.source !== target) return;
			const parsed = messageSchema.safeParse(event.data);
			if (!parsed.success) return;
			const message = parsed.data;
			const { events: on, scrollTo: y } = latest.current;
			switch (message.type) {
				case "hikidashi:ready":
					if (!sent) target.postMessage({ html }, "*");
					sent = true;
					break;
				case "hikidashi:loaded":
					setLoaded(true);
					post({ type: "hikidashi:scroll", y });
					break;
				case "hikidashi:open":
					setLink(linkOf(message.url));
					break;
				case "hikidashi:selection":
					setSelection(
						message.anchor && message.box
							? { anchor: message.anchor, box: message.box }
							: undefined,
					);
					break;
				case "hikidashi:pick":
					on.onComment(message.anchor);
					break;
				case "hikidashi:located":
					resize(message.max);
					on.onLocated(message.boxes, message.contentRight);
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
					on.onEdit(message);
					break;
				case "hikidashi:settled":
					on.onSettled(message.hks);
					break;
				case "hikidashi:flushed":
					onFlushed.current?.();
					break;
				case "hikidashi:sidebar-key":
					toggleSidebar();
					break;
				case "hikidashi:save-key":
					on.onSaveKey();
					break;
				case "hikidashi:edit-image":
					on.onEditImage(message.image);
					break;
				case "hikidashi:drop":
					on.onDrop(message.target, message);
					break;
				case "hikidashi:uneditable":
					on.onUneditable();
					break;
			}
		};
		window.addEventListener("message", onMessage);
		// 受け取る準備をしてから枠を読み込む
		if (frame.current) frame.current.src = "/frame";
		return () => window.removeEventListener("message", onMessage);
	}, [html]);

	useEffect(() => {
		if (loaded) post({ type: "hikidashi:state", mode, suggesting, items, active });
	}, [loaded, mode, suggesting, items, active]);

	return (
		<div
			ref={scroller}
			data-testid="scroller"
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
				<div className="sticky top-0 h-[100cqh] overflow-hidden">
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
						{selection && mode === "read" && (
							<SelectionButtons box={selection.box}>
								<button
									type="button"
									className="btn btn-primary btn-sm shadow-md"
									onClick={() => {
										events.onComment(selection.anchor);
										setSelection(undefined);
										post({ type: "hikidashi:clear-selection" });
									}}
								>
									コメントする
								</button>
							</SelectionButtons>
						)}
					</div>
				</div>
			</div>
			{link && <LinkDialog link={link} onClose={() => setLink(undefined)} />}
		</div>
	);
}

/** 選んだ範囲のすぐ下に出すボタン。before があれば、children の左に並べる */
export function SelectionButtons(props: { box: Box; before?: ReactNode; children: ReactNode }) {
	const { box } = props;
	const bar = useRef<HTMLDivElement>(null);
	const main = useRef<HTMLDivElement>(null);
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
			className="selection-buttons absolute z-20 flex w-max gap-1"
			style={{ top: box.bottom + 8 }}
		>
			{props.before}
			<div ref={main} className="flex gap-1">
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
			title={link.url ? "資料の中のリンクを開きますか？" : "このリンクは開けません"}
			onClose={onClose}
		>
			<p className="rounded-field bg-base-200 px-3 py-2 font-mono text-[0.8125rem] break-all">
				{link.url ?? link.text}
			</p>
			{!link.url && (
				<p className="mt-3 text-sm">開けるのは http、https、mailto のリンクだけです。</p>
			)}
			<div className="modal-action">
				<button type="button" className="btn btn-ghost" onClick={onClose}>
					閉じる
				</button>
				{link.url && (
					<a
						className="btn btn-primary"
						href={link.url}
						target="_blank"
						rel="noopener noreferrer"
						onClick={onClose}
					>
						開く
					</a>
				)}
			</div>
		</Modal>
	);
}
