import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { diffRegions, type Edit } from "@hikidashi/core";
import { useColor, whoStyle } from "./people.ts";

const dateTime = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "short" });
const shortDate = new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric" });

export function ago(at: number, now = Date.now()): string {
	const minutes = Math.floor((now - at) / 60_000);
	if (minutes < 1) return "たった今";
	if (minutes < 60) return `${minutes}分前`;
	if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}時間前`;
	if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}日前`;
	return shortDate.format(at);
}

export const Time = ({ at }: { at: number }) => (
	<time dateTime={new Date(at).toISOString()} title={dateTime.format(at)} className="shrink-0">
		{ago(at)}
	</time>
);

/** 書いた人を示す判子。色は人ごとに決まる */
export function Stamp({
	name,
	mine,
	filled = false,
}: {
	name: string;
	mine: boolean;
	filled?: boolean;
}) {
	// 明るい画面では濃く、暗い画面では薄くして、読みやすくする
	const ink = "color-mix(in oklab, rgb(var(--who)) 82%, var(--color-base-content))";
	return (
		<span
			aria-hidden="true"
			className="grid size-5 shrink-0 place-items-center rounded-full border-[1.5px] text-[0.625rem] leading-none font-bold"
			style={{
				...whoStyle(useColor(name, mine)),
				borderColor: ink,
				backgroundColor: filled ? ink : "transparent",
				color: filled ? "var(--color-base-100)" : ink,
			}}
		>
			{mine ? "自" : name.slice(0, 1).toUpperCase()}
		</span>
	);
}

export function Author({ name, mine }: { name: string; mine: boolean }) {
	const [agent = name, host] = name.split("@");
	return (
		<span className="flex min-w-0 items-center gap-2">
			<Stamp name={name} mine={mine} />
			<span className="truncate" title={name}>
				<span className="font-semibold">{mine ? "自分" : agent}</span>
				{host && <span className="text-base-content/60"> {host}</span>}
			</span>
		</span>
	);
}

/** タグを除いた、読める形の文章にする */
const readable = (text: string): string =>
	text.replace(/<[^>]*>/g, "").trim() === "" ? text : text.replace(/<[^>]*>/g, "");

type Part = { value: string; removed?: boolean; added?: boolean };

function wordDiff(before: string, after: string, split: Edit["split"]): Part[] {
	const parts: Part[] = [];
	let last = 0;
	const push = (value: string, kind: Omit<Part, "value">): void => {
		if (value) parts.push({ value, ...kind });
	};
	for (const r of diffRegions(before, after, split)) {
		push(before.slice(last, r.start), {});
		push(before.slice(r.start, r.end), { removed: true });
		push(after.slice(r.from, r.to), { added: true });
		last = r.end;
	}
	push(before.slice(last), {});
	return parts;
}

export function Change({ before, after, split }: Pick<Edit, "before" | "after" | "split">) {
	const [from, to] = [readable(before), readable(after)];
	// 文字が同じなら、変わったのはタグだけなので、そのまま見せる
	const [a, b] = from === to ? [before, after] : [from, to];
	const parts = a.length + b.length > 20_000 ? undefined : wordDiff(a, b, split);
	const side = (kind: "removed" | "added", whole: string) =>
		parts
			? parts
					.filter((part) => !part[kind === "removed" ? "added" : "removed"])
					.map((part, i) =>
						part[kind] ? (
							// 差分は並びが変わらないので、位置を key にしてよい
							<mark
								key={i}
								className={`rounded-xs text-inherit ${kind === "removed" ? "bg-base-content/15" : "bg-[rgb(var(--who)/0.24)]"}`}
							>
								{part.value}
							</mark>
						) : (
							part.value
						),
					)
			: whole;
	return (
		<div className="overflow-hidden rounded-field border border-base-300 text-[0.8125rem] leading-relaxed">
			{a !== "" && (
				<p className="max-h-48 overflow-y-auto bg-base-200 px-2.5 py-1.5 wrap-anywhere whitespace-pre-wrap text-base-content/70 line-through decoration-base-content/40">
					<span className="sr-only">変更前：</span>
					{side("removed", a)}
				</p>
			)}
			<p className="max-h-48 overflow-y-auto px-2.5 py-1.5 wrap-anywhere whitespace-pre-wrap">
				<span className="sr-only">変更後：</span>
				{b === "" ? <span className="text-base-content/60">（削除）</span> : side("added", b)}
			</p>
		</div>
	);
}

export function Modal({
	title,
	onClose,
	wide = false,
	children,
}: {
	title: string;
	onClose: () => void;
	wide?: boolean;
	children: ReactNode;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		const element = dialog.current;
		element?.showModal();
		return () => element?.close();
	}, []);
	return (
		<dialog
			ref={dialog}
			className="modal"
			onCancel={(event) => {
				event.preventDefault();
				onClose();
			}}
		>
			<div className={`modal-box ${wide ? "max-w-3xl" : "max-w-md"}`}>
				<h2 className="mb-3 text-base font-bold">{title}</h2>
				{children}
			</div>
		</dialog>
	);
}

/** Command + Enter か Ctrl + Enter で送れる入力欄 */
export function Composer({
	label,
	submit,
	onSubmit,
	onCancel,
	pending,
	autoFocus = false,
}: {
	label: string;
	submit: string;
	onSubmit: (text: string) => Promise<unknown>;
	onCancel?: () => void;
	pending: boolean;
	autoFocus?: boolean;
}) {
	const [text, setText] = useState("");
	const field = useRef<HTMLTextAreaElement>(null);
	useEffect(() => {
		if (autoFocus) field.current?.focus();
	}, [autoFocus]);
	const post = (): void => {
		if (text.trim() === "" || pending) return;
		// 失敗したときは、書いた文章を残す
		void onSubmit(text).then(
			() => setText(""),
			() => undefined,
		);
	};
	return (
		<form
			className="flex flex-col gap-2"
			onSubmit={(event: FormEvent) => {
				event.preventDefault();
				post();
			}}
		>
			<textarea
				ref={field}
				aria-label={label}
				placeholder={label}
				className="textarea field-sizing-content max-h-60 min-h-9 w-full resize-none text-[0.8125rem] leading-relaxed"
				rows={1}
				value={text}
				onChange={(event) => setText(event.target.value)}
				onKeyDown={(event) => {
					if (event.nativeEvent.isComposing) return;
					if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
						event.preventDefault();
						post();
					} else if (event.key === "Escape" && onCancel) {
						event.stopPropagation();
						onCancel();
					}
				}}
			/>
			{(text !== "" || onCancel) && (
				<div className="flex items-center justify-end gap-2">
					{onCancel && (
						<button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
							やめる
						</button>
					)}
					<button
						type="submit"
						className="btn btn-primary btn-sm"
						disabled={pending || text.trim() === ""}
					>
						{submit}
					</button>
				</div>
			)}
		</form>
	);
}

export const ErrorNote = ({ error }: { error: Error | null }) =>
	error && (
		<p role="alert" className="rounded-field bg-error/10 px-2.5 py-1.5 text-[0.8125rem] text-error">
			{error.message}
		</p>
	);
