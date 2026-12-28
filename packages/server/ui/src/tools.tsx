import { useId, useRef, useState, type ReactNode } from "react";
import type { Draft } from "./drafts.ts";
import { count as counted, shortcut, t } from "./i18n.ts";
import { Change, ErrorNote, Modal } from "./parts.tsx";
import { useStored } from "./stored.ts";

export const tool = "btn btn-ghost btn-xs h-7.5 min-w-7 px-1.5 font-normal";
const icon = "size-4 fill-none stroke-current";

/**
 * Controls for the open document. Placed over the top right of the content instead of in a toolbar
 */
export function Tools(props: {
	version: number;
	/** Passed only when viewing an older version */
	onLatest: (() => void) | undefined;
	latest: number;
	onHistory: () => void;
	/** Passed only while the content shows what the version changed */
	onHideChanges: (() => void) | undefined;
	children: ReactNode;
}) {
	const { onLatest, onHideChanges } = props;
	return (
		<div
			role="toolbar"
			aria-label={t("この文書の操作", "Document tools")}
			className="flex max-w-full flex-wrap items-center justify-end gap-x-0.5 rounded-field border border-base-300 bg-base-100 px-1 text-xs whitespace-nowrap shadow-sm"
		>
			{onLatest ? (
				<>
					<span className="pl-2">
						{t(`版${props.version}を見ています`, `Viewing version ${props.version}`)}
					</span>
					<button type="button" className={`${tool} underline`} onClick={onLatest}>
						{t(`最新の版${props.latest}に戻る`, `Back to the latest (${props.latest})`)}
					</button>
				</>
			) : (
				props.children
			)}
			{onHideChanges && (
				<button type="button" className={`${tool} underline`} onClick={onHideChanges}>
					{t("差分を非表示にする", "Hide changes")}
				</button>
			)}
			<button
				type="button"
				className={tool}
				title={t(`履歴（版${props.version}）`, `History (version ${props.version})`)}
				aria-label={t(`履歴（版${props.version}）`, `History (version ${props.version})`)}
				onClick={props.onHistory}
			>
				<svg viewBox="0 0 16 16" className={icon} aria-hidden="true">
					<circle cx="8" cy="8" r="5.5" strokeWidth="1.3" />
					<path d="M8 5v3.2l2.2 1.4" strokeWidth="1.3" strokeLinecap="round" />
				</svg>
			</button>
		</div>
	);
}

/** Folds the buttons at the top right together. Used to see the content behind them */
export function FoldButton({
	folded,
	onChange,
}: {
	folded: boolean;
	onChange: (folded: boolean) => void;
}) {
	const label = folded ? t("ボタンを出す", "Show buttons") : t("ボタンを畳む", "Hide buttons");
	return (
		<button
			type="button"
			title={label}
			data-folded={folded || undefined}
			aria-label={label}
			aria-expanded={!folded}
			className={`btn btn-sm relative w-6 border-base-300 bg-base-100 px-0 shadow-sm ${folded ? "opacity-70 hover:opacity-100" : ""}`}
			onClick={() => onChange(!folded)}
		>
			<svg viewBox="0 0 10 10" className="size-3 fill-none stroke-current" aria-hidden="true">
				<path
					d={folded ? "M6.5 2 3.5 5 6.5 8" : "M3.5 2 6.5 5 3.5 8"}
					strokeWidth="1.3"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
			</svg>
		</button>
	);
}

/** Menu that opens right below its button */
export function Dropdown({
	label,
	align = "right",
	content,
	children,
}: {
	label: string;
	/** Which side of the menu lines up with the button */
	align?: "left" | "right";
	content: ReactNode;
	children: (id: string) => ReactNode;
}) {
	const id = useId();
	const menu = useRef<HTMLDivElement>(null);
	return (
		<>
			<button
				type="button"
				popoverTarget={id}
				title={label}
				aria-label={label}
				className={tool}
				onClick={(event) => {
					const box = event.currentTarget.getBoundingClientRect();
					menu.current?.style.setProperty("top", `${box.bottom + 6}px`);
					const at = align === "left" ? box.left : innerWidth - box.right;
					menu.current?.style.setProperty(align, `${at}px`);
				}}
			>
				{content}
			</button>
			<div
				ref={menu}
				id={id}
				popover="auto"
				className="fixed inset-auto m-0 rounded-box border border-base-300 bg-base-100 text-xs text-base-content shadow-lg"
			>
				{children(id)}
			</div>
		</>
	);
}

export type WorkMode = "edit" | "suggest" | "view";
const MODES: Array<[WorkMode, string, string]> = [
	[
		"edit",
		t("編集", "Edit"),
		t("本文を直接書き換え、新しい版として保存する", "Change the text and save it as a new version"),
	],
	[
		"suggest",
		t("提案", "Propose"),
		t(
			"書き換えを提案として記録する。承認するまで本文は変わらない",
			"Record your edits as proposals. The text does not change until they are approved",
		),
	],
	[
		"view",
		t("閲覧", "View"),
		t("書き換えずに読む。コメントは付けられる", "Read without editing. You can still comment"),
	],
];

export function ModePicker({
	mode,
	onChange,
}: {
	mode: WorkMode;
	onChange: (mode: WorkMode) => void;
}) {
	const name = MODES.find(([value]) => value === mode)?.[1];
	return (
		<Dropdown
			label={t(`モード：${name}`, `Mode: ${name}`)}
			content={
				<>
					{name}
					<svg viewBox="0 0 10 10" className="size-2.5 fill-none stroke-current" aria-hidden="true">
						<path d="M2 3.5 5 6.5 8 3.5" strokeWidth="1.4" />
					</svg>
				</>
			}
		>
			{(id) => (
				<div role="menu" className="w-64 p-1">
					{MODES.map(([value, label, description]) => (
						<button
							key={value}
							type="button"
							role="menuitemradio"
							aria-label={label}
							aria-checked={value === mode}
							popoverTarget={id}
							popoverTargetAction="hide"
							className={`block w-full cursor-pointer rounded-field px-3 py-2 text-left hover:bg-base-200 ${value === mode ? "bg-base-200" : ""}`}
							onClick={() => onChange(value)}
						>
							<span className="text-[0.8125rem] font-semibold">{label}</span>
							<span className="mt-0.5 block leading-relaxed text-base-content/70">
								{description}
							</span>
						</button>
					))}
				</div>
			)}
		</Dropdown>
	);
}

/** Picks a figure or image in an HTML document to comment on */
export const PickButton = ({ active, onClick }: { active: boolean; onClick: () => void }) => (
	<button
		type="button"
		title={t("図にコメント", "Comment on a figure")}
		aria-label={t("図にコメント", "Comment on a figure")}
		aria-pressed={active}
		className={active ? "btn btn-accent btn-xs h-6.5 min-w-7 px-1.5" : tool}
		onClick={onClick}
	>
		<svg viewBox="0 0 16 16" className={icon} aria-hidden="true">
			<path
				d="M13.5 7V3.5a1 1 0 0 0-1-1h-9a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1H6M2.5 9.5l3-3 2 2M9 9l5 2-2.2.8L11 14z"
				strokeWidth="1.2"
				strokeLinejoin="round"
			/>
		</svg>
	</button>
);

/** Shown at the top right only while there is no connection to the server */
export const Reconnecting = () => (
	<div
		role="status"
		title={t(
			"サーバーにつながりません。つながりしだい、最新の内容に更新します。",
			"The server cannot be reached. The page will update as soon as it can be.",
		)}
		className="truncate rounded-field border border-base-300 bg-base-100 px-2.5 text-xs leading-7.5 shadow-sm"
	>
		{t("再接続中", "Reconnecting")}
	</div>
);

/** Notice shown below the toolbar */
export const Message = ({ children, live = false }: { children: ReactNode; live?: boolean }) => (
	<p
		role={live ? "status" : undefined}
		className="w-72 rounded-box border border-base-300 bg-base-100 px-3 py-2 text-xs leading-relaxed shadow-sm"
	>
		{children}
	</p>
);

const PAPERS: Array<[string, string]> = [
	["#f7f6e9", t("生成り", "Cream")],
	["#ffffff", t("白", "White")],
	["#eef0f2", t("薄い灰", "Light gray")],
	["#1d1f23", t("黒", "Black")],
];

/** Background color for Markdown. Remembered in this browser */
export function usePaper(): [string, (color: string) => void] {
	const [saved, setColor] = useStored("hikidashi:paper");
	return [/^#[0-9a-f]{6}$/.test(saved) ? saved : "#f7f6e9", setColor];
}

/** Button that shows the current background color. Pressing it opens the choices */
export const PaperButton = (props: { color: string; onChange: (color: string) => void }) => (
	<Dropdown
		label={t("背景の色", "Background color")}
		content={
			<span
				className="size-4 rounded-full border border-base-content/40"
				style={{ backgroundColor: props.color }}
			/>
		}
	>
		{() => (
			<div className="px-3 py-2.5">
				<PaperPicker {...props} />
			</div>
		)}
	</Dropdown>
);

function PaperPicker({ color, onChange }: { color: string; onChange: (color: string) => void }) {
	const isCustom = !PAPERS.some(([value]) => value === color);
	const ring = (on: boolean): string =>
		`size-4.5 cursor-pointer rounded-full border border-base-content/25 ${on ? "outline-2 outline-offset-2 outline-base-content/70" : ""}`;
	return (
		<fieldset className="flex flex-wrap items-center gap-2">
			<legend className="float-left">{t("背景", "Background")}</legend>
			{PAPERS.map(([value, name]) => (
				<button
					key={value}
					type="button"
					title={name}
					aria-label={t(`背景を${name}にする`, `${name} background`)}
					aria-pressed={value === color}
					className={ring(value === color)}
					style={{ backgroundColor: value }}
					onClick={() => onChange(value)}
				/>
			))}
			<label
				title={t("ほかの色", "Other color")}
				className={`${ring(isCustom)} relative grid place-items-center overflow-hidden text-[0.6875rem] leading-none`}
				style={isCustom ? { backgroundColor: color } : {}}
			>
				{!isCustom && "＋"}
				<input
					type="color"
					aria-label={t("背景の色を選ぶ", "Choose a background color")}
					className="absolute inset-0 cursor-pointer opacity-0"
					value={color}
					onChange={(event) => onChange(event.target.value)}
				/>
			</label>
		</fieldset>
	);
}

/** Edits that could not be saved or recorded. For HTML, their details can be viewed as well */
export function DraftBar({
	count,
	suggesting,
	drafts,
	outdated,
	saving,
	error,
	onSave,
	onDiscard,
	onShowLatest,
}: {
	count: number;
	/** Submit the edits as proposals instead of saving them */
	suggesting: boolean;
	drafts: Draft[];
	outdated: boolean;
	saving: boolean;
	error: Error | null;
	onSave: () => void;
	onDiscard: (() => void) | undefined;
	/** Given if the edits cannot be saved, because the latest version changed the same text */
	onShowLatest: (() => void) | undefined;
}) {
	const [confirming, setConfirming] = useState(false);
	const title = suggesting
		? t("記録できなかった提案", "Proposals not recorded")
		: t("保存できていない書き換え", "Edits not saved");
	return (
		<section
			className="flex max-h-[60vh] w-72 flex-col gap-2 overflow-y-auto rounded-box border border-accent/50 bg-base-100 px-3 py-2 text-xs shadow-sm"
			aria-label={title}
		>
			<div className="flex flex-wrap items-center justify-between gap-1">
				<h3 className="font-semibold whitespace-nowrap">
					{title} {count}
				</h3>
				<span className="ml-auto flex shrink-0 gap-1">
					{onDiscard && (
						<button
							type="button"
							className="btn btn-ghost btn-xs px-1.5 font-normal"
							disabled={saving}
							onClick={() => setConfirming(true)}
						>
							{t("破棄する", "Discard")}
						</button>
					)}
					<button
						type="button"
						title={shortcut("S")}
						className="btn btn-primary btn-xs px-2"
						disabled={saving}
						onClick={onSave}
					>
						{suggesting ? t("もう一度記録する", "Try again") : t("もう一度保存する", "Try again")}
					</button>
				</span>
			</div>
			{outdated && suggesting && (
				<p className="leading-relaxed">
					{t(
						"書き換えている間に新しい版が届きました。新しい版の同じ箇所への提案として記録します。",
						"A new version arrived while you were editing. Your edits will be recorded as proposals for the same places in it.",
					)}
				</p>
			)}
			<ErrorNote error={error} />
			{onShowLatest && (
				<div className="leading-relaxed">
					{t(
						"新しい版で同じ文が変わっています。残したい文章は「内容を見る」からコピーしてください。",
						"The latest version changed the same text. Copy anything you want to keep from “Show edits”.",
					)}
					<button type="button" className="link mt-1 block" onClick={onShowLatest}>
						{t("保存せずに新しい版を表示する", "Show the latest version without saving")}
					</button>
				</div>
			)}
			{drafts.length > 0 && (
				<details>
					<summary className="cursor-pointer text-base-content/70">
						{t("内容を見る", "Show edits")}
					</summary>
					<ul className="mt-2 flex flex-col gap-2">
						{drafts.map((d) => (
							<li key={d.key}>
								{d.image ? (
									<div className="flex items-center gap-3">
										<img
											src={d.image.url}
											alt=""
											className="size-12 rounded-field border border-base-300 object-contain"
										/>
										<span className="wrap-anywhere">
											{d.before === ""
												? t("画像を追加", "Image added")
												: t(`${d.before} を差し替え`, `${d.before} replaced`)}
										</span>
									</div>
								) : (
									// Line breaks typed in an HTML document arrive as U+2028
									<Change
										before={d.before.replaceAll("\u2028", "\n")}
										after={d.after.replaceAll("\u2028", "\n")}
									/>
								)}
							</li>
						))}
					</ul>
				</details>
			)}
			{confirming && (
				<Modal
					title={t("書き換えを破棄しますか？", "Discard your edits?")}
					onClose={() => setConfirming(false)}
				>
					<p className="text-sm leading-relaxed">
						{t(
							`${title}${count}件を破棄して、本文を元に戻します。`,
							`This discards ${counted(count, "edit")} and restores the text.`,
						)}
					</p>
					<div className="modal-action">
						<button type="button" className="btn btn-ghost" onClick={() => setConfirming(false)}>
							{t("やめる", "Cancel")}
						</button>
						<button
							type="button"
							className="btn btn-error"
							onClick={() => {
								setConfirming(false);
								onDiscard?.();
							}}
						>
							{t("書き換えを破棄する", "Discard edits")}
						</button>
					</div>
				</Modal>
			)}
		</section>
	);
}
