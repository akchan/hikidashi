import { useId, useRef, type ReactNode, type Ref } from "react";
import type { Draft } from "./drafts.ts";
import { Change, ErrorNote } from "./parts.tsx";
import { useStored } from "./stored.ts";

export const tool = "btn btn-ghost btn-xs h-7.5 min-w-7 px-1.5 font-normal";
const icon = "size-4 fill-none stroke-current";

/** 開いている文書の操作。帯にせず、本文の右上に重ねる */
export function Tools(props: {
	version: number;
	/** 以前の版を見ているときだけ渡す */
	onLatest: (() => void) | undefined;
	latest: number;
	onHistory: () => void;
	children: ReactNode;
}) {
	const { onLatest } = props;
	return (
		<div
			role="toolbar"
			aria-label="この文書の操作"
			className="flex items-center gap-0.5 rounded-field border border-base-300 bg-base-100 px-1 text-xs shadow-sm"
		>
			{onLatest ? (
				<>
					<span className="pl-2">版{props.version}を見ています</span>
					<button type="button" className={`${tool} underline`} onClick={onLatest}>
						最新の版{props.latest}に戻る
					</button>
				</>
			) : (
				props.children
			)}
			<button
				type="button"
				className={tool}
				title={`履歴（版${props.version}）`}
				aria-label={`履歴（版${props.version}）`}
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

/** 右上のボタンをまとめて畳む。裏に回り込んだ本文を見るために使う */
export function FoldButton({
	folded,
	drafts,
	onChange,
}: {
	folded: boolean;
	/** 畳んでいる間も、保存していない書き換えがあることを示す */
	drafts: number;
	onChange: (folded: boolean) => void;
}) {
	const label = folded ? "ボタンを出す" : "ボタンを畳む";
	const hasDot = folded && drafts > 0;
	return (
		<button
			type="button"
			title={hasDot ? `${label}（保存していない書き換え ${drafts}）` : label}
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
			{hasDot && <span className="absolute -top-1 -left-1 size-2 rounded-full bg-accent" />}
		</button>
	);
}

/** ボタンのすぐ下に出す選択肢 */
export function Dropdown({
	label,
	align = "right",
	content,
	children,
}: {
	label: string;
	/** 選択肢の、ボタンとそろえる側 */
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
	["edit", "編集", "本文を直接書き換え、新しい版として保存する"],
	["suggest", "提案", "書き換えを変更履歴として記録する。承認するまで本文は変わらない"],
	["view", "閲覧", "書き換えずに読む。コメントは付けられる"],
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
			label={`モード：${name}`}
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

/** HTML の図や画像を選んで、コメントを付ける */
export const PickButton = ({ active, onClick }: { active: boolean; onClick: () => void }) => (
	<button
		type="button"
		title="図にコメント"
		aria-label="図にコメント"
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

/** ツールバーの下に出す知らせ */
export const Message = ({ children, live = false }: { children: ReactNode; live?: boolean }) => (
	<p
		role={live ? "status" : undefined}
		className="w-72 rounded-box border border-base-300 bg-base-100 px-3 py-2 text-xs leading-relaxed shadow-sm"
	>
		{children}
	</p>
);

const PAPERS: Array<[string, string]> = [
	["#f7f6e9", "生成り"],
	["#ffffff", "白"],
	["#eef0f2", "薄い灰"],
	["#1d1f23", "黒"],
];

/** Markdown の背景色。このブラウザに覚えておく */
export function usePaper(): [string, (color: string) => void] {
	const [saved, setColor] = useStored("hikidashi:paper");
	return [/^#[0-9a-f]{6}$/.test(saved) ? saved : "#f7f6e9", setColor];
}

/** 今の背景色を示すボタン。押すと選択肢を出す */
export const PaperButton = (props: { color: string; onChange: (color: string) => void }) => (
	<Dropdown
		label="背景の色"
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
			<legend className="float-left">背景</legend>
			{PAPERS.map(([value, name]) => (
				<button
					key={value}
					type="button"
					title={name}
					aria-label={`背景を${name}にする`}
					aria-pressed={value === color}
					className={ring(value === color)}
					style={{ backgroundColor: value }}
					onClick={() => onChange(value)}
				/>
			))}
			<label
				title="ほかの色"
				className={`${ring(isCustom)} relative grid place-items-center overflow-hidden text-[0.6875rem] leading-none`}
				style={isCustom ? { backgroundColor: color } : {}}
			>
				{!isCustom && "＋"}
				<input
					type="color"
					aria-label="背景の色を選ぶ"
					className="absolute inset-0 cursor-pointer opacity-0"
					value={color}
					onChange={(event) => onChange(event.target.value)}
				/>
			</label>
		</fieldset>
	);
}

/** まだ保存していない書き換え。HTML では、中身も確認できるようにする */
export function DraftBar({
	count,
	suggesting,
	drafts,
	outdated,
	saving,
	error,
	saveRef,
	held,
	onSave,
	onOtherKey,
	onDiscard,
}: {
	count: number;
	/** 保存せずに、提案として出す */
	suggesting: boolean;
	drafts: Draft[];
	outdated: boolean;
	saving: boolean;
	error: Error | null;
	saveRef: Ref<HTMLButtonElement>;
	/** 自動で選ばれた直後で、まだ押せない */
	held: boolean;
	onSave: () => void;
	/** 保存のボタンが選ばれている間に、押す操作ではないキーが打たれた */
	onOtherKey: () => void;
	onDiscard: () => void;
}) {
	return (
		<section
			className="flex max-h-[60vh] w-72 flex-col gap-2 overflow-y-auto rounded-box border border-accent/50 bg-base-100 px-3 py-2 text-xs shadow-sm"
			aria-label="保存していない書き換え"
		>
			<div className="flex items-center justify-between gap-1">
				<h3 className="font-semibold whitespace-nowrap">
					{suggesting ? "記録できなかった変更" : "保存していない書き換え"} {count}
				</h3>
				<span className="flex shrink-0 gap-1">
					<button
						type="button"
						className="btn btn-ghost btn-xs px-1.5 font-normal"
						disabled={saving}
						onClick={onDiscard}
					>
						捨てる
					</button>
					<button
						ref={saveRef}
						type="button"
						title="⌘S"
						className="btn btn-primary btn-xs px-2"
						disabled={saving}
						aria-disabled={held}
						onClick={onSave}
						onKeyDown={(event) => {
							if (event.repeat || (event.key !== "Enter" && event.key !== " ")) onOtherKey();
						}}
					>
						{suggesting ? "もう一度記録する" : "保存する"}
					</button>
				</span>
			</div>
			{outdated && (
				<p className="leading-relaxed">
					書き換えている間に新しい版が届きました。
					{suggesting
						? "新しい版の同じ箇所への変更として記録します。"
						: "保存すると、新しい版の同じ箇所に反映します。"}
				</p>
			)}
			<ErrorNote error={error} />
			{drafts.length > 0 && (
				<details>
					<summary className="cursor-pointer text-base-content/70">内容を見る</summary>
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
											{d.before === "" ? "画像を追加" : `${d.before} を差し替え`}
										</span>
									</div>
								) : (
									<Change before={d.before} after={d.after} />
								)}
							</li>
						))}
					</ul>
				</details>
			)}
		</section>
	);
}
