import type { ReactNode } from "react";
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
	["strong", "太字", <b key="b">B</b>],
	[
		"em",
		"斜体",
		<i key="i" className="font-serif">
			I
		</i>,
	],
	["strike", "取り消し線", <s key="s">S</s>],
	["code", "コード", <Icon key="c" path="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />],
	[
		"math",
		"数式",
		<i key="m" className="font-serif">
			x²
		</i>,
	],
];
const BLOCKS: Array<[Block, string]> = [
	["bullet", "箇条書き"],
	["number", "番号付きリスト"],
	["task", "チェックリスト"],
	["quote", "引用"],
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

/** 選んだ文章に書式を付け、表などを加えるボタン */
export function FormatBar({ formats, ...on }: { formats: Formats } & FormatActions) {
	const { heading, block, inline } = formats;
	const isAll = formats.scope === "all";
	return (
		<div
			role="toolbar"
			aria-label="書式"
			className="flex h-8 items-center gap-0.5 rounded-field border border-base-300 bg-base-100 px-0.5 text-xs text-base-content shadow-md"
			// 本文の選択を保つ
			onMouseDown={(event) => event.preventDefault()}
		>
			{isAll && (
				<Dropdown
					label="見出し"
					align="left"
					content={
						<>
							{heading ? `見出し${heading}` : "本文"}
							<Arrow />
						</>
					}
				>
					{(id) => (
						<div role="menu" className="p-1">
							{["本文", "見出し1", "見出し2", "見出し3", "見出し4"].map((name, level) => (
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
					title={label}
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
						title="リンク"
						aria-label="リンク"
						className={tool}
						onClick={on.onLink}
					>
						<Icon path="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2A2.6 2.6 0 0 0 9 3.3l-.9.9M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9A2.6 2.6 0 0 0 7 12.7l.9-.9" />
					</button>
					<Dropdown
						label="リストと引用"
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
						label="挿入"
						align="left"
						content={
							<>
								挿入
								<Arrow />
							</>
						}
					>
						{(id) => (
							<div role="menu" className="p-1">
								<TablePicker menu={id} onPick={on.onTable} />
								<Item menu={id} onClick={on.onImage}>
									画像
								</Item>
								<Item menu={id} onClick={on.onRule}>
									区切り線
								</Item>
								<Item menu={id} onClick={on.onCodeBlock}>
									コードブロックにする
								</Item>
							</div>
						)}
					</Dropdown>
				</>
			)}
		</div>
	);
}

/** 表の大きさを、升目で選ぶ。色を付ける範囲は CSS だけで決める */
const TablePicker = ({
	menu,
	onPick,
}: {
	menu: string;
	onPick: (columns: number, rows: number) => void;
}) => (
	<div className="mb-1 border-b border-base-300 px-3 pt-1 pb-2.5">
		<p className="mb-1.5">表（列×行）</p>
		<div className="md-table-picker">
			{Array.from({ length: ROWS }, (_, row) => (
				<div key={row}>
					{Array.from({ length: COLUMNS }, (_unused, column) => {
						const label = `${column + 1}列${row + 1}行の表`;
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
