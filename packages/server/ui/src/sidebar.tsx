import type { DocumentSummary } from "@hikidashi/core";
import { z } from "zod";
import { useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { send, useAction } from "./api.ts";
import { LOCALE, shortcut, t, titleOf } from "./i18n.ts";
import { lookStyle, type Look } from "./look.ts";
import {
	arrange,
	GROUPS,
	ORDERS,
	toGrouping,
	toOrder,
	type Grouping,
	type Order,
} from "./order.ts";
import { ErrorNote, Modal, Time } from "./parts.tsx";
import { ResizeHandle, useWidth } from "./resize.tsx";
import { navigate, routePath } from "./route.ts";
import { toggleSidebar, useSide, useStored } from "./stored.ts";
import { Dropdown } from "./tools.tsx";

const WARN_BEFORE = 7 * 24 * 60 * 60 * 1000;
const dateOnly = new Intl.DateTimeFormat(LOCALE, {
	month: LOCALE === "ja-JP" ? "long" : "short",
	day: "numeric",
});

export function Sidebar({
	documents,
	current,
	look,
	failed,
	onRemoved,
}: {
	documents: DocumentSummary[];
	current: string | undefined;
	/** The colors of the current document, once they are known */
	look: Look | undefined;
	/** Documents with edits that could not be saved */
	failed: ReadonlySet<string>;
	/** Called after a document is deleted, to drop its unsaved edits */
	onRemoved: (id: string) => void;
}) {
	const isOpen = useSide() === "documents";
	const pane = useWidth("sidebar-width", 200, 160, 480);
	const [storedGrouping, setGrouping] = useStored("hikidashi:list-group");
	const [storedOrder, setOrder] = useStored("hikidashi:list-order");
	const [grouping, order] = [toGrouping(storedGrouping), toOrder(storedOrder)];
	const [showArchived, setShowArchived] = useState(false);
	const create = useAction(async () => {
		const { id } = z.object({ id: z.string() }).parse(await send("POST", "/api/documents"));
		switchList(false);
		navigate(routePath(id));
	});
	const archived = documents.filter((d) => d.archived).length;
	/** Documents that no longer belong in this list and are fading out of it */
	const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
	const [previous, setPrevious] = useState(documents);
	if (previous !== documents) {
		setPrevious(documents);
		const wasListed = new Set(previous.filter((d) => d.archived === showArchived).map((d) => d.id));
		const left = documents.filter((d) => d.archived !== showArchived && wasListed.has(d.id));
		if (left.length > 0) setLeaving(new Set([...leaving, ...left.map((d) => d.id)]));
	}
	// The error is about the last attempt, so do not keep it while the user does something else
	const [opened, setOpened] = useState(current);
	if (opened !== current) {
		setOpened(current);
		if (create.isError) create.reset();
	}
	const switchList = (next: boolean): void => {
		setShowArchived(next);
		setLeaving(new Set());
	};
	const isLeaving = (d: DocumentSummary): boolean =>
		d.archived !== showArchived && leaving.has(d.id);
	const isWholeLeaving = (host: string, items: DocumentSummary[]): boolean =>
		host !== "" && items.every(isLeaving);
	const forget = (gone: DocumentSummary[]): void =>
		setLeaving((old) => new Set([...old].filter((id) => !gone.some((d) => d.id === id))));
	const visible = documents.filter((d) => d.archived === showArchived || isLeaving(d));
	const groups = arrange(visible, grouping, order);
	// The button for a new document is in the first group, so show that even if it is empty
	if (!showArchived && groups[0]?.[0] !== "") groups.unshift(["", []]);
	const unnamed =
		grouping === "host"
			? t("ブラウザで作成", "Created in the browser")
			: t("すべての文書", "All documents");
	return (
		<>
			{!isOpen && (
				// Folding the buttons at the top right hides this one too, as it can cover the title
				<div className="fixed top-3 left-3 z-20 group-has-[[data-folded]]/app:hidden">
					<SidebarButton open={false} />
				</div>
			)}
			<aside
				className={`relative shrink-0 flex-col bg-base-200 ${isOpen ? "flex" : "hidden"}`}
				style={{ width: pane.width }}
				aria-label={t("文書の一覧", "Documents")}
			>
				<ResizeHandle label={t("左の欄の幅", "Width of the left panel")} pane={pane} />
				<header className="flex h-14 shrink-0 items-center justify-between gap-2 px-4">
					<h1 className="truncate text-[0.9375rem] font-bold tracking-tight">hikidashi</h1>
					<div className="flex shrink-0 items-center gap-1">
						<OrderMenu
							grouping={grouping}
							order={order}
							onGrouping={setGrouping}
							onOrder={setOrder}
						/>
						<SidebarButton open />
					</div>
				</header>
				<nav
					className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-4"
					aria-label={t("文書", "Documents")}
				>
					{showArchived && (
						<h2 className="px-4 pb-3 text-[0.8125rem] font-semibold">
							{t("アーカイブ", "Archive")}
						</h2>
					)}
					{groups.map(([host, items]) => (
						<Leaving key={host} active={isWholeLeaving(host, items)} onGone={() => forget(items)}>
							<section className="pb-4">
								<div className="flex items-center justify-between gap-2 pr-2 pb-1.5 pl-4">
									<h2 className="truncate text-xs text-base-content/60" title={host}>
										{host || unnamed}
									</h2>
									{host === "" && !showArchived && (
										<button
											type="button"
											title={t("新しい文書", "New document")}
											aria-label={t("新しい文書", "New document")}
											className="btn btn-square shrink-0 text-base-content/70 btn-ghost btn-xs"
											disabled={create.isPending}
											onClick={() => create.mutate()}
										>
											<svg
												viewBox="0 0 16 16"
												className="size-4 fill-none stroke-current"
												aria-hidden="true"
											>
												<circle cx="8" cy="8" r="6" strokeWidth="1.2" />
												<path d="M8 5.2v5.6M5.2 8h5.6" strokeWidth="1.2" strokeLinecap="round" />
											</svg>
										</button>
									)}
								</div>
								{host === "" && !showArchived && (
									<div className="px-4">
										<ErrorNote error={create.error} />
									</div>
								)}
								<ul>
									{items.map((document) => (
										<li key={document.id}>
											<Leaving
												active={isLeaving(document) && !isWholeLeaving(host, items)}
												onGone={() => forget([document])}
											>
												<div className="group relative">
													<DocumentTab
														document={document}
														active={document.id === current}
														look={document.id === current ? look : undefined}
														failed={failed.has(document.id)}
														at={order === "created" ? document.createdAt : document.updatedAt}
													/>
													<DocumentMenu
														document={document}
														active={document.id === current}
														look={document.id === current ? look : undefined}
														failed={failed.has(document.id)}
														onRemoved={onRemoved}
													/>
												</div>
											</Leaving>
										</li>
									))}
								</ul>
							</section>
						</Leaving>
					))}
				</nav>
				{(archived > 0 || showArchived) && (
					<button
						type="button"
						className="shrink-0 cursor-pointer border-t border-base-300 px-4 py-3 text-left text-xs text-base-content/70 hover:text-base-content"
						onClick={() => switchList(!showArchived)}
					>
						{showArchived
							? t("← 文書の一覧", "← Documents")
							: t(`アーカイブ（${archived}）`, `Archive (${archived})`)}
					</button>
				)}
			</aside>
		</>
	);
}

const GROUP_NAMES: Record<Grouping, string> = {
	host: t("ホスト", "Host"),
	none: t("なし", "None"),
};
const ORDER_NAMES: Record<Order, string> = {
	updated: t("更新日時", "Updated"),
	created: t("作成日時", "Created"),
	name: t("名前", "Name"),
};

/** Button that opens the choices for grouping and sorting the list */
const OrderMenu = (props: {
	grouping: Grouping;
	order: Order;
	onGrouping: (value: Grouping) => void;
	onOrder: (value: Order) => void;
}) => (
	<Dropdown
		label={t("一覧の並べ替え", "Sort the list")}
		align="left"
		content={
			<svg
				viewBox="0 0 16 16"
				className="size-4 fill-none stroke-current text-base-content/60"
				aria-hidden="true"
			>
				<path
					d="M4.5 3v10M2.5 11l2 2 2-2M8.5 4h5M8.5 8h3.5M8.5 12h2"
					strokeWidth="1.3"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
			</svg>
		}
	>
		{() => (
			<div className="flex w-40 flex-col gap-2 p-2">
				<Choices
					title={t("グループ", "Group")}
					choices={GROUPS}
					names={GROUP_NAMES}
					value={props.grouping}
					onChange={props.onGrouping}
				/>
				<Choices
					title={t("並び順", "Order")}
					choices={ORDERS}
					names={ORDER_NAMES}
					value={props.order}
					onChange={props.onOrder}
				/>
			</div>
		)}
	</Dropdown>
);

function Choices<T extends string>({
	title,
	choices,
	names,
	value,
	onChange,
}: {
	title: string;
	choices: readonly T[];
	names: Record<T, string>;
	value: T;
	onChange: (value: T) => void;
}) {
	const name = useId();
	return (
		<fieldset>
			<legend className="px-2 pb-1 text-base-content/60">{title}</legend>
			{choices.map((choice) => (
				<label
					key={choice}
					className="flex cursor-pointer items-center gap-2 rounded-field px-2 py-1.5 text-[0.8125rem] hover:bg-base-200"
				>
					<input
						type="radio"
						name={name}
						className="radio radio-xs"
						checked={choice === value}
						onChange={() => onChange(choice)}
					/>
					{names[choice]}
				</label>
			))}
		</fieldset>
	);
}

/** While active, fades its content out, closes the gap it leaves, and then calls onGone */
const Leaving = ({
	active,
	onGone,
	children,
}: {
	active: boolean;
	onGone: () => void;
	children: ReactNode;
}) => (
	<div
		className={`grid grid-cols-[minmax(0,1fr)] ${active ? "leaving" : ""}`}
		inert={active}
		onAnimationEnd={(event) => event.target === event.currentTarget && onGone()}
	>
		{children}
	</div>
);

const SidebarButton = ({ open }: { open: boolean }) => (
	<button
		type="button"
		title={`${toggleLabel(open)}${t(`（${shortcut("B")}）`, ` (${shortcut("B")})`)}`}
		aria-label={toggleLabel(open)}
		className={`btn btn-square shrink-0 btn-sm ${open ? "btn-ghost -mr-2 text-base-content/60" : "border-base-300 bg-base-100 shadow-sm"}`}
		onClick={toggleSidebar}
	>
		<svg viewBox="0 0 16 16" className="size-4 fill-none stroke-current" aria-hidden="true">
			<rect x="2" y="3" width="12" height="10" rx="1.5" strokeWidth="1.3" />
			<path d="M6 3v10" strokeWidth="1.3" />
		</svg>
	</button>
);

const toggleLabel = (open: boolean): string =>
	open ? t("左の欄を閉じる", "Close the left panel") : t("左の欄を開く", "Open the left panel");

function DocumentTab({
	document: d,
	active,
	look,
	failed,
	at,
}: {
	document: DocumentSummary;
	active: boolean;
	look: Look | undefined;
	failed: boolean;
	/** The time to show, which is the one the list is sorted by */
	at: number;
}) {
	const path = routePath(d.id);
	const open = (event: MouseEvent): void => {
		// Leave opening in a new tab to the browser
		if (event.metaKey || event.ctrlKey || event.shiftKey) return;
		event.preventDefault();
		if (!active) navigate(path);
	};
	return (
		<a
			href={path}
			title={`${titleOf(d)}\n${d.sourcePath}`}
			onClick={open}
			aria-current={active ? "page" : undefined}
			// The border keeps the row visible if the document has the same color as the list
			className={`ml-2 block rounded-l-box border border-r-0 py-2 pr-9 pl-2 text-base-content focus-visible:-outline-offset-2 ${
				active ? "border-base-300 bg-base-100" : "border-transparent hover:bg-base-300/50"
			}`}
			style={look && lookStyle(look)}
		>
			<span className="flex items-baseline gap-1.5">
				<span
					className={`size-1.5 shrink-0 -translate-y-0.5 rounded-full ${d.unread > 0 ? "bg-base-content" : ""}`}
				/>
				<span
					// Relative, so that the hidden text at the end of a long title is clipped along with it
					className={`title-fade relative text-[0.8125rem] leading-snug ${active || d.unread > 0 ? "font-semibold" : ""}`}
				>
					{titleOf(d)}
					{d.unread > 0 && <span className="sr-only">{t("（未読）", " (unread)")}</span>}
				</span>
			</span>
			<span className="mt-1 block pl-3 text-xs whitespace-nowrap text-base-content/60 tabular-nums">
				{failed ? (
					<span className="text-accent">{t("保存できていません", "Not saved")}</span>
				) : (
					<Time at={at} />
				)}
			</span>
			<Expiry document={d} />
		</a>
	);
}

function Expiry({ document }: { document: DocumentSummary }) {
	if (document.expiresAt === null || document.expiresAt - Date.now() > WARN_BEFORE) return null;
	return (
		<span className="mt-1 ml-3 inline-block rounded-selector bg-warning px-1.5 py-0.5 text-xs text-warning-content">
			{t(
				`${dateOnly.format(document.expiresAt)}に自動削除`,
				`Deletes on ${dateOnly.format(document.expiresAt)}`,
			)}
		</span>
	);
}

function DocumentMenu({
	document: d,
	active,
	look,
	failed,
	onRemoved,
}: {
	document: DocumentSummary;
	active: boolean;
	look: Look | undefined;
	/** Whether there are edits that could not be saved, which would be lost */
	failed: boolean;
	onRemoved: (id: string) => void;
}) {
	const menuId = useId();
	const menu = useRef<HTMLDivElement>(null);
	const [confirming, setConfirming] = useState<"archive" | "delete">();
	const close = (): void => setConfirming(undefined);
	const archive = useAction(() =>
		send("PUT", `/api/documents/${d.id}/archived`, { archived: !d.archived }),
	);
	const remove = useAction(async () => {
		await send("DELETE", `/api/documents/${d.id}`);
		onRemoved(d.id);
		if (active) navigate("/");
	});
	const item =
		"w-full cursor-pointer rounded-field px-3 py-1.5 text-left text-[0.8125rem] hover:bg-base-200";
	return (
		<>
			<button
				type="button"
				popoverTarget={menuId}
				aria-label={t(`${titleOf(d)}の操作`, `Actions for ${titleOf(d)}`)}
				className="absolute top-1.5 right-1.5 grid size-7 cursor-pointer place-items-center rounded-field text-base-content/60 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-base-300 hover:text-base-content has-[+:popover-open]:opacity-100"
				style={look && lookStyle(look)}
				onClick={(event) => {
					archive.reset();
					// The menu is shown in the top layer so that the scrolling list does not clip it, so
					// position it from the button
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
				className="fixed m-0 w-44 rounded-box border border-base-300 bg-base-100 p-1 text-base-content shadow-lg"
			>
				<button
					type="button"
					className={item}
					onClick={() => {
						menu.current?.hidePopover();
						if (failed && !d.archived) setConfirming("archive");
						else archive.mutate();
					}}
				>
					{d.archived ? t("アーカイブから出す", "Unarchive") : t("アーカイブする", "Archive")}
				</button>
				<button
					type="button"
					className={`${item} text-error`}
					onClick={() => {
						menu.current?.hidePopover();
						setConfirming("delete");
					}}
				>
					{t("削除する", "Delete")}
				</button>
			</div>
			{confirming !== "archive" && archive.error && (
				<div className="px-2 py-1">
					<ErrorNote error={archive.error} />
				</div>
			)}
			{confirming === "archive" && (
				<Modal
					title={t("保存できていない書き換えがあります", "Some edits could not be saved")}
					onClose={close}
				>
					<p className="text-sm leading-relaxed">
						{t(
							`「${titleOf(d)}」の書き換えは、アーカイブしても保存されません。残すには、先に文書を開いて「もう一度保存する」を押してください。`,
							`Archiving “${titleOf(d)}” does not save its edits. To keep them, open the document and try to save again first.`,
						)}
					</p>
					<ErrorNote error={archive.error} />
					<div className="modal-action">
						<button type="button" className="btn btn-ghost" onClick={close}>
							{t("やめる", "Cancel")}
						</button>
						<button
							type="button"
							className="btn btn-primary"
							disabled={archive.isPending}
							onClick={() => archive.mutate(undefined, { onSuccess: close })}
						>
							{t("保存せずにアーカイブする", "Archive without saving")}
						</button>
					</div>
				</Modal>
			)}
			{confirming === "delete" && (
				<Modal title={t("この文書を削除しますか？", "Delete this document?")} onClose={close}>
					<p className="text-sm leading-relaxed">
						{t(
							`「${titleOf(d)}」の版、コメント、提案をすべて削除します。画面からは元に戻せません。手元のファイルは残ります。`,
							`This deletes every version, comment, and proposal of “${titleOf(d)}”, and it cannot be undone here. The file on your computer is kept.`,
						)}
					</p>
					{failed && (
						<p className="mt-2 text-sm leading-relaxed font-semibold">
							{t(
								"保存できていない書き換えも失われます。",
								"The edits that could not be saved will be lost as well.",
							)}
						</p>
					)}
					<ErrorNote error={remove.error} />
					<div className="modal-action">
						<button type="button" className="btn btn-ghost" onClick={close}>
							{t("やめる", "Cancel")}
						</button>
						<button
							type="button"
							className="btn btn-error"
							disabled={remove.isPending}
							onClick={() => remove.mutate()}
						>
							{t("削除する", "Delete")}
						</button>
					</div>
				</Modal>
			)}
		</>
	);
}
