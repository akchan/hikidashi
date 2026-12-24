import { locateEdit, type Anchor, type Comment, type Edit, type Proposal } from "@hikidashi/core";
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { send, useAction, type Files, type LoadedVersion } from "./api.ts";
import type { Change as VersionChange } from "./changes.ts";
import type { Box } from "./frame-agent.ts";
import { useSteady } from "./hold.ts";
import { Author, Change, Composer, ErrorNote, Time } from "./parts.tsx";
import { useColor, whoStyle } from "./people.ts";

export type Note =
	| { kind: "comment"; id: string; comment: Comment }
	| { kind: "proposal"; id: string; proposal: Proposal }
	| { kind: "change"; id: string; change: VersionChange }
	| { kind: "new"; id: string; anchor: Anchor };

export type NoteContext = {
	documentId: string;
	version: LoadedVersion | undefined;
	proposalFiles: Files | undefined;
	stale: Set<string>;
	readOnly: boolean;
	/** 変更前と変更後が、本文に重ねて示されている提案か */
	isInText: (proposal: Proposal) => boolean;
	onClose: () => void;
};

/** 理由があれば理由、なければ変更の内容を短く表す */
export function summaryOf({ reason, edit }: Proposal): string {
	if (reason) return reason;
	if (!edit) return "画像の差し替え";
	return edit.after || `「${edit.before}」を削除`;
}

/** リンク先やタグのように、画面には文字として出ない部分 */
const unseen = (text: string): string => (text.match(/<[^>]*>|\]\([^)\n]*\)/g) ?? []).join("\n");
/** 本文の印だけでは分からない変更があるか */
function hasUnseen(content: string, edit: Edit): boolean {
	const at = locateEdit(content, edit);
	// リンク先だけを変える提案もあるので、本文全体で比べる
	return (
		"matches" in at ||
		unseen(content) !== unseen(content.slice(0, at.start) + edit.after + content.slice(at.end))
	);
}

const GAP = 8;
const CARD = 336;
const MARK = 24;
/** 右上のボタンが重なる範囲。ここに来るマークは、ボタンの下まで下げる */
const TOOLS = { width: 440, height: 52 };

/** 本文の該当箇所の右に吹き出しのマークを置き、選んだものだけを該当箇所のすぐ下に開く */
export function Notes({
	notes,
	boxes,
	contentRight,
	active,
	onActivate,
	context,
}: {
	notes: Note[];
	boxes: Record<string, Box>;
	contentRight: number;
	active: string | undefined;
	onActivate: (id: string) => void;
	context: NoteContext;
}) {
	const layer = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	useLayoutEffect(() => {
		const element = layer.current;
		if (!element) return undefined;
		const measure = (): void => setWidth(element.clientWidth);
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		measure();
		return () => observer.disconnect();
	}, []);

	const placed = notes
		.flatMap((note) => {
			const box = boxes[note.id];
			return box ? [{ note, box }] : [];
		})
		.sort((a, b) => a.box.top - b.box.top || a.box.left - b.box.left);
	const markLeft = Math.min(contentRight + 6, width - MARK - 4);
	let below = markLeft + MARK > width - TOOLS.width ? TOOLS.height : 0;
	return (
		<div
			ref={layer}
			className="pointer-events-none! absolute inset-x-0 top-0 *:pointer-events-auto"
		>
			{width > 0 &&
				placed.map(({ note, box }) => {
					const isActive = note.id === active;
					const hasMark =
						note.kind === "comment" || (note.kind === "proposal" && !note.proposal.mine);
					if (!hasMark && !isActive) return null;
					// 同じ行に並ぶマークが重ならないように、少しずつ下げる
					const top = Math.max(box.top, below);
					if (hasMark) below = top + MARK + 2;
					// マークのあるものは、その真下に右をそろえて開く
					const right = hasMark ? markLeft + MARK - CARD : box.left;
					const left = Math.max(GAP, Math.min(right, width - CARD - GAP));
					return (
						<div key={note.id} className="contents *:pointer-events-auto">
							{hasMark && (
								<Bubble
									note={note}
									open={isActive}
									style={{ top, left: markLeft }}
									onClick={() => (isActive ? context.onClose() : onActivate(note.id))}
								/>
							)}
							{isActive && (
								<div className="absolute z-10" style={{ top: box.bottom + GAP, left, width: CARD }}>
									<OpenNote note={note} context={context} />
								</div>
							)}
						</div>
					);
				})}
		</div>
	);
}

/** コメントや提案があることを示す、小さな吹き出し。色は最後に書いた人に合わせる */
function Bubble({
	note,
	open,
	style,
	onClick,
}: {
	note: Note;
	open: boolean;
	style: CSSProperties;
	onClick: () => void;
}) {
	const last = note.kind === "comment" ? note.comment.replies.at(-1) : undefined;
	const { name, mine } = last ? { name: last.author, mine: last.mine } : author(note);
	const text =
		note.kind === "comment"
			? (last?.body ?? note.comment.body)
			: note.kind === "proposal"
				? summaryOf(note.proposal)
				: "";
	const ink = "color-mix(in oklab, rgb(var(--who)) 82%, var(--color-base-content))";
	return (
		<button
			type="button"
			className="absolute grid size-6 cursor-pointer place-items-center rounded-field hover:bg-base-content/10"
			style={{ ...whoStyle(useColor(name, mine)), ...style }}
			title={`${label(note)}：${text.slice(0, 120)}`}
			aria-label={`${label(note)}を開く：${text.slice(0, 120)}`}
			aria-expanded={open}
			onClick={onClick}
		>
			<svg viewBox="0 0 16 16" className="size-4.5" aria-hidden="true">
				<path
					d="M2.5 3h11v8H7.5l-3 2.5V11h-2z"
					fill={open ? ink : "rgb(var(--who) / 0.2)"}
					stroke={ink}
					strokeWidth="1.4"
					strokeLinejoin="round"
				/>
			</svg>
		</button>
	);
}

function author(note: Note): { name: string; mine: boolean } {
	if (note.kind === "comment") return { name: note.comment.author, mine: note.comment.mine };
	if (note.kind === "proposal") return { name: note.proposal.author, mine: note.proposal.mine };
	if (note.kind === "change") return { name: note.change.author, mine: note.change.mine };
	return { name: "自分", mine: true };
}
const label = (note: Note): string =>
	note.kind === "proposal" ? "提案" : note.kind === "change" ? "変更" : "コメント";

function OpenNote({ note, context }: { note: Note; context: NoteContext }) {
	return (
		<section
			aria-label={label(note)}
			// 提案は中の文章がそれぞれスクロールする。全体を区切ると、ボタンの説明が端で切れる
			className={`${note.kind === "proposal" ? "" : "max-h-[70vh] overflow-y-auto"} rounded-box border border-base-300 bg-base-100 p-3 shadow-lg`}
			onKeyDown={(event) => event.key === "Escape" && context.onClose()}
		>
			<NoteBody note={note} context={context} />
		</section>
	);
}

/** 吹き出しと、履歴などの一覧の両方で使う中身 */
export function NoteBody({ note, context }: { note: Note; context: NoteContext }) {
	if (note.kind === "comment") return <CommentBody comment={note.comment} />;
	if (note.kind === "proposal") return <ProposalBody proposal={note.proposal} context={context} />;
	if (note.kind === "new") return <NewComment anchor={note.anchor} context={context} />;
	return (
		<>
			<Row>
				<Author {...author(note)} />
				<CloseButton onClick={context.onClose} />
			</Row>
			<Who {...author(note)}>
				<Change before={note.change.before} after={note.change.after} />
			</Who>
		</>
	);
}

/** 中の変更箇所を、その人の色で示す */
export const Who = ({
	name,
	mine,
	children,
}: {
	name: string;
	mine: boolean;
	children: ReactNode;
}) => <div style={whoStyle(useColor(name, mine))}>{children}</div>;
const Row = ({ children }: { children: ReactNode }) => (
	<div className="mb-2 flex items-center justify-between gap-3 text-xs">{children}</div>
);
const CloseButton = ({ onClick }: { onClick: () => void }) => (
	<button
		type="button"
		className="btn btn-square btn-ghost btn-xs -my-1 -mr-1 text-base text-base-content/60"
		aria-label="閉じる"
		onClick={onClick}
	>
		×
	</button>
);
export const Body = ({ text }: { text: string }) => (
	<p className="text-[0.8125rem] leading-relaxed wrap-anywhere whitespace-pre-wrap">{text}</p>
);

export function NewComment({ anchor, context }: { anchor: Anchor | null; context: NoteContext }) {
	const comment = useAction((body: string) =>
		send("POST", `/api/documents/${context.documentId}/comments`, { body, anchor }),
	);
	return (
		<>
			<Composer
				label={anchor ? "コメントを書く" : "文書全体へのコメントを書く"}
				submit="コメントする"
				pending={comment.isPending}
				autoFocus={anchor !== null}
				{...(anchor ? { onCancel: context.onClose } : {})}
				onSubmit={(body) => comment.mutateAsync(body).then(() => anchor && context.onClose())}
			/>
			<ErrorNote error={comment.error} />
		</>
	);
}

function CommentBody({ comment: c }: { comment: Comment }) {
	const resolve = useAction((resolved: boolean) =>
		send("PUT", `/api/comments/${c.id}/resolved`, { resolved }),
	);
	const reply = useAction((body: string) =>
		send("POST", `/api/comments/${c.id}/replies`, { body }),
	);
	const isOpen = c.resolvedAt === null;
	return (
		<>
			<Row>
				<Author name={c.author} mine={c.mine} />
				<span className="flex items-center gap-2 text-base-content/60">
					<Time at={c.createdAt} />
				</span>
			</Row>
			<Body text={c.body} />
			{c.replies.length > 0 && (
				<ul className="mt-3 flex flex-col gap-3">
					{c.replies.map((r) => (
						<li key={r.id} className="border-t border-base-300 pt-3">
							<Row>
								<Author name={r.author} mine={r.mine} />
								<span className="text-base-content/60">
									<Time at={r.createdAt} />
								</span>
							</Row>
							<Body text={r.body} />
						</li>
					))}
				</ul>
			)}
			<div className="mt-3 flex flex-col gap-2">
				{isOpen && (
					<Composer
						label="返信を書く"
						submit="返信する"
						pending={reply.isPending}
						onSubmit={(body) => reply.mutateAsync(body)}
					/>
				)}
				<div className="flex items-center justify-between">
					<button
						type="button"
						className="btn btn-sm"
						disabled={resolve.isPending}
						onClick={() => resolve.mutate(isOpen)}
					>
						{isOpen ? "解決にする" : "未処理に戻す"}
					</button>
					<span className="text-xs text-base-content/60">版{c.version}で記入</span>
				</div>
			</div>
			<ErrorNote error={reply.error ?? resolve.error} />
		</>
	);
}

function ProposalBody({ proposal: p, context }: { proposal: Proposal; context: NoteContext }) {
	const { version, proposalFiles, stale, readOnly, isInText } = context;
	const decide = useAction((decision: "approved" | "rejected") =>
		send("POST", `/api/proposals/${p.id}/decision`, { decision }),
	);
	const isPending = p.status === "pending";
	const isStale = isPending && stale.has(p.id);
	// 本文を見れば分かる変更は、ここでは繰り返さない
	const isShown = isPending && isInText(p);
	return (
		<>
			<Row>
				<Author name={p.author} mine={p.mine} />
				<span className="flex items-center gap-2 text-base-content/60">
					{!isPending && (
						<span
							className={`font-semibold ${p.status === "approved" ? "text-success" : "text-base-content/70"}`}
						>
							{p.status === "approved" ? `承認（版${p.resultVersion}）` : "拒否"}
						</span>
					)}
					<Time at={p.decidedAt ?? p.createdAt} />
				</span>
			</Row>
			{p.reason && (
				<div className="max-h-40 overflow-y-auto">
					<Body text={p.reason} />
				</div>
			)}
			<div className="mt-2 flex flex-col gap-2 empty:hidden">
				{p.edit && (!isShown || hasUnseen(version?.content ?? "", p.edit)) && (
					<Who name={p.author} mine={p.mine}>
						<Change {...p.edit} />
					</Who>
				)}
				{(isShown ? [] : p.assets).map((asset) => (
					<ImageChange
						key={asset.ref}
						name={asset.ref}
						before={version?.files.get(asset.ref)?.url}
						after={proposalFiles?.get(asset.hash)?.url}
						compare={isPending && p.edit === null}
					/>
				))}
			</div>
			{isStale && (
				<p className="mt-2 text-xs leading-relaxed">
					本文が変わり、対象の箇所が見つかりません。このままでは承認できません。
				</p>
			)}
			{isPending && !readOnly && (
				<Decision stale={isStale} pending={decide.isPending} onDecide={decide.mutate} />
			)}
			<ErrorNote error={decide.error} />
		</>
	);
}

function Decision({
	stale,
	pending,
	onDecide,
}: {
	stale: boolean;
	pending: boolean;
	onDecide: (decision: "approved" | "rejected") => void;
}) {
	const row = useRef<HTMLDivElement>(null);
	const { steady, isSteady } = useSteady(row);
	const decide = (decision: "approved" | "rejected") => () => {
		if (isSteady()) onDecide(decision);
	};
	return (
		<div ref={row} className="mt-3 flex items-center gap-2">
			<DecisionButton
				label="承認"
				path="M3 8.5 6.5 12 13 4.5"
				className="btn-primary"
				held={!steady}
				disabled={pending || stale}
				onClick={decide("approved")}
			/>
			<DecisionButton
				label="拒否"
				path="M4 4l8 8M12 4l-8 8"
				held={!steady}
				disabled={pending}
				onClick={decide("rejected")}
			/>
		</div>
	);
}

function DecisionButton({
	label,
	path,
	className = "",
	held,
	disabled,
	onClick,
}: {
	label: string;
	path: string;
	className?: string;
	/** 出た直後か動いた直後で、まだ押せない */
	held: boolean;
	disabled: boolean;
	onClick: () => void;
}) {
	return (
		<span className="tooltip tooltip-bottom" data-tip={label}>
			<button
				type="button"
				aria-label={label}
				className={`btn btn-square btn-sm ${className}`}
				disabled={disabled}
				// disabled にすると、キーボードで選んでいたボタンから外れてしまう
				aria-disabled={held}
				onClick={onClick}
			>
				<svg viewBox="0 0 16 16" className="size-4 fill-none stroke-current" aria-hidden="true">
					<path d={path} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
				</svg>
			</button>
		</span>
	);
}

function ImageChange({
	name,
	before,
	after,
	compare,
}: {
	name: string;
	before: string | undefined;
	after: string | undefined;
	compare: boolean;
}) {
	const picture = (caption: string, url: string | undefined) => (
		<figure className="min-w-0 flex-1">
			<div className="grid aspect-4/3 place-items-center overflow-hidden rounded-field border border-base-300 bg-base-200">
				{url && (
					<img
						src={url}
						alt={`${caption}：${name}`}
						className="max-h-full max-w-full object-contain"
					/>
				)}
			</div>
			<figcaption className="mt-1 text-xs text-base-content/60">{caption}</figcaption>
		</figure>
	);
	return (
		<div className="flex gap-2">
			{compare && picture("変更前", before)}
			{picture(compare ? "変更後" : "画像", after)}
		</div>
	);
}
