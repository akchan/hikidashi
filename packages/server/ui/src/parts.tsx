import {
	Fragment,
	useEffect,
	useMemo,
	useRef,
	useState,
	type FormEvent,
	type ReactNode,
} from "react";
import type { Edit } from "@hikidashi/core";
import { rowsOf, type Row } from "./diff.ts";
import { LOCALE, t } from "./i18n.ts";
import { initialsOf, useColor, whoStyle } from "./people.ts";

const dateTime = new Intl.DateTimeFormat(LOCALE, { dateStyle: "medium", timeStyle: "short" });
const shortDate = new Intl.DateTimeFormat(LOCALE, { month: "numeric", day: "numeric" });

export function ago(at: number, now = Date.now()): string {
	const minutes = Math.floor((now - at) / 60_000);
	if (minutes < 1) return t("たった今", "just now");
	if (minutes < 60) return t(`${minutes}分前`, `${minutes} min ago`);
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return t(`${hours}時間前`, `${hours} hr ago`);
	const days = Math.floor(hours / 24);
	if (days < 7) return t(`${days}日前`, days === 1 ? "1 day ago" : `${days} days ago`);
	return shortDate.format(at);
}

export const Time = ({ at }: { at: number }) => (
	<time dateTime={new Date(at).toISOString()} title={dateTime.format(at)} className="shrink-0">
		{ago(at)}
	</time>
);

/** Stamp that shows who wrote something, in the color of the author */
export function Stamp({
	name,
	mine,
	filled = false,
}: {
	name: string;
	mine: boolean;
	filled?: boolean;
}) {
	// Darker in light mode and lighter in dark mode, to keep it readable
	const ink = "color-mix(in oklab, rgb(var(--who)) 82%, var(--color-base-content))";
	return (
		<span
			aria-hidden="true"
			data-stamp
			className="grid size-5 shrink-0 place-items-center rounded-full border-[1.5px] text-[0.625rem] leading-none font-bold"
			style={{
				...whoStyle(useColor(name, mine)),
				borderColor: ink,
				backgroundColor: filled ? ink : "transparent",
				color: filled ? "var(--color-base-100)" : ink,
			}}
		>
			{mine ? t("自", "Y") : initialsOf(name)}
		</span>
	);
}

export function Author({ name, mine }: { name: string; mine: boolean }) {
	const [agent = name, host] = name.split("@");
	return (
		<span className="flex min-w-0 items-center gap-2">
			<Stamp name={name} mine={mine} />
			<span className="truncate" title={mine ? undefined : name}>
				<span className="font-semibold">{mine ? t("自分", "You") : agent}</span>
				{!mine && host && <span className="text-base-content/60"> {host}</span>}
			</span>
		</span>
	);
}

const TAG = /<[^>]*>/g;
/** Tags that only divide the text into lines */
const DIVIDER = /^<\/?(p|li|div|br)\s*\/?>$/i;
/**
 * Writes line breaks in place of the tags that only divide the text, to make it readable. Returns
 * the source if there are other tags, if the tags differ, or if nothing else does, because the user
 * must not approve a change that is not shown, such as a link that moves to other words
 */
function readable(before: string, after: string): [string, string] {
	const [a, b] = [before.match(TAG) ?? [], after.match(TAG) ?? []];
	const isSame = a.length === b.length && a.every((tag, i) => tag === b[i] && DIVIDER.test(tag));
	if (!isSame) return [before, after];
	let [from, to] = [before, after];
	// Tags at both ends of both texts would only add empty lines
	for (const edge of [/^<[^>]*>/, /<[^>]*>$/]) {
		while (edge.test(from) && edge.test(to)) {
			[from, to] = [from.replace(edge, ""), to.replace(edge, "")];
		}
	}
	return from === to ? [before, after] : [from.replace(TAG, "\n"), to.replace(TAG, "\n")];
}

/** Characters that are invisible or change the direction of the text around them */
const INVISIBLE = /([\p{Cf}\p{Cc}\u2028\u2029])/u;
/** Zero-width joiners combine emoji, and a CR usually belongs to the line ending */
const isUsual = (char: string, previous = "", next = ""): boolean =>
	char === "\t" ||
	char === "\r" ||
	(char === "\u200d" &&
		/[\p{Extended_Pictographic}\p{M}\p{Sk}]$/u.test(previous) &&
		/^\p{Extended_Pictographic}/u.test(next));

/** Shows the code of each invisible character. In a mark, also shows those that are usual elsewhere */
function visible(text: string, isMarked: boolean): ReactNode {
	const pieces = text.split(isMarked ? /([\p{Cf}\p{Cc}\u2028\u2029\u00a0])/u : INVISIBLE);
	if (pieces.length === 1) return text;
	return pieces.map((piece, i) => {
		// The characters that split the text are at the odd positions
		const isShown =
			i % 2 === 1 &&
			((isMarked && piece === "\r") || !isUsual(piece, pieces[i - 1], pieces[i + 1]));
		if (!isShown) return piece;
		const code = piece.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
		return (
			<span key={i} className="udiff-code" data-text={`U+${code}`}>
				{piece}
			</span>
		);
	});
}

/** Rows of a diff, in the style of diff -u and GitHub. The line numbers show only if isNumbered is set */
export function DiffRows({ rows, isNumbered = false }: { rows: Row[]; isNumbered?: boolean }) {
	return rows.map((row, i) => (
		// The diff is never reordered, so the index is safe to use as the key
		<div key={i} className={`udiff-row udiff-${row.kind}`}>
			{isNumbered && (
				<>
					<span className="udiff-number" data-text={row.before} />
					<span className="udiff-number" data-text={row.after} />
				</>
			)}
			{/* The signs and the numbers come from CSS, and the labels cannot be selected, so copying leaves them out */}
			<span className="udiff-text">
				{row.kind === "removed" && (
					<span className="sr-only select-none">{t("変更前：", "Before: ")}</span>
				)}
				{row.kind === "added" && (
					<span className="sr-only select-none">{t("変更後：", "After: ")}</span>
				)}
				{row.parts.map((part, k) =>
					part.isMarked ? (
						<mark key={k}>{visible(part.text, true)}</mark>
					) : (
						<Fragment key={k}>{visible(part.text, false)}</Fragment>
					),
				)}
				{/* Without a line break, copying leaves out the empty line */}
				{row.parts.every((part) => part.text === "") && "\n"}
			</span>
		</div>
	));
}

/** isHtml tells whether before and after are HTML source */
export function Change({
	before,
	after,
	split,
	isHtml = false,
}: Pick<Edit, "before" | "after" | "split"> & { isHtml?: boolean }) {
	const rows = useMemo(
		() => rowsOf(...(isHtml ? readable(before, after) : ([before, after] as const)), split),
		[before, after, split, isHtml],
	);
	return (
		<div className="udiff max-h-80 shrink-0 overflow-y-auto">
			<DiffRows rows={rows} />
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

/** Text field that can be submitted with Command + Enter or Ctrl + Enter */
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
		if (autoFocus) field.current?.focus({ preventScroll: true });
	}, [autoFocus]);
	const post = (): void => {
		if (text.trim() === "" || pending) return;
		// Keep the text if submitting fails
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
					}
				}}
			/>
			{(text !== "" || onCancel) && (
				<div className="flex items-center justify-end gap-2">
					{onCancel && (
						<button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
							{t("やめる", "Cancel")}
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
