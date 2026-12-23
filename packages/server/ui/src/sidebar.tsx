import type { DocumentSummary } from "@hikidashi/core";
import { z } from "zod";
import { useId, useRef, useState, type MouseEvent } from "react";
import { send, useAction } from "./api.ts";
import { ErrorNote, Modal, Time } from "./parts.tsx";
import { ResizeHandle, useWidth } from "./resize.tsx";
import { navigate, routePath } from "./route.ts";
import { toggleSidebar, useSide } from "./stored.ts";

const WARN_BEFORE = 7 * 24 * 60 * 60 * 1000;
const dateOnly = new Intl.DateTimeFormat("ja-JP", { month: "long", day: "numeric" });

export function Sidebar({
	documents,
	current,
	connected,
	dirty,
}: {
	documents: DocumentSummary[];
	current: string | undefined;
	connected: boolean;
	/** 保存していない書き換えがある文書 */
	dirty: ReadonlySet<string>;
}) {
	const isOpen = useSide() === "documents";
	const pane = useWidth("sidebar-width", 200, 160, 480);
	const [showArchived, setShowArchived] = useState(false);
	const create = useAction(async () => {
		const { id } = z.object({ id: z.string() }).parse(await send("POST", "/api/documents"));
		setShowArchived(false);
		navigate(routePath(id));
	});
	const archived = documents.filter((d) => d.archived).length;
	const visible = documents.filter((d) => d.archived === showArchived || d.id === current);
	const hosts = [...Map.groupBy(visible, (d) => d.sourceHost)];
	return (
		<>
			{!isOpen && (
				<div className="fixed top-3 left-3 z-20">
					<SidebarButton open={false} />
				</div>
			)}
			<aside
				className={`relative shrink-0 flex-col bg-base-200 ${isOpen ? "flex" : "hidden"}`}
				style={{ width: pane.width }}
				aria-label="文書の一覧"
			>
				<ResizeHandle label="左の欄の幅" pane={pane} />
				<header className="flex h-14 shrink-0 items-center justify-between px-4">
					<h1 className="text-[0.9375rem] font-bold tracking-tight">hikidashi</h1>
					<span className="flex items-center gap-2">
						{!connected && (
							<span role="status" className="text-xs text-base-content/60">
								再接続中
							</span>
						)}
						<SidebarButton open />
					</span>
				</header>
				<nav className="min-h-0 flex-1 overflow-y-auto pb-4" aria-label="文書">
					{hosts.map(([host, items]) => (
						<section key={host} className="mb-4">
							<h2 className="truncate px-4 pb-1.5 text-xs text-base-content/60" title={host}>
								{host}
							</h2>
							<ul>
								{items.map((document) => (
									<li key={document.id} className="group relative">
										<DocumentTab
											document={document}
											active={document.id === current}
											dirty={dirty.has(document.id)}
										/>
										<DocumentMenu document={document} active={document.id === current} />
									</li>
								))}
							</ul>
						</section>
					))}
					{!showArchived && (
						<>
							<button
								type="button"
								className="ml-2 w-[calc(100%-0.5rem)] cursor-pointer truncate rounded-l-box px-2 py-2 text-left text-[0.8125rem] text-base-content/70 hover:bg-base-300/50 hover:text-base-content focus-visible:-outline-offset-2"
								disabled={create.isPending}
								onClick={() => create.mutate()}
							>
								＋ 新しいドキュメント
							</button>
							<ErrorNote error={create.error} />
						</>
					)}
				</nav>
				{(archived > 0 || showArchived) && (
					<button
						type="button"
						className="shrink-0 cursor-pointer border-t border-base-300 px-4 py-3 text-left text-xs text-base-content/70 hover:text-base-content"
						onClick={() => setShowArchived(!showArchived)}
					>
						{showArchived ? "一覧に戻る" : `アーカイブ（${archived}）`}
					</button>
				)}
			</aside>
		</>
	);
}

const SidebarButton = ({ open }: { open: boolean }) => (
	<button
		type="button"
		title={`左の欄を${open ? "閉じる" : "開く"}（⌘B）`}
		aria-label={`左の欄を${open ? "閉じる" : "開く"}`}
		className={`btn btn-square btn-sm ${open ? "btn-ghost -mr-2 text-base-content/60" : "border-base-300 bg-base-100 shadow-sm"}`}
		onClick={toggleSidebar}
	>
		<svg viewBox="0 0 16 16" className="size-4 fill-none stroke-current" aria-hidden="true">
			<rect x="2" y="3" width="12" height="10" rx="1.5" strokeWidth="1.3" />
			<path d="M6 3v10" strokeWidth="1.3" />
		</svg>
	</button>
);

function DocumentTab({
	document: d,
	active,
	dirty,
}: {
	document: DocumentSummary;
	active: boolean;
	dirty: boolean;
}) {
	const path = routePath(d.id);
	const open = (event: MouseEvent): void => {
		// 別のタブで開く操作はブラウザに任せる
		if (event.metaKey || event.ctrlKey || event.shiftKey) return;
		event.preventDefault();
		if (!active) navigate(path);
	};
	return (
		<a
			href={path}
			title={`${d.title}\n${d.sourcePath}`}
			onClick={open}
			aria-current={active ? "page" : undefined}
			className={`ml-2 block rounded-l-box py-2 pr-9 pl-2 focus-visible:-outline-offset-2 ${
				active ? "bg-base-100" : "hover:bg-base-300/50"
			}`}
		>
			<span className="flex items-baseline gap-1.5">
				<span
					className={`size-1.5 shrink-0 -translate-y-0.5 rounded-full ${d.unread > 0 ? "bg-base-content" : ""}`}
				/>
				<span
					className={`truncate text-[0.8125rem] leading-snug ${active || d.unread > 0 ? "font-semibold" : ""}`}
				>
					{d.title}
					{d.unread > 0 && <span className="sr-only">（未読{d.unread}件）</span>}
				</span>
			</span>
			<span className="mt-1 flex items-center gap-2 pl-3 text-xs whitespace-nowrap text-base-content/60 tabular-nums">
				{dirty ? <span className="text-accent">未保存</span> : <Time at={d.updatedAt} />}
				{d.pendingProposals > 0 && (
					<span className="text-base-content">提案 {d.pendingProposals}</span>
				)}
				{d.openComments > 0 && <span>コメント {d.openComments}</span>}
			</span>
			<Expiry document={d} />
		</a>
	);
}

function Expiry({ document }: { document: DocumentSummary }) {
	if (document.expiresAt === null || document.expiresAt - Date.now() > WARN_BEFORE) return null;
	return (
		<span className="mt-1 ml-3 inline-block rounded-selector bg-warning px-1.5 py-0.5 text-xs text-warning-content">
			{dateOnly.format(document.expiresAt)}に自動削除
		</span>
	);
}

function DocumentMenu({ document: d, active }: { document: DocumentSummary; active: boolean }) {
	const menuId = useId();
	const menu = useRef<HTMLDivElement>(null);
	const [confirming, setConfirming] = useState(false);
	const archive = useAction(() =>
		send("PUT", `/api/documents/${d.id}/archived`, { archived: !d.archived }),
	);
	const remove = useAction(async () => {
		await send("DELETE", `/api/documents/${d.id}`);
		if (active) navigate("/");
	});
	const item =
		"w-full cursor-pointer rounded-field px-3 py-1.5 text-left text-[0.8125rem] hover:bg-base-200";
	return (
		<>
			<button
				type="button"
				popoverTarget={menuId}
				aria-label={`${d.title}の操作`}
				className="absolute top-1.5 right-1.5 grid size-7 cursor-pointer place-items-center rounded-field text-base-content/60 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-base-300 hover:text-base-content has-[+:popover-open]:opacity-100"
				onClick={(event) => {
					// 一覧のスクロールに隠れないように最前面に出すので、位置はボタンから決める
					const box = event.currentTarget.getBoundingClientRect();
					menu.current?.style.setProperty("left", `${box.left}px`);
					menu.current?.style.setProperty("top", `${Math.min(box.bottom + 4, innerHeight - 96)}px`);
				}}
			>
				<svg viewBox="0 0 16 16" className="size-4 fill-current" aria-hidden="true">
					<circle cx="3" cy="8" r="1.4" />
					<circle cx="8" cy="8" r="1.4" />
					<circle cx="13" cy="8" r="1.4" />
				</svg>
			</button>
			<div
				ref={menu}
				id={menuId}
				popover="auto"
				className="fixed m-0 w-36 rounded-box border border-base-300 bg-base-100 p-1 text-base-content shadow-lg"
			>
				<button
					type="button"
					className={item}
					onClick={() => {
						menu.current?.hidePopover();
						archive.mutate();
					}}
				>
					{d.archived ? "一覧に戻す" : "アーカイブ"}
				</button>
				<button
					type="button"
					className={`${item} text-error`}
					onClick={() => {
						menu.current?.hidePopover();
						setConfirming(true);
					}}
				>
					削除
				</button>
			</div>
			{confirming && (
				<Modal title="この文書を削除しますか？" onClose={() => setConfirming(false)}>
					<p className="text-sm leading-relaxed">
						「{d.title}
						」の版、コメント、提案をすべて削除します。画面からは元に戻せません。手元のファイルは残ります。
					</p>
					<ErrorNote error={remove.error} />
					<div className="modal-action">
						<button type="button" className="btn btn-ghost" onClick={() => setConfirming(false)}>
							やめる
						</button>
						<button
							type="button"
							className="btn btn-error"
							disabled={remove.isPending}
							onClick={() => remove.mutate()}
						>
							削除する
						</button>
					</div>
				</Modal>
			)}
		</>
	);
}
