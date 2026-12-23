import {
	defaultKeymap,
	history,
	historyKeymap,
	indentLess,
	indentMore,
	redo,
} from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import {
	Annotation,
	ChangeSet,
	Compartment,
	EditorState,
	Transaction,
	type Extension,
	type TransactionSpec,
} from "@codemirror/state";
import { drawSelection, EditorView, keymap, placeholder } from "@codemirror/view";
import { locateEdit, makeEdit, separateRegions, type Anchor, type Edit } from "@hikidashi/core";
import {
	useEffect,
	useEffectEvent,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
	type ReactNode,
	type Ref,
} from "react";
import type { ImageFile } from "../drafts.ts";
import type { Box } from "../frame-agent.ts";
import { LinkDialog, linkOf, SelectionButtons, type Link } from "../viewer.tsx";
import {
	unseenProposals,
	anchorAt,
	decorations,
	difference,
	hunks,
	localField,
	locateAnchor,
	marksField,
	setFocus,
	setLocal,
	setMarks,
	setSource,
	syntaxAt,
	type Hunk,
	suggestMode,
} from "./state.ts";
import { FormatBar, type FormatActions } from "./format-bar.tsx";
import {
	emptyTable,
	formatsOf,
	insertAfter,
	setBlock,
	setCodeBlock,
	setHeading,
	setLink as makeLink,
	toggleInline,
} from "./format.ts";
import { codeColors, language, type Range } from "./syntax.ts";
import type { Syntax } from "./syntax.ts";
import type { ImageSource, Mark } from "./widgets.ts";
import "./markdown.css";

export type MarkdownItem = {
	id: string;
	color: number;
	kind: Mark["kind"];
	anchor?: Anchor;
	edit?: Edit;
	/** 差し替えを提案されている画像 */
	image?: string;
	before?: string;
};
export type MarkdownHandle = {
	reveal: (id: string) => void;
	/** 保存する変更。終わったら、結果に合わせてどれか1つを呼ぶ */
	beginSave: () => {
		edits: Edit[];
		/** 保存した本文を新しい基準にする */
		saved: () => void;
		/** 提案にしたので、本文を書き換える前に戻す */
		suggested: () => void;
		failed: () => void;
	};
	discard: () => void;
	insert: (markup: string) => void;
};
type Props = {
	ref: Ref<MarkdownHandle>;
	content: string;
	readOnly: boolean;
	canComment: boolean;
	/** 提案モード。書き換えた行を離れたら onSettled を呼ぶ */
	suggesting: boolean;
	onSettled: () => void;
	items: MarkdownItem[];
	active: string | undefined;
	images: ImageSource;
	background: string;
	/** unseen は、変更の内容が本文を見ても分からない提案 */
	onLocated: (boxes: Record<string, Box>, contentRight: number, unseen: string[]) => void;
	onSelect: (id: string | undefined) => void;
	onComment: (anchor: Anchor) => void;
	onDrafts: (hunks: Hunk[]) => void;
	onNotice: (message: string) => void;
	onSave: () => void;
	onImage: (file: ImageFile, replaced: string | undefined) => Promise<string | undefined>;
	children: ReactNode;
};

const lock = new Compartment();
const past = new Compartment();
const locked = (readOnly: boolean, suggesting: boolean): Extension => [
	suggestMode.of(suggesting),
	EditorState.readOnly.of(readOnly),
	EditorView.editable.of(!readOnly),
	// 書き換えられないときも、文章を選んでコメントできるようにする
	readOnly ? EditorView.contentAttributes.of({ tabindex: "0" }) : [],
];
const fromServer = Annotation.define<boolean>();
/** 編集中の表のセルを確定する。表を描き直すと、入力中の文字が失われるため */
const commitCell = (view: EditorView): void => {
	const { activeElement } = document;
	if (activeElement instanceof HTMLElement && activeElement.closest(".md-table")) {
		if (view.contentDOM.contains(activeElement)) activeElement.blur();
	}
};

export default function MarkdownEditor(props: Props) {
	const { ref, content, readOnly, items, active, images, suggesting, children } = props;
	const host = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const canvas = useRef<HTMLDivElement>(null);
	const picker = useRef<HTMLInputElement>(null);
	const view = useRef<EditorView>(null);
	/** 保存を始めた時点の本文と、その後の書き換え */
	const saving = useRef<{ base: string; since: ChangeSet }>(null);
	const latestImages = useRef(images);
	const [selection, setSelection] = useState<{ range: Range; box: Box }>();
	const [link, setLink] = useState<Link>();
	const [received, setReceived] = useState(0);

	const measure = useEffectEvent((editor: EditorView): void => {
		const origin = canvas.current?.getBoundingClientRect();
		if (!origin) return;
		const boxes: Record<string, Box> = {};
		const relative = (r: { left: number; right: number; top: number; bottom: number }): Box => ({
			left: r.left - origin.left,
			right: r.right - origin.left,
			top: r.top - origin.top,
			bottom: r.bottom - origin.top,
		});
		for (const mark of editor.state.field(marksField)) {
			const parts = editor.contentDOM.querySelectorAll(`[data-item="${CSS.escape(mark.id)}"]`);
			const rects = [...parts].flatMap((p) => [...p.getClientRects()]);
			const [first, last] = [rects[0], rects.at(-1)];
			if (first && last) boxes[mark.id] = { ...relative(last), top: relative(first).top };
			else {
				// 画面の外の行は、まだ描かれていないので、行の位置で代える
				const line = editor.lineBlockAt(mark.from);
				const left = editor.contentDOM.getBoundingClientRect().left;
				const top = editor.documentTop + line.top;
				boxes[mark.id] = relative({ left, right: left, top, bottom: top + line.height });
			}
		}
		const right = editor.contentDOM.getBoundingClientRect().right - origin.left;
		props.onLocated(boxes, right, unseenProposals(editor.state));
	});
	/** 書き換えた行にカーソルがなければ、その書き換えは終わったとみなす */
	const settle = useEffectEvent((): void => {
		const editor = view.current;
		if (!editor || !props.suggesting || saving.current || editor.composing) return;
		const { state } = editor;
		const { changes } = state.field(localField);
		if (changes.empty) return;
		const { activeElement } = document;
		if (activeElement?.closest(".md-table") && editor.contentDOM.contains(activeElement)) return;
		const { head } = state.selection.main;
		let isInside = false;
		changes.iterChangedRanges((_fromA, _toA, from, to) => {
			const isTouched = state.doc.lineAt(from).from <= head && head <= state.doc.lineAt(to).to;
			if (editor.hasFocus && isTouched) isInside = true;
		});
		if (!isInside) props.onSettled();
	});
	const showSelection = useEffectEvent((range: Range | undefined): void => {
		const editor = view.current;
		const origin = canvas.current?.getBoundingClientRect();
		if (!editor || !origin || !range || !props.canComment) return setSelection(undefined);
		const native = getSelection();
		const rects = native?.rangeCount ? native.getRangeAt(0).getClientRects() : undefined;
		const end = rects?.[rects.length - 1] ?? editor.coordsAtPos(range.to);
		if (!end || !anchorAt(editor.state, range)) return setSelection(undefined);
		setSelection({
			range,
			box: {
				left: end.left - origin.left,
				right: end.right - origin.left,
				top: end.top - origin.top,
				bottom: end.bottom - origin.top,
			},
		});
	});
	const report = useEffectEvent((state: EditorState): void =>
		props.onDrafts(hunks(state.field(localField), state.doc.toString())),
	);
	const typed = useEffectEvent((): void => props.onSelect(undefined));
	const clicked = useEffectEvent((event: MouseEvent): boolean => {
		const target = event.target instanceof Element ? event.target : undefined;
		const url = target?.closest<HTMLElement>("[data-url]")?.dataset["url"];
		if (url && (event.metaKey || event.ctrlKey || readOnly)) {
			setLink(linkOf(url));
			return true;
		}
		const id = target?.closest<HTMLElement>("[data-item]")?.dataset["item"];
		const isNote = items.some((i) => i.id === id && i.kind !== "change");
		if (getSelection()?.isCollapsed !== false || target?.closest(".md-image"))
			props.onSelect(isNote ? id : undefined);
		return false;
	});
	/** 書式の選択肢を開いているときは、選択を残したまま、選択肢だけを閉じる */
	const closeMenu = useEffectEvent((): boolean => {
		const menu = canvas.current?.querySelector<HTMLElement>("[popover]:popover-open");
		menu?.hidePopover();
		return menu != null;
	});
	const saveKey = useEffectEvent((): boolean => {
		props.onSave();
		return true;
	});
	const takeImage = useEffectEvent((file: File | undefined, at?: number): boolean => {
		const editor = view.current;
		if (!editor || readOnly || !file?.type.startsWith("image/")) return false;
		void file.arrayBuffer().then(async (data) => {
			const markup = await props.onImage({ name: file.name, mime: file.type, data }, undefined);
			if (markup === undefined) return;
			const from = Math.min(at ?? editor.state.selection.main.head, editor.state.doc.length);
			const line = editor.state.doc.lineAt(from);
			// 文の途中では、その段落のすぐ後に加える
			const insert = line.text.trim() === "" ? markup : `\n\n${markup}`;
			editor.dispatch({ changes: { from: line.to, insert }, userEvent: "input.paste" });
		});
		return true;
	});

	useLayoutEffect(() => {
		if (!host.current) return undefined;
		const table = {
			onSource: (from: number): void => {
				editor.focus();
				editor.dispatch({ effects: setSource.of(from), selection: { anchor: from } });
			},
			onSelection: (range: Range | undefined): void => showSelection(range),
			// 確定したセルの内容が画面に伝わってから保存する
			onSave: (): void => void setTimeout(saveKey),
		};
		const editor = new EditorView({
			parent: host.current,
			state: EditorState.create({
				doc: content,
				extensions: [
					// 改行の文字を変えず、位置を元の本文と一致させる
					EditorState.lineSeparator.of("\n"),
					lock.of(locked(readOnly, props.suggesting)),
					indentUnit.of("  "),
					past.of(history()),
					drawSelection(),
					placeholder("ここに文章を書く"),
					EditorView.lineWrapping,
					EditorView.contentAttributes.of({ "aria-label": "本文", spellcheck: "false" }),
					keymap.of([
						{ key: "Mod-s", run: () => saveKey(), preventDefault: true },
						{ key: "Mod-Shift-z", run: redo },
						{ key: "Escape", run: () => closeMenu() },
						{ key: "Tab", run: indentMore, shift: indentLess },
						...defaultKeymap,
						...historyKeymap,
					]),
					language,
					codeColors,
					decorations(() => latestImages.current, table),
					EditorView.focusChangeEffect.of((_state, isFocused) => setFocus.of(isFocused)),
					EditorView.domEventHandlers({
						click: (event) => clicked(event),
						focusout: () => void setTimeout(settle),
						paste: (event) => takeImage(event.clipboardData?.files[0]),
						drop: (event, target) => {
							const at = target.posAtCoords({ x: event.clientX, y: event.clientY });
							return takeImage(event.dataTransfer?.files[0], at ?? undefined);
						},
					}),
					EditorView.updateListener.of((update) => {
						const { state } = update;
						if (update.docChanged) {
							if (saving.current)
								saving.current.since = saving.current.since.compose(update.changes);
							if (!update.transactions.some((tr) => tr.annotation(fromServer))) typed();
						}
						if (state.field(localField) !== update.startState.field(localField)) report(state);
						if (update.selectionSet || update.docChanged || update.focusChanged) {
							setTimeout(settle);
							const { main } = state.selection;
							update.view.requestMeasure({
								key: "selection",
								read: () => undefined,
								write: () => showSelection(update.view.hasFocus && !main.empty ? main : undefined),
							});
						}
						update.view.requestMeasure({
							key: "boxes",
							read: () => undefined,
							write: (_value, target) => measure(target),
						});
					}),
				],
			}),
		});
		view.current = editor;
		if (content === "" && !readOnly) editor.focus();
		return () => {
			editor.destroy();
			view.current = null;
		};
		// 本文の更新は下の effect で差分として反映するので、作り直さない
		// oxlint-disable-next-line react-hooks/exhaustive-deps
	}, []);
	useEffect(() => {
		view.current?.dispatch({ effects: lock.reconfigure(locked(readOnly, suggesting)) });
	}, [readOnly, suggesting]);

	// 記録している間に終わった書き換えも、続けて記録する
	useEffect(() => settle(), [received]);

	// 新しい版が届いたら、保存していない書き換えを残したまま取り込む
	const onOverlap = useEffectEvent(() =>
		props.onNotice(
			"書き換えている箇所に、新しい版の変更が重なりました。両方を残したので、見直してください。",
		),
	);
	useEffect(() => {
		const editor = view.current;
		if (!editor || saving.current) return;
		const { base } = editor.state.field(localField);
		if (base === content) return;
		commitCell(editor);
		const { changes: local } = editor.state.field(localField);
		const remote = difference(base, content);
		let overlaps = false;
		local.iterChangedRanges((from, to) => {
			if (remote.touchesRange(from, to) !== false) overlaps = true;
		});
		editor.dispatch({
			changes: remote.map(local),
			effects: setLocal.of({ base: content, changes: local.map(remote, true) }),
			annotations: [fromServer.of(true), Transaction.addToHistory.of(false)],
		});
		if (overlaps) onOverlap();
	}, [content, received]);

	useEffect(() => {
		const editor = view.current;
		if (!editor) return;
		latestImages.current = images;
		const { state } = editor;
		const syntax = syntaxAt(state);
		const { base, changes } = state.field(localField);
		const marks = items.flatMap((item): Mark[] => {
			const { id, color, kind, before } = item;
			const mark = {
				id,
				color,
				kind,
				active: id === active,
				...(before === undefined ? {} : { before }),
			};
			if (item.edit) {
				const at = locateEdit(base, item.edit);
				if ("matches" in at) return [];
				const { before: old, after, split } = item.edit;
				return separateRegions(old, after, split).map((r) => {
					const from = changes.mapPos(at.start + r.start, 1);
					const to = Math.max(from, changes.mapPos(at.start + r.end, -1));
					return { ...mark, from, to, after: after.slice(r.from, r.to) };
				});
			}
			const range = item.image
				? syntax.spans.find((s) => s.kind === "image" && s.ref === item.image)
				: item.anchor && locateAnchor(syntax, item.anchor);
			return range ? [{ ...mark, from: range.from, to: range.to }] : [];
		});
		// 表のセルを編集している間は、終わってから印を更新する
		const { activeElement } = document;
		const isInCell =
			activeElement?.closest(".md-table") && editor.contentDOM.contains(activeElement);
		const apply = (): void => {
			if (view.current === editor) editor.dispatch({ effects: setMarks.of(marks) });
		};
		if (!isInCell) return apply();
		const later = (): void => queueMicrotask(apply);
		activeElement?.addEventListener("blur", later, { once: true });
		return () => activeElement?.removeEventListener("blur", later);
	}, [items, active, images, content, received]);

	useImperativeHandle(ref, () => ({
		reveal: (id) => {
			const editor = view.current;
			const mark = editor?.state.field(marksField).find((m) => m.id === id);
			if (editor && mark)
				editor.dispatch({ effects: EditorView.scrollIntoView(mark.from, { y: "center" }) });
		},
		beginSave: () => {
			const editor = view.current;
			if (!editor) throw new Error("本文が表示されていません");
			commitCell(editor);
			const { state } = editor;
			const local = state.field(localField);
			const edits = hunks(local, state.doc.toString()).map((h) =>
				makeEdit(local.base, h.from, h.to, h.after),
			);
			saving.current = { base: state.doc.toString(), since: ChangeSet.empty(state.doc.length) };
			const finish = (): void => {
				saving.current = null;
				setReceived((n) => n + 1);
			};
			return {
				edits,
				saved: () => {
					if (saving.current) {
						const { base, since } = saving.current;
						editor.dispatch({ effects: setLocal.of({ base, changes: since }) });
					}
					finish();
				},
				suggested: () => {
					if (saving.current) {
						const { since } = saving.current;
						const undo = local.changes.invert(textOf(local.base));
						editor.dispatch({
							changes: undo.map(since),
							effects: setLocal.of({ base: local.base, changes: since.map(undo, true) }),
							annotations: [fromServer.of(true), Transaction.addToHistory.of(false)],
						});
						// 記録した書き換えは本文から取り除いたので、取り消しの対象からも外す
						editor.dispatch({ effects: past.reconfigure([]) });
						editor.dispatch({ effects: past.reconfigure(history()) });
					}
					finish();
				},
				failed: finish,
			};
		},
		discard: () => {
			const editor = view.current;
			if (!editor) return;
			commitCell(editor);
			const { base, changes } = editor.state.field(localField);
			editor.dispatch({
				changes: changes.invert(textOf(base)),
				effects: setLocal.of({ base, changes: ChangeSet.empty(base.length) }),
			});
		},
		insert: (markup) => {
			const editor = view.current;
			editor?.dispatch(editor.state.replaceSelection(markup));
		},
	}));

	const image =
		selection &&
		view.current &&
		syntaxAt(view.current.state).spans.find(
			(s) => s.kind === "image" && s.from === selection.range.from && s.to === selection.range.to,
		);
	const formats =
		selection && view.current && !readOnly
			? formatsOf(view.current.state, syntaxAt(view.current.state), selection.range)
			: undefined;
	const format = (
		make: (state: EditorState, syntax: Syntax, range: Range) => TransactionSpec | undefined,
	): void => {
		const editor = view.current;
		if (!editor || !selection) return;
		const spec = make(editor.state, syntaxAt(editor.state), selection.range);
		if (!spec)
			return props.onNotice(
				"Markdown の決まりで、この範囲にはこの書式を付けられません。範囲を変えるか、前後に空白を入れてください。",
			);
		// 表のセルを選んでいるときは、選択が本文の側にない
		if (formats?.scope === "inline") {
			editor.dispatch({ ...spec, selection: undefined });
			setSelection(undefined);
		} else {
			editor.focus();
			editor.dispatch(spec);
		}
	};
	const insertBlock = (text: string): number | undefined => {
		const editor = view.current;
		if (!editor || !selection) return undefined;
		const { state } = editor;
		const { spec, at } = insertAfter(state, syntaxAt(state), selection.range, text);
		editor.focus();
		editor.dispatch({
			...spec,
			effects: EditorView.scrollIntoView(at, { y: "nearest", yMargin: 80 }),
		});
		return at;
	};
	const actions: FormatActions = {
		onInline: (kind) => format((...at) => toggleInline(...at, kind)),
		onLink: () => format(makeLink),
		onHeading: (level) => format((...at) => setHeading(...at, level)),
		onBlock: (kind) => format((...at) => setBlock(...at, kind)),
		onCodeBlock: () => format(setCodeBlock),
		onRule: () => void insertBlock("---"),
		onImage: () => picker.current?.click(),
		onTable: (columns, rows) => {
			const at = insertBlock(emptyTable(columns, rows));
			const focusCell = (): boolean => {
				const editor = view.current;
				const table = [...(editor?.contentDOM.querySelectorAll(".md-table") ?? [])].find(
					(t) => editor?.posAtDOM(t) === at,
				);
				table?.querySelector<HTMLElement>("th")?.focus();
				return table !== undefined;
			};
			// 画面の外に加えたときは、移動して描かれるのを待つ
			if (!focusCell()) requestAnimationFrame(focusCell);
		},
	};
	return (
		<div
			ref={scroller}
			className="md-scroller relative min-h-0 flex-1 overflow-y-auto"
			style={{ backgroundColor: props.background }}
			data-ink={isDark(props.background) ? "light" : "dark"}
		>
			<div ref={canvas} className="relative min-h-full">
				<div ref={host} className="md-page" />
				{children}
				{selection && (
					<SelectionButtons
						box={selection.box}
						before={
							formats && formats.scope !== "none" && <FormatBar formats={formats} {...actions} />
						}
					>
						<button
							type="button"
							className="btn btn-primary btn-sm shadow-md"
							onMouseDown={(event) => event.preventDefault()}
							onClick={() => {
								const anchor = view.current && anchorAt(view.current.state, selection.range);
								setSelection(undefined);
								if (anchor) props.onComment(anchor);
							}}
						>
							コメントする
						</button>
						{image?.kind === "image" && !readOnly && (
							<button
								type="button"
								className="btn btn-sm shadow-md"
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => picker.current?.click()}
							>
								画像を差し替える
							</button>
						)}
					</SelectionButtons>
				)}
				<input
					ref={picker}
					type="file"
					accept="image/*"
					aria-label="新しい画像"
					className="hidden"
					onChange={async (event) => {
						const [file] = event.target.files ?? [];
						event.target.value = "";
						if (!file) return;
						if (image?.kind !== "image") {
							takeImage(file, selection?.range.to);
							return;
						}
						const data = await file.arrayBuffer();
						await props.onImage({ name: file.name, mime: file.type, data }, image.ref);
					}}
				/>
			</div>
			{link && <LinkDialog link={link} onClose={() => setLink(undefined)} />}
		</div>
	);
}

const textOf = (source: string) =>
	EditorState.create({ doc: source, extensions: EditorState.lineSeparator.of("\n") }).doc;

/** 背景の明るさに合わせて、文字の色を決める */
function isDark(color: string): boolean {
	const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16));
	return r * 0.299 + g * 0.587 + b * 0.114 < 140;
}
