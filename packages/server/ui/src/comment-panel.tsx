import { useEffect, useRef, useState, type ReactNode } from "react";
import { NewComment, NoteBody, summaryOf, type Note, type NoteContext } from "./notes.tsx";
import { Author, Time } from "./parts.tsx";
import { ResizeHandle, useWidth } from "./resize.tsx";

/** 未処理のものと、本文での対象。対象が見つからないものには lost を付ける */
export type Listed = { note: Note; quote: string | undefined; lost: boolean };
type Tab = "open" | "closed";

type Step = ((by: 1 | -1) => void) | undefined;

/** 一覧を開閉するボタンと、本文の中で前後のコメントへ移るボタン */
export const CommentButton = ({
	count,
	open,
	onClick,
	onStep,
}: {
	count: number;
	open: boolean;
	onClick: () => void;
	/** 本文に場所のあるコメントがなければ undefined */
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
				className={`btn join-item btn-sm gap-1.5 px-2.5 font-normal tabular-nums ${
					open ? "btn-primary" : "border-base-300 bg-base-100"
				}`}
				onClick={onClick}
			>
				<svg viewBox="0 0 16 16" className="size-4 fill-none stroke-current" aria-hidden="true">
					<path d="M2.5 3.5h11v7.5h-6l-3 2.5v-2.5h-2z" strokeWidth="1.3" strokeLinejoin="round" />
				</svg>
				コメント{count > 0 && ` ${count}`}
			</button>
			{onStep && arrow(-1, "前のコメントへ", "M2 6.5 5 3.5 8 6.5")}
			{onStep && arrow(1, "次のコメントへ", "M2 3.5 5 6.5 8 3.5")}
		</div>
	);
};

/** 文書のコメントと提案を、本文に現れる順に並べた右の欄 */
export function CommentPanel({
	open,
	closed,
	active,
	onSelect,
	onStep,
	onClose,
	context,
}: {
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
	// 本文で選んだものを、一覧でも見えるようにする
	const [previous, setPrevious] = useState(active);
	if (previous !== active) {
		setPrevious(active);
		if (isListed) setTab("open");
	}
	useEffect(() => {
		if (isListed) selected.current?.scrollIntoView({ block: "nearest" });
	}, [active, isListed]);
	const tabs: Array<[Tab, string]> = [
		["open", `未処理 ${open.length}`],
		["closed", `済み ${closed.length}`],
	];
	return (
		<aside
			aria-label="コメントの一覧"
			className="relative flex shrink-0 flex-col border-l border-base-300 bg-base-100"
			style={{ width: pane.width }}
		>
			<ResizeHandle label="右の欄の幅" pane={pane} side="left" />
			<header className="flex shrink-0 items-end justify-between border-b border-base-300 pt-[17px] pr-5 pl-4">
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
				<div className="pb-2">
					<CommentButton count={0} open onClick={onClose} onStep={onStep} />
				</div>
			</header>
			<div role="tabpanel" className="min-h-0 flex-1 overflow-y-auto">
				{tab === "open" ? (
					<>
						{open.length === 0 && (
							<Empty>
								未処理のコメントはありません。本文の文章を選ぶと、その箇所にコメントを付けられます。
							</Empty>
						)}
						<ul className="divide-y divide-base-300">
							{open.map((item) => {
								const isActive = item.note.id === active;
								return (
									<li
										key={item.note.id}
										ref={isActive ? selected : undefined}
										className={isActive ? "bg-base-200/60" : ""}
									>
										{isActive ? (
											<div className="px-4 py-3">
												<Quote {...item} />
												<NoteBody note={item.note} context={context} />
											</div>
										) : (
											<Summary {...item} onOpen={() => onSelect(item.note.id)} />
										)}
									</li>
								);
							})}
						</ul>
					</>
				) : closed.length === 0 ? (
					<Empty>解決したコメントと、承認か拒否をした提案がここに残ります。</Empty>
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
			"文書全体"
		) : (
			<span className="line-clamp-2 wrap-anywhere">「{quote}」</span>
		)}
		{lost && <span className="block">この版の本文には見つかりません</span>}
	</p>
);

function Summary({ onOpen, ...item }: Listed & { onOpen: () => void }) {
	const { note } = item;
	if (note.kind !== "comment" && note.kind !== "proposal") return null;
	const source = note.kind === "comment" ? note.comment : note.proposal;
	const replies = note.kind === "comment" ? note.comment.replies.length : 0;
	const text = note.kind === "comment" ? note.comment.body : summaryOf(note.proposal);
	return (
		<button
			type="button"
			className="block w-full cursor-pointer px-4 py-3 text-left hover:bg-base-200/60 focus-visible:-outline-offset-2"
			onClick={onOpen}
		>
			<Quote {...item} />
			<span className="flex items-center justify-between gap-3 text-xs">
				<Author name={source.author} mine={source.mine} />
				<span className="text-base-content/60">
					<Time at={source.createdAt} />
				</span>
			</span>
			<span className="mt-1.5 line-clamp-3 text-[0.8125rem] leading-relaxed wrap-anywhere">
				{note.kind === "proposal" && <span className="font-semibold">提案 </span>}
				{text}
			</span>
			{replies > 0 && (
				<span className="mt-1 block text-xs text-base-content/60">返信 {replies}</span>
			)}
		</button>
	);
}
