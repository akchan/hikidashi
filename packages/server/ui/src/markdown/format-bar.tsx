import type { ReactNode } from "react";
import { count as counted, shortcut, t } from "../i18n.ts";
import { Dropdown, tool } from "../tools.tsx";
import type { Block, Formats, Inline } from "./format.ts";

const Icon = ({ path }: { path: string }) => (
	<svg viewBox="0 0 16 16" className="size-4 fill-none stroke-current" aria-hidden="true">
		<path d={path} strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
	</svg>
);
const Arrow = () => (
	<svg viewBox="0 0 10 10" className="size-2.5 fill-none stroke-current" aria-hidden="true">
		<path d="M2 3.5 5 6.5 8 3.5" strokeWidth="1.4" />
	</svg>
);

const INLINES: Array<[Inline, string, ReactNode]> = [
	["strong", t("太字", "Bold"), <b key="b">B</b>],
	[
		"em",
		t("斜体", "Italic"),
		<i key="i" className="font-serif">
			I
		</i>,
	],
	["strike", t("取り消し線", "Strikethrough"), <s key="s">S</s>],
	[
		"code",
		t("コード", "Code"),
		<Icon key="c" path="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />,
	],
	[
		"math",
		t("数式", "Formula"),
		<i key="m" className="font-serif">
			x²
		</i>,
	],
];
const BLOCKS: Array<[Block, string]> = [
	["bullet", t("箇条書き", "Bulleted list")],
	["number", t("番号付きリスト", "Numbered list")],
	["task", t("チェックリスト", "Checklist")],
	["quote", t("引用", "Quote")],
];
const LEVELS = [
	t("本文", "Text"),
	...[1, 2, 3, 4, 5, 6].map((n) => t(`見出し${n}`, `Heading ${n}`)),
];
const COLUMNS = 6;
const ROWS = 4;

const Item = (props: {
	menu: string;
	checked?: boolean;
	className?: string;
	onClick: () => void;
	children: ReactNode;
}) => (
	<button
		type="button"
		role={props.checked === undefined ? "menuitem" : "menuitemradio"}
		aria-checked={props.checked}
		popoverTarget={props.menu}
		popoverTargetAction="hide"
		className={`block w-full cursor-pointer rounded-field px-3 py-1.5 text-left whitespace-nowrap hover:bg-base-200 ${props.checked ? "bg-base-200 font-semibold" : ""} ${props.className ?? ""}`}
		onClick={props.onClick}
	>
		{props.children}
	</button>
);

export type FormatActions = {
	onInline: (kind: Inline) => void;
	onLink: () => void;
	onHeading: (level: number) => void;
	onBlock: (kind: Block) => void;
	onTable: (columns: number, rows: number) => void;
	onCodeBlock: () => void;
	onRule: () => void;
	onImage: () => void;
};

/** Buttons for formatting the selected text and inserting tables and other elements */
export function FormatBar({ formats, ...on }: { formats: Formats } & FormatActions) {
	const { heading, block, inline } = formats;
	const isAll = formats.scope === "all";
	return (
		<div
			role="toolbar"
			aria-label={t("書式", "Formatting")}
			className="flex h-8 items-center gap-0.5 rounded-field border border-base-300 bg-base-100 px-0.5 text-xs text-base-content shadow-md"
			// Keep the selection in the content
			onMouseDown={(event) => event.preventDefault()}
		>
			{isAll && (
				<Dropdown
					label={t("見出し", "Heading")}
					align="left"
					content={
						<>
							{LEVELS[heading ?? 0]}
							<Arrow />
						</>
					}
				>
					{(id) => (
						<div role="menu" className="p-1">
							{LEVELS.slice(0, 5).map((name, level) => (
								<Item
									key={name}
									menu={id}
									checked={heading === level}
									className={
										[
											"",
											"text-lg font-bold",
											"text-base font-bold",
											"text-sm font-bold",
											"font-bold",
										][level] ?? ""
									}
									onClick={() => on.onHeading(level)}
								>
									{name}
								</Item>
							))}
						</div>
					)}
				</Dropdown>
			)}
			{INLINES.map(([kind, label, content]) => (
				<button
					key={kind}
					type="button"
					title={
						kind === "strong"
							? `${label}${t(`（${shortcut("B")}）`, ` (${shortcut("B")})`)}`
							: label
					}
					aria-label={label}
					aria-pressed={inline.has(kind)}
					className={`${tool} text-[0.8125rem] ${inline.has(kind) ? "bg-base-300" : ""}`}
					onClick={() => on.onInline(kind)}
				>
					{content}
				</button>
			))}
			{isAll && (
				<>
					<button
						type="button"
						title={t("リンク", "Link")}
						aria-label={t("リンク", "Link")}
						className={tool}
						onClick={on.onLink}
					>
						<Icon path="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2A2.6 2.6 0 0 0 9 3.3l-.9.9M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9A2.6 2.6 0 0 0 7 12.7l.9-.9" />
					</button>
					<Dropdown
						label={t("リストと引用", "Lists and quotes")}
						align="left"
						content={
							<>
								<Icon path="M6 4h8M6 8h8M6 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01" />
								<Arrow />
							</>
						}
					>
						{(id) => (
							<div role="menu" className="p-1">
								{BLOCKS.map(([kind, name]) => (
									<Item
										key={kind}
										menu={id}
										checked={block === kind}
										onClick={() => on.onBlock(kind)}
									>
										{name}
									</Item>
								))}
							</div>
						)}
					</Dropdown>
					<Dropdown
						label={t("挿入", "Insert")}
						align="left"
						content={
							<>
								{t("挿入", "Insert")}
								<Arrow />
							</>
						}
					>
						{(id) => (
							<div role="menu" className="p-1">
								<TablePicker menu={id} onPick={on.onTable} />
								<Item menu={id} onClick={on.onImage}>
									{t("画像", "Image")}
								</Item>
								<Item menu={id} onClick={on.onRule}>
									{t("区切り線", "Divider")}
								</Item>
								<Item menu={id} onClick={on.onCodeBlock}>
									{t("コードブロックにする", "Turn into a code block")}
								</Item>
							</div>
						)}
					</Dropdown>
				</>
			)}
		</div>
	);
}

/** Picks the table size on a grid. Which cells are highlighted is determined by CSS alone */
const TablePicker = ({
	menu,
	onPick,
}: {
	menu: string;
	onPick: (columns: number, rows: number) => void;
}) => (
	<div className="mb-1 border-b border-base-300 px-3 pt-1 pb-2.5">
		<p className="mb-1.5">{t("表（列×行）", "Table (columns × rows)")}</p>
		<div className="md-table-picker">
			{Array.from({ length: ROWS }, (_, row) => (
				<div key={row}>
					{Array.from({ length: COLUMNS }, (_unused, column) => {
						const label = t(
							`${column + 1}列${row + 1}行の表`,
							`Table with ${counted(column + 1, "column")} and ${counted(row + 1, "row")}`,
						);
						return (
							<button
								key={column}
								type="button"
								role="menuitem"
								title={label}
								aria-label={label}
								popoverTarget={menu}
								popoverTargetAction="hide"
								onClick={() => onPick(column + 1, row + 1)}
							/>
						);
					})}
				</div>
			))}
		</div>
	</div>
);
