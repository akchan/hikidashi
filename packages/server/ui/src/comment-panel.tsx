import { useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "./i18n.ts";
import { NewComment, NoteBody, Replies, summaryOf, type Note, type NoteContext } from "./notes.tsx";
import { Author, Time } from "./parts.tsx";
import { ResizeHandle, useWidth } from "./resize.tsx";
import type { Connection } from "./api.ts";
import { ConnectionNote } from "./connection.tsx";

/** An open item and its target in the content. lost is set if the target cannot be found */
export type Listed = { note: Note; quote: string | undefined; lost: boolean };
type Tab = "open" | "closed";

type Step = ((by: 1 | -1) => void) | undefined;

/** Buttons that toggle the list and move to the next or previous item */
export const CommentButton = ({
	count,
	open,
	onClick,
	onStep,
}: {
	count: number;
	open: boolean;
	onClick: () => void;
	/** undefined if there is nothing to move to */
	onStep: Step;
}) => {
	const arrow = (by: 1 | -1, label: string, path: string) => (
		<button
			type="button"
			title={label}
			aria-label={label}
			className="btn join-item btn-sm w-7 border-base-300 bg-base-100 px-0"
			onClick={() => onStep?.(by)}
		>
			<svg viewBox="0 0 10 10" className="size-3 fill-none stroke-current" aria-hidden="true">
				<path d={path} strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
			</svg>
		</button>
	);
	return (
		<div className={`join rounded-field ${open ? "" : "shadow-sm"}`}>
			<button
				type="button"
				aria-expanded={open}
				title={open ? t("一覧を閉じる", "Close the list") : undefined}
				aria-label={open ? t("一覧を閉じる", "Close the list") : undefined}
				className={`btn join-item btn-sm gap-1.5 px-2.5 font-normal tabular-nums ${
					open ? "btn-primary" : "border-base-300 bg-base-100"
				}`}
				onClick={onClick}
			>
				<svg viewBox="0 0 16 16" className="size-4 fill-none stroke-current" aria-hidden="true">
					<path d="M2.5 3.5h11v7.5h-6l-3 2.5v-2.5h-2z" strokeWidth="1.3" strokeLinejoin="round" />
				</svg>
				{!open && `${t("未処理", "Pending")} ${count}`}
			</button>
			{onStep && arrow(1, t("次の項目へ", "Next item"), "M2 3.5 5 6.5 8 3.5")}
			{onStep && arrow(-1, t("前の項目へ", "Previous item"), "M2 6.5 5 3.5 8 6.5")}
		</div>
	);
};

/**
 * Right panel that lists the document's comments and proposals in the order they appear in the
 * content
 */
export function CommentPanel({
	connection,
	open,
	closed,
	active,
	onSelect,
	onStep,
	onClose,
	context,
}: {
	connection: Connection;
	open: Listed[];
	closed: Note[];
	active: string | undefined;
	onSelect: (id: string) => void;
	onStep: Step;
	onClose: () => void;
	context: NoteContext;
}) {
	const pane = useWidth("comments-width", 320, 240, 560);
	const [tab, setTab] = useState<Tab>("open");
	const selected = useRef<HTMLLIElement>(null);
	const isListed = open.some((o) => o.note.id === active);
	// Make the item selected in the content visible in the list as well
	const [previous, setPrevious] = useState(active);
	if (previous !== active) {
		setPrevious(active);
		if (isListed) setTab("open");
	}
	useEffect(() => {
		if (isListed) selected.current?.scrollIntoView({ block: "nearest" });
	}, [active, isListed]);
	// Without a reason, the item would show nothing but the buttons once it is selected
	const listContext: NoteContext = {
		...context,
		isInText: (proposal) => proposal.reason !== "" && context.isInText(proposal),
	};
	const latestActive = useRef(active);
	useEffect(() => {
		latestActive.current = active;
	}, [active]);
	/** Moves on to the next item once a comment is marked as done, and from the last to the first */
	const contextOf = (note: Note): NoteContext =>
		note.kind !== "comment"
			? listContext
			: {
					...listContext,
					onDone: (...done) => {
						context.onDone(...done);
						const at = open.findIndex((o) => o.note.id === note.id);
						const next = open[(at + 1) % open.length]?.note.id;
						// The user may have selected something else in the meantime
						if (latestActive.current === note.id && next !== undefined && next !== note.id)
							onSelect(next);
					},
				};
	const tabs: Array<[Tab, string]> = [
		["open", `${t("未処理", "Pending")} ${open.length}`],
		["closed", `${t("済み", "Done")} ${closed.length}`],
	];
	return (
		<aside
			aria-label={t("コメントと提案の一覧", "Comments and proposals")}
			// On a narrow screen there is no room next to the content, so cover it
			className="relative flex shrink-0 flex-col border-l border-base-300 bg-base-100 narrow:absolute narrow:inset-0 narrow:z-30 narrow:w-full!"
			style={{ width: pane.width }}
		>
			<ResizeHandle label={t("右の欄の幅", "Width of the right panel")} pane={pane} side="left" />
			<header className="flex shrink-0 flex-wrap items-end justify-between gap-x-2 border-b border-base-300 pt-[17px] pr-5 pl-4">
				<div role="tablist" className="flex gap-4">
					{tabs.map(([value, label]) => (
						<button
							key={value}
							type="button"
							role="tab"
							aria-selected={tab === value}
							className={`-mb-px cursor-pointer border-b-2 pb-2.5 text-[0.8125rem] whitespace-nowrap tabular-nums ${
								tab === value
									? "border-base-content font-semibold"
									: "border-transparent text-base-content/60 hover:text-base-content"
							}`}
							onClick={() => setTab(value)}
						>
							{label}
						</button>
					))}
				</div>
				<div className="ml-auto flex gap-2 pb-2">
					{connection !== "online" && (
						<div className="hidden narrow:block">
							<ConnectionNote connection={connection} />
						</div>
					)}
					<CommentButton count={0} open onClick={onClose} onStep={onStep} />
				</div>
			</header>
			<div role="tabpanel" data-list className="min-h-0 flex-1 overflow-y-auto">
				{tab === "open" ? (
					<>
						{open.length === 0 && (
							<Empty>
								{t(
									"未処理のコメントと提案はありません。本文の文章を選ぶと、その箇所にコメントを付けられます。",
									"There are no pending comments or proposals. To comment on a passage, select it in the document.",
								)}
							</Empty>
						)}
						<ul className="divide-y divide-base-300">
							{open.map((item) => {
								const isActive = item.note.id === active;
								return (
									<li
										key={item.note.id}
										data-note={item.note.id}
										ref={isActive ? selected : undefined}
										className={isActive ? "bg-base-200/60" : ""}
									>
										{isActive ? (
											<div className="px-4 py-3">
												<Quote {...item} />
												<NoteBody note={item.note} context={contextOf(item.note)} />
											</div>
										) : (
											<Summary
												{...item}
												isHtml={context.isHtml}
												onOpen={() => onSelect(item.note.id)}
											/>
										)}
									</li>
								);
							})}
						</ul>
					</>
				) : closed.length === 0 ? (
					<Empty>
						{t(
							"済みにしたコメントと、承認か拒否をした提案がここに残ります。",
							"Comments marked as done and proposals you approved or rejected are kept here.",
						)}
					</Empty>
				) : (
					<ul className="divide-y divide-base-300">
						{closed.map((note) => (
							<li key={note.id} className="px-4 py-3">
								<NoteBody note={note} context={context} />
							</li>
						))}
					</ul>
				)}
			</div>
			{!context.readOnly && (
				<footer className="shrink-0 border-t border-base-300 px-4 py-3">
					<NewComment anchor={null} context={context} />
				</footer>
			)}
		</aside>
	);
}

const Empty = ({ children }: { children: ReactNode }) => (
	<p className="px-4 py-4 text-[0.8125rem] leading-relaxed text-base-content/70">{children}</p>
);

const Quote = ({ quote, lost }: Listed) => (
	<p className="mb-2 text-xs leading-relaxed text-base-content/60">
		{quote === undefined ? (
			t("文書全体", "Whole document")
		) : (
			<span className="line-clamp-2 wrap-anywhere">{t(`「${quote}」`, `“${quote}”`)}</span>
		)}
		{lost && (
			<span className="block">
				{t("この版の本文には見つかりません", "Not found in this version of the document")}
			</span>
		)}
	</p>
);

/** An item that is not selected. Shows a comment with all of its replies, but not the buttons */
function Summary({ onOpen, isHtml, ...item }: Listed & { isHtml: boolean; onOpen: () => void }) {
	const { note } = item;
	if (note.kind !== "comment" && note.kind !== "proposal") return null;
	const source = note.kind === "comment" ? note.comment : note.proposal;
	return (
		// Clicking a reply selects the item too. The button inside is for the keyboard and screen readers,
		// and its clicks bubble up to here
		<div className="cursor-pointer px-4 py-3 hover:bg-base-200/60" onClick={onOpen}>
			<button type="button" className="block w-full cursor-pointer text-left">
				<Quote {...item} />
				<span className="flex items-center justify-between gap-3 text-xs">
					<Author name={source.author} mine={source.mine} />
					<span className="text-base-content/60">
						<Time at={source.createdAt} />
					</span>
				</span>
				{note.kind === "comment" ? (
					<span className="mt-2 block text-[0.8125rem] leading-relaxed wrap-anywhere whitespace-pre-wrap">
						{note.comment.body}
					</span>
				) : (
					<span className="mt-1.5 line-clamp-3 text-[0.8125rem] leading-relaxed wrap-anywhere">
						<span className="font-semibold">{t("提案", "Proposal")} </span>
						{summaryOf(note.proposal, isHtml)}
					</span>
				)}
			</button>
			{note.kind === "comment" && <Replies replies={note.comment.replies} />}
		</div>
	);
}
