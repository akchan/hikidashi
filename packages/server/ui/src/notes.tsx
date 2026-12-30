import {
	conflictsAmong,
	decidedSchema,
	locateEdit,
	type Anchor,
	type Comment,
	type Decided,
	type Decisions,
	type Edit,
	type Proposal,
} from "@hikidashi/core";
import { visibleLines } from "@hikidashi/core/html";
import {
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
	type ReactNode,
} from "react";
import { send, useAction, type Files, type LoadedVersion } from "./api.ts";
import type { Change as VersionChange } from "./changes.ts";
import type { Placement } from "./viewer.tsx";
import { count, t } from "./i18n.ts";
import type { Box } from "./frame-agent.ts";
import { useSteady } from "./hold.ts";
import { Author, Change, Composer, ErrorNote, Time } from "./parts.tsx";
import { useColor, whoStyle } from "./people.ts";
import { lastLine, usePopup, type PopupTarget } from "./popup.ts";

export type Note =
	| { kind: "comment"; id: string; comment: Comment }
	| { kind: "proposal"; id: string; proposal: Proposal }
	| { kind: "change"; id: string; change: VersionChange }
	| { kind: "new"; id: string; anchor: Anchor }
	| { kind: "batch"; id: string; proposals: Proposal[]; range: SelectedRange };
/**
 * The range that was selected to open proposals together. nearest is the proposal closest to its
 * end, and shows how far the content has moved since then
 */
export type SelectedRange = { box: Box; nearest: { id: string; top: number } | undefined };

export type NoteContext = {
	documentId: string;
	version: LoadedVersion | undefined;
	proposalFiles: Files | undefined;
	stale: Set<string>;
	readOnly: boolean;
	isHtml: boolean;
	/** Whether the proposal's before and after text is shown over the content */
	isInText: (proposal: Proposal) => boolean;
	onClose: () => void;
	/** Called after a proposal or comment is dealt with. undo makes it pending again */
	onDone: (message: string, undo: () => Promise<unknown>) => void;
};

/** Returns the reason if there is one, or a short description of the change otherwise */
export function summaryOf(proposal: Proposal, isHtml: boolean): string {
	const { reason, edit, assets } = proposal;
	if (reason) return reason;
	if (!edit) return t("画像の差し替え", "Image replaced");
	const [before, after] = [edit.before, edit.after].map((source) =>
		isHtml
			? visibleLines(source).join(" ")
			: source.replace(assets.length > 0 ? /!\[[^\]]*\]\([^)]*\)/g : "", "").trim(),
	);
	if (assets.length > 0 && (isHtml ? before === after : isImageOnly(proposal)))
		return t("画像の追加", "Image added");
	if (after) return after;
	if (assets.length > 0) return t("画像の追加", "Image added");
	if (before) return t(`「${before}」を削除`, `Delete “${before}”`);
	// Nothing visible changes
	const isRemoved = edit.after === "";
	const source = isRemoved ? edit.before : edit.after;
	if (/\n|<br\b/i.test(source))
		return isRemoved ? t("改行の削除", "Line break deleted") : t("改行の追加", "Line break added");
	if (source.trim() !== "") return t("タグの変更", "Tags changed");
	return isRemoved ? t("空白の削除", "Space deleted") : t("空白の追加", "Space added");
}

/** Parts that do not appear as text in the UI, such as link targets and tags */
const unseen = (text: string): string => (text.match(/<[^>]*>|\]\([^)\n]*\)/g) ?? []).join("\n");
/** Whether a proposal for a Markdown document does nothing but add its images */
const isImageOnly = ({ edit, assets }: Proposal): boolean =>
	edit !== null &&
	assets.length > 0 &&
	edit.before.trim() ===
		edit.after
			.replace(/!\[[^\]\n]*\]\(<?([^)<>\s]*)>?\)/g, (markup, ref: string) =>
				assets.some((a) => a.ref === ref) ? "" : markup,
			)
			.trim();
/** Whether the proposal contains changes that the marks in the content do not reveal */
function hasUnseen(content: string, edit: Edit): boolean {
	const at = locateEdit(content, edit);
	// Some proposals change only a link target, so compare the whole content
	return (
		"matches" in at ||
		unseen(content) !== unseen(content.slice(0, at.start) + edit.after + content.slice(at.end))
	);
}

const movedBox = ({ box, nearest }: SelectedRange, boxes: Placement["boxes"]): Box => {
	const now = nearest && boxes[nearest.id];
	const shift = now ? now.top - nearest.top : 0;
	return { ...box, top: box.top + shift, bottom: box.bottom + shift };
};
const hasMark = (note: Note): boolean => note.kind === "comment" || note.kind === "proposal";
const GAP = 8;
const CARD = 336;
const MARK = 24;
/**
 * Places bubble marks to the right of their targets in the content, and opens only the selected
 * one, right below its target
 */
export function Notes({
	notes,
	placement: { boxes, contentRight, hidden, height },
	active,
	onActivate,
	context,
}: {
	notes: Note[];
	placement: Placement;
	active: string | undefined;
	onActivate: (id: string) => void;
	context: NoteContext;
}) {
	const layer = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	/**
	 * Area covered by the buttons at the top right. Marks that fall inside it are moved down below the
	 * buttons
	 */
	const [covered, setCovered] = useState({ left: Infinity, bottom: 0 });
	useLayoutEffect(() => {
		const element = layer.current;
		if (!element) return undefined;
		const tools = element.closest("main")?.querySelector("[data-tools]");
		const measure = (): void => {
			setWidth(element.clientWidth);
			const main = tools?.closest("main")?.getBoundingClientRect();
			// On a narrow screen the buttons take up two rows
			const boxes = [...(tools?.children ?? [])]
				.map((e) => e.getBoundingClientRect())
				.filter((b) => b.width > 0);
			if (!main || boxes.length === 0) return;
			setCovered({
				left: Math.min(...boxes.map((b) => b.left)) - main.left,
				bottom: Math.max(...boxes.map((b) => b.bottom)) - main.top,
			});
		};
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		if (tools) observer.observe(tools);
		measure();
		return () => observer.disconnect();
	}, []);

	const placed = notes
		.flatMap((note) => {
			const box = note.kind === "batch" ? movedBox(note.range, boxes) : boxes[note.id];
			return box ? [{ note, box }] : [];
		})
		.sort((a, b) => a.box.top - b.box.top || a.box.left - b.box.left);
	const markLeft = Math.min(contentRight + 6, width - MARK - 4);
	const highest = markLeft + MARK > covered.left ? covered.bottom + 3 : 0;
	let below = highest;
	// Shift marks on the same line down a little so that they do not overlap
	const tops = placed.map(({ note, box }) => {
		const top = Math.max(box.top, below);
		if (hasMark(note)) below = top + MARK + 2;
		return top;
	});
	// Marks below the end of the content could not be reached, so shift them back up
	let above = (height ?? Infinity) - 2;
	for (const [i, { note }] of [...placed.entries()].toReversed()) {
		if (!hasMark(note)) continue;
		const top = Math.min(tops[i] ?? 0, above - MARK);
		tops[i] = top;
		above = top - 2;
	}
	// If there are too many for the height of the content, let them overlap evenly
	if (above + 2 < highest && height !== undefined) {
		const marks = [...placed.entries()].filter(([, { note }]) => hasMark(note));
		const gap = Math.max(0, height - 2 - MARK - highest) / Math.max(1, marks.length - 1);
		for (const [order, [i]] of marks.entries()) tops[i] = highest + gap * order;
	}
	return (
		<div
			ref={layer}
			data-notes
			className="pointer-events-none! absolute inset-x-0 top-0 *:pointer-events-auto"
		>
			{width > 0 &&
				placed.map(({ note, box }, i) => {
					const isActive = note.id === active;
					const isMarked = hasMark(note);
					if (!isMarked && !isActive) return null;
					const top = tops[i] ?? box.top;
					// If there is a mark, open the card directly below it with the right edges aligned
					const right = isMarked ? markLeft + MARK - CARD : box.left;
					const left = Math.max(GAP, Math.min(right, width - CARD - GAP));
					const isHidden =
						note.kind === "batch"
							? note.proposals.every((p) => hidden?.includes(p.id))
							: hidden?.includes(note.id);
					return (
						<div
							key={note.id}
							className={`contents *:pointer-events-auto ${isHidden ? "invisible" : ""}`}
						>
							{isMarked && (
								<Bubble
									note={note}
									open={isActive}
									isHtml={context.isHtml}
									style={{ top, left: markLeft }}
									onClick={() => (isActive ? context.onClose() : onActivate(note.id))}
								/>
							)}
							{isActive && (
								<Popup
									// Do not cover the mark, which may have been shifted down
									top={isMarked ? Math.min(box.top, top) : box.top}
									bottom={Math.max(box.bottom, isMarked ? top + MARK - 6 : 0)}
									near={isMarked ? { top, bottom: top + MARK - 6 } : lastLine(box)}
									left={left}
								>
									<OpenNote note={note} context={context} />
								</Popup>
							)}
						</div>
					);
				})}
		</div>
	);
}

function Popup({
	left,
	children,
	...target
}: PopupTarget & {
	left: number;
	children: ReactNode;
}) {
	const popup = useRef<HTMLDivElement>(null);
	const place = usePopup(popup, target);
	return (
		<div
			ref={popup}
			className="absolute z-10 flex flex-col"
			style={{ ...place, left, width: CARD }}
		>
			{children}
		</div>
	);
}

/**
 * Small bubble showing that there is a comment or proposal. Uses the color of the person who wrote
 * last
 */
function Bubble({
	note,
	open,
	isHtml,
	style,
	onClick,
}: {
	note: Note;
	open: boolean;
	isHtml: boolean;
	style: CSSProperties;
	onClick: () => void;
}) {
	const last = note.kind === "comment" ? note.comment.replies.at(-1) : undefined;
	const { name, mine } = last ? { name: last.author, mine: last.mine } : authorOf(note);
	const text =
		note.kind === "comment"
			? (last?.body ?? note.comment.body)
			: note.kind === "proposal"
				? summaryOf(note.proposal, isHtml)
				: "";
	const ink = "color-mix(in oklab, rgb(var(--who)) 82%, var(--color-base-content))";
	return (
		<button
			type="button"
			className="absolute grid size-6 cursor-pointer place-items-center rounded-field hover:bg-base-content/10"
			style={{ ...whoStyle(useColor(name, mine)), ...style }}
			title={`${label(note)}${t("：", ": ")}${text.slice(0, 120)}`}
			aria-label={t(
				`${label(note)}を開く：${text.slice(0, 120)}`,
				`Open ${label(note).toLowerCase()}: ${text.slice(0, 120)}`,
			)}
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

export function authorOf(note: Note): { name: string; mine: boolean } {
	if (note.kind === "comment") return { name: note.comment.author, mine: note.comment.mine };
	if (note.kind === "proposal") return { name: note.proposal.author, mine: note.proposal.mine };
	if (note.kind === "change") return { name: note.change.author, mine: note.change.mine };
	return { name: "user", mine: true };
}
const countOf = (n: number): string => t(`提案 ${n}件`, count(n, "proposal"));
const label = (note: Note): string => {
	if (note.kind === "proposal") return t("提案", "Proposal");
	if (note.kind === "change") return t("変更", "Change");
	if (note.kind === "batch") return countOf(note.proposals.length);
	const isWhole = note.kind === "comment" && note.comment.anchor === null;
	return isWhole ? t("文書全体へのコメント", "Comment on the document") : t("コメント", "Comment");
};

function OpenNote({ note, context }: { note: Note; context: NoteContext }) {
	return (
		<section
			aria-label={label(note)}
			// In a proposal, only the part above the buttons scrolls. Scrolling the whole card would clip the
			// button tooltips at its edge
			className={`${note.kind === "proposal" ? "flex flex-col" : note.kind === "batch" ? "flex max-h-[70vh] flex-col" : "max-h-[70vh] overflow-y-auto"} min-h-0 rounded-box border border-base-300 bg-base-100 p-3 shadow-lg`}
		>
			<NoteBody note={note} context={context} />
		</section>
	);
}

/** Contents shared by the bubbles and lists such as the history */
export function NoteBody({ note, context }: { note: Note; context: NoteContext }) {
	if (note.kind === "comment") return <CommentBody comment={note.comment} context={context} />;
	if (note.kind === "proposal") return <ProposalBody proposal={note.proposal} context={context} />;
	if (note.kind === "new") return <NewComment anchor={note.anchor} context={context} />;
	if (note.kind === "batch") return <BatchBody proposals={note.proposals} context={context} />;
	return (
		<>
			<Row>
				<Author {...authorOf(note)} />
				<CloseButton onClick={context.onClose} />
			</Row>
			<Change before={note.change.before} after={note.change.after} isHtml={context.isHtml} />
		</>
	);
}

const Row = ({ children }: { children: ReactNode }) => (
	<div className="mb-2 flex items-center justify-between gap-3 text-xs">{children}</div>
);
const CloseButton = ({ onClick }: { onClick: () => void }) => (
	<button
		type="button"
		className="btn btn-square btn-ghost btn-xs -my-1 -mr-1 text-base text-base-content/60"
		aria-label={t("閉じる", "Close")}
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
				label={
					anchor
						? t("コメントを書く", "Write a comment")
						: t("文書全体へのコメントを書く", "Comment on the whole document")
				}
				submit={t("コメントする", "Comment")}
				pending={comment.isPending}
				autoFocus={anchor !== null}
				{...(anchor ? { onCancel: context.onClose } : {})}
				onSubmit={(body) => comment.mutateAsync(body).then(() => anchor && context.onClose())}
			/>
			<ErrorNote error={comment.error} />
		</>
	);
}

export const Replies = ({ replies }: { replies: Comment["replies"] }) =>
	replies.length > 0 && (
		<ul className="mt-3 flex flex-col gap-3">
			{replies.map((r) => (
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
	);

function CommentBody({ comment: c, context }: { comment: Comment; context: NoteContext }) {
	const mark = (resolved: boolean) => send("PUT", `/api/comments/${c.id}/resolved`, { resolved });
	const resolve = useAction(async (resolved: boolean) => {
		await mark(resolved);
		if (resolved)
			context.onDone(t("コメントを済みにしました。", "Comment marked as done."), () => mark(false));
	});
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
			<Replies replies={c.replies} />
			<div className="mt-3 flex flex-col gap-2">
				{isOpen && (
					<Composer
						label={t("返信を書く", "Write a reply")}
						submit={t("返信する", "Reply")}
						pending={reply.isPending}
						onSubmit={(body) => reply.mutateAsync(body)}
					/>
				)}
				<div className="flex items-center justify-between">
					<span className="text-xs whitespace-nowrap text-base-content/60">
						{t(`版${c.version}で記入`, `Written on v${c.version}`)}
					</span>
					<button
						type="button"
						className="btn btn-sm"
						disabled={resolve.isPending}
						onClick={() => resolve.mutate(isOpen)}
					>
						{isOpen ? t("済みにする", "Mark as done") : REOPEN}
					</button>
				</div>
			</div>
			<ErrorNote error={reply.error ?? resolve.error} />
		</>
	);
}

const REOPEN = t("未処理に戻す", "Move back to pending");

function ProposalBody({ proposal: p, context }: { proposal: Proposal; context: NoteContext }) {
	const { version, stale, readOnly, isInText } = context;
	const reopen = () => send("POST", `/api/proposals/${p.id}/reopen`);
	const undo = useAction(reopen);
	const decide = useAction(async (decision: "approved" | "rejected") => {
		await send("POST", `/api/proposals/${p.id}/decision`, { decision });
		const message =
			decision === "approved"
				? t("提案を承認しました。", "Proposal approved.")
				: t("提案を拒否しました。", "Proposal rejected.");
		context.onDone(message, reopen);
	});
	const isPending = p.status === "pending";
	const isStale = isPending && stale.has(p.id);
	// Do not repeat a change that can be seen by looking at the content
	const isShown = isPending && isInText(p);
	// The image says more than its Markdown
	const addsImage = !context.isHtml && isImageOnly(p);
	return (
		<>
			<Row>
				<Author name={p.author} mine={p.mine} />
				<span className="flex shrink-0 items-center gap-2 whitespace-nowrap text-base-content/60">
					{!isPending && (
						<span
							className={`font-semibold ${p.status === "approved" ? "text-success" : "text-base-content/70"}`}
						>
							{p.status === "approved"
								? t(`承認（版${p.resultVersion}）`, `Approved (v${p.resultVersion})`)
								: t("拒否", "Rejected")}
						</span>
					)}
					<Time at={p.decidedAt ?? p.createdAt} />
				</span>
			</Row>
			<div className="flex min-h-0 flex-col gap-2 overflow-y-auto empty:hidden">
				<ProposalContent
					proposal={p}
					hasChange={
						!addsImage &&
						(!isShown || (p.edit !== null && hasUnseen(version?.content ?? "", p.edit)))
					}
					hasImages={!isShown || addsImage}
					context={context}
				/>
			</div>
			{isStale && (
				<p className="mt-2 text-xs leading-relaxed">
					{t(
						"本文が変わり、対象の箇所が見つからないので、承認できません。必要な変更なら、本文を直接書き換えるか、コメントで AI に出し直しを頼んでから、この提案を拒否してください。",
						"This proposal can no longer be approved, because the text it changes was not found. If you still need the change, edit the document yourself or ask the AI in a comment to propose it again, and then reject this proposal.",
					)}
				</p>
			)}
			{isPending && !readOnly && (
				<Decision stale={isStale} pending={decide.isPending} onDecide={decide.mutate} />
			)}
			{!isPending && !readOnly && (
				<div className="mt-3 flex justify-end">
					<button
						type="button"
						className="btn btn-sm"
						disabled={undo.isPending}
						onClick={() => undo.mutate()}
					>
						{REOPEN}
					</button>
				</div>
			)}
			<ErrorNote error={decide.error ?? undo.error} />
		</>
	);
}

function ProposalContent({
	proposal: p,
	hasChange,
	hasImages,
	context: { version, proposalFiles, isHtml },
}: {
	proposal: Proposal;
	hasChange: boolean;
	hasImages: boolean;
	context: NoteContext;
}) {
	return (
		<>
			{p.reason && (
				<div className="max-h-40 shrink-0 overflow-y-auto">
					<Body text={p.reason} />
				</div>
			)}
			{p.edit && hasChange && <Change {...p.edit} isHtml={isHtml} />}
			{hasImages &&
				p.assets.map((asset) => (
					<ImageChange
						key={asset.ref}
						name={asset.ref}
						before={version?.files.get(asset.ref)?.url}
						after={proposalFiles?.get(asset.hash)?.url}
						compare={p.status === "pending" && p.edit === null}
					/>
				))}
		</>
	);
}

/**
 * The proposals in the selected range, with buttons that decide on all of them. Lists every change,
 * because the user would otherwise approve changes that cannot be seen in the content
 */
function BatchBody({ proposals, context }: { proposals: Proposal[]; context: NoteContext }) {
	const { documentId, version, stale, onClose, onDone } = context;
	const conflicts = useMemo(
		() => conflictsAmong(version?.content ?? "", proposals),
		[version, proposals],
	);
	const problemOf = ({ id }: Proposal): string | undefined => {
		if (stale.has(id))
			return t(
				"対象の箇所が見つからないので、承認できません。",
				"This cannot be approved, because the text it changes was not found.",
			);
		if (conflicts.has(id))
			return t(
				"この中のほかの提案と重なっています。承認するときは、1件ずつ選んでください。",
				"This conflicts with another proposal in this list. To approve one of them, open it on its own.",
			);
		return undefined;
	};
	const left = proposals.filter((p) => problemOf(p) !== undefined).length;
	const change = async (ids: string[], decision: Decisions["decision"]): Promise<Decided> =>
		decidedSchema.parse(
			await send("POST", `/api/documents/${documentId}/decisions`, { ids, decision }),
		);
	const decide = useAction(async (decision: "approved" | "rejected") => {
		const { done, skipped } = await change(
			proposals.map((p) => p.id),
			decision,
		);
		if (done.length === 0)
			throw new Error(
				t(
					"処理できる提案がありませんでした。本文か提案が先に変わった可能性があります。",
					"Nothing was changed. The document or the proposals may have changed in the meantime.",
				),
			);
		const isApproved = decision === "approved";
		const message = isApproved
			? t(`${done.length}件の提案を承認しました。`, `Approved ${count(done.length, "proposal")}.`)
			: t(`${done.length}件の提案を拒否しました。`, `Rejected ${count(done.length, "proposal")}.`);
		const rest =
			skipped.length > 0
				? t(
						`残りの${skipped.length}件は未処理のままです。`,
						` ${count(skipped.length, "proposal")} left pending.`,
					)
				: "";
		onDone(message + rest, async () => {
			const undone = await change(done, "pending");
			if (undone.skipped.length > 0)
				throw new Error(
					t(
						`${undone.skipped.length}件は、承認のあとに同じ箇所が変わったので、元に戻せませんでした。`,
						`${count(undone.skipped.length, "proposal")} could not be undone, because the same text changed after the approval.`,
					),
				);
		});
		onClose();
	});
	return (
		<>
			<Row>
				<span className="font-semibold">{countOf(proposals.length)}</span>
				<CloseButton onClick={onClose} />
			</Row>
			<ul className="-mx-3 min-h-0 divide-y divide-base-300 overflow-y-auto border-y border-base-300">
				{proposals.map((p) => (
					<li key={p.id} className="flex flex-col gap-2 p-3">
						<div className="flex items-center justify-between gap-3 text-xs">
							<Author name={p.author} mine={p.mine} />
							<Time at={p.createdAt} />
						</div>
						<ProposalContent proposal={p} hasChange hasImages context={context} />
						{problemOf(p) && <p className="text-xs leading-relaxed">{problemOf(p)}</p>}
					</li>
				))}
			</ul>
			{left > 0 && left < proposals.length && (
				<p className="mt-2 text-xs leading-relaxed">
					{t(
						`承認すると、${proposals.length - left}件だけを反映します。`,
						`Approving applies ${proposals.length - left} of them.`,
					)}
				</p>
			)}
			<Decision
				stale={left === proposals.length}
				pending={decide.isPending}
				onDecide={decide.mutate}
			/>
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
		<div ref={row} className="mt-3 flex items-center justify-end gap-2">
			<DecisionButton
				label={t("承認", "Approve")}
				path="M3 8.5 6.5 12 13 4.5"
				className="btn-primary"
				held={!steady}
				disabled={pending || stale}
				onClick={decide("approved")}
			/>
			<DecisionButton
				label={t("拒否", "Reject")}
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
	/** The button has just appeared or moved and cannot be pressed yet */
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
				// Using disabled would take the focus away from a button selected with the keyboard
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
						alt={`${caption}${t("：", ": ")}${name}`}
						className="max-h-full max-w-full object-contain"
					/>
				)}
			</div>
			<figcaption className="mt-1 text-xs text-base-content/60">{caption}</figcaption>
		</figure>
	);
	return (
		<div className="flex gap-2">
			{compare && picture(t("変更前", "Before"), before)}
			{picture(compare ? t("変更後", "After") : t("画像", "Image"), after)}
		</div>
	);
}
