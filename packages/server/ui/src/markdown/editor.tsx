import {
	defaultKeymap,
	history,
	historyKeymap,
	indentLess,
	indentMore,
	redo,
	undo as undoChange,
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
import {
	locateEdit,
	makeEdit,
	separateRegions,
	toLf,
	type Anchor,
	type Edit,
} from "@hikidashi/core";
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
import { BOLD_KEY } from "../bold-key.ts";
import type { ImageFile } from "../drafts.ts";
import type { Box } from "../frame-agent.ts";
import { glide } from "../glide.ts";
import { isDark } from "../look.ts";
import {
	BatchButton,
	LinkDialog,
	linkOf,
	SelectionButtons,
	type Link,
	type Placement,
} from "../viewer.tsx";
import { difference, hunks, type Hunk } from "./difference.ts";
import {
	unseenProposals,
	anchorAt,
	decorations,
	localField,
	locateAnchor,
	proposalsIn,
	marksField,
	setFocus,
	setLocal,
	setMarks,
	setSource,
	syntaxAt,
	showEdits,
	suggestMode,
} from "./state.ts";
import { isMac, t } from "../i18n.ts";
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
import {
	holdsLinkKey,
	activeCell,
	followCell,
	resumeCell,
	type ActiveCell,
	type ImageSource,
	type Mark,
	type PendingCell,
} from "./widgets.ts";
import "./markdown.css";

export type MarkdownItem = {
	id: string;
	color: number;
	kind: Mark["kind"];
	/** A comment without one is on the whole document */
	anchor?: Anchor;
	/** For a change, the edit that would undo it. Its text is shown as removed */
	edit?: Edit;
	/** The image that a proposal would replace */
	image?: string;
	before?: string;
};
export type MarkdownHandle = {
	reveal: (id: string) => void;
	/** The changes to save. When done, call exactly one of the callbacks to match the result */
	beginSave: () => {
		edits: Edit[];
		/**
		 * Makes the saved content the new base. next is the content of the new version, or undefined if
		 * it could not be loaded
		 */
		saved: (next: string | undefined, version: number | undefined) => void;
		/** The edits became proposals, so restore the content to what it was before them */
		suggested: () => void;
		failed: () => void;
	};
	discard: () => void;
	/** Whether an IME is composing text, which must not be saved halfway */
	isComposing: () => boolean;
	insert: (markup: string) => void;
};
type Props = {
	ref: Ref<MarkdownHandle>;
	content: string;
	version: number;
	/** Whether to highlight what the user types, as it will be after it is saved */
	showEdits: boolean;
	readOnly: boolean;
	canComment: boolean;
	/** Suggestion mode. Calls onSettled when the user leaves an edited line */
	suggesting: boolean;
	onSettled: () => void;
	items: MarkdownItem[];
	active: string | undefined;
	images: ImageSource;
	background: string;
	/** unseen lists the proposals whose changes cannot be seen by looking at the content */
	onLocated: (placement: Placement) => void;
	onSelect: (id: string | undefined) => void;
	onComment: (anchor: Anchor) => void;
	/** Shows the proposals in the selected range together */
	onBatch: (ids: string[], box: Box) => void;
	onDrafts: (hunks: Hunk[]) => void;
	/** Whether a table cell holds typed text that onDrafts does not include yet */
	onTyping: (isTyping: boolean) => void;
	onNotice: (message: string) => void;
	/** A new version changed the text that the user was editing, and both texts were kept */
	onOverlap: () => void;
	/** A new version was merged into unsaved edits. places counts what changed in it */
	onMerged: (places: number) => void;
	onSave: () => void;
	onImage: (file: ImageFile, replaced: string | undefined) => Promise<string | undefined>;
	children: ReactNode;
};

const CANNOT_FORMAT = t(
	"Markdown の決まりで、この範囲にはこの書式を付けられません。範囲を変えるか、前後に空白を入れてください。",
	"Markdown does not allow this formatting here. Select a different range, or add spaces around it.",
);

const lock = new Compartment();
const past = new Compartment();
const locked = (readOnly: boolean, suggesting: boolean, hasMarks: boolean): Extension => [
	suggestMode.of(suggesting),
	showEdits.of(hasMarks),
	EditorState.readOnly.of(readOnly),
	EditorView.editable.of(!readOnly),
	// Let the user select text and comment on it even when editing is disabled
	readOnly ? EditorView.contentAttributes.of({ tabindex: "0" }) : [],
];
const fromServer = Annotation.define<boolean>();
/** Leaves the table cell being edited */
const blurCell = (view: EditorView): void => {
	const { activeElement } = document;
	if (activeElement instanceof HTMLElement && activeElement.closest(".md-table")) {
		if (view.contentDOM.contains(activeElement)) activeElement.blur();
	}
};
/** The URL of the link that was clicked, as it is written in the document */
const urlAt = ({ target }: MouseEvent): string | undefined =>
	target instanceof Element ? target.closest<HTMLElement>("[data-url]")?.dataset["url"] : undefined;

export default function MarkdownEditor(props: Props) {
	const { ref, content, version, readOnly, items, active, images, suggesting, children } = props;
	const { showEdits: hasMarks } = props;
	const host = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const canvas = useRef<HTMLDivElement>(null);
	const picker = useRef<HTMLInputElement>(null);
	const view = useRef<EditorView>(null);
	const stopGliding = useRef<() => void>(undefined);
	/** The content when saving started, and the edits made since then */
	const saving = useRef<{
		base: string;
		since: ChangeSet;
		/** Lines added in suggestion mode, which leave the content once they are recorded */
		rows: Array<Range & { isInLine: boolean }>;
	}>(null);
	/** The newest version merged so far */
	const newest = useRef(props.version);
	const latestImages = useRef(images);
	const [selection, setSelection] = useState<{ range: Range; box: Box }>();
	const [link, setLink] = useState<Link>();
	const [received, setReceived] = useState(0);
	/** Text typed in a table cell that is not in the content yet */
	const pending = useRef<PendingCell>(undefined);
	/** The table cell to return to, while the content changes around it */
	const cellAt = useRef<ActiveCell>(undefined);
	/** Whether an IME is composing text, and what waits for it to finish */
	const composing = useRef(false);
	const waiting = useRef<Array<() => void>>([]);
	const commitPending = (): void => {
		if (pending.current) view.current?.dispatch({ changes: pending.current });
		pending.current = undefined;
		props.onTyping(false);
	};
	const runWaiting = (): void => {
		composing.current = false;
		const runs = waiting.current;
		waiting.current = [];
		for (const run of runs) run();
	};
	/** Puts the text typed in a table cell into the content, and does what was waiting for it */
	const finishCell = (editor: EditorView): void => {
		blurCell(editor);
		if (pending.current) commitPending();
		runWaiting();
	};
	/**
	 * Changes the content while the user may be typing in a table cell. Redrawing the table would lose
	 * the typed text and the focus, so commits the text first and returns to the cell afterwards
	 */
	const aroundCell = (editor: EditorView, run: () => void): void => {
		if (composing.current) {
			waiting.current.push(() => aroundCell(editor, run));
			return;
		}
		const cell = activeCell(editor);
		blurCell(editor);
		if (pending.current) commitPending();
		cellAt.current = cell;
		run();
		if (cellAt.current) resumeCell(editor, cellAt.current);
		cellAt.current = undefined;
	};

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
				// Lines outside the viewport have not been drawn yet, so use the position of the line block
				// instead
				const line = editor.lineBlockAt(mark.from);
				const left = editor.contentDOM.getBoundingClientRect().left;
				const top = editor.documentTop + line.top;
				boxes[mark.id] = relative({ left, right: left, top, bottom: top + line.height });
			}
		}
		// Comments on the whole document are shown next to the title
		const title = editor.lineBlockAt(titleAt(editor.state));
		const top = editor.documentTop + title.top;
		const { left } = editor.contentDOM.getBoundingClientRect();
		for (const { id, kind, anchor } of items)
			if (kind === "comment" && !anchor)
				boxes[id] = relative({ left, right: left, top, bottom: top + Math.min(title.height, 40) });
		const right = editor.contentDOM.getBoundingClientRect().right - origin.left;
		props.onLocated({ boxes, contentRight: right, unseen: unseenProposals(editor.state) });
	});
	/** If the caret is not on an edited line, treats that edit as finished */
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
		const isEmpty = !anchorAt(editor.state, range) && proposalsIn(editor.state, range).length < 2;
		if (!end || isEmpty) return setSelection(undefined);
		setSelection({
			range,
			box: {
				left: end.left - origin.left,
				right: end.right - origin.left,
				top: (rects?.[0] ?? end).top - origin.top,
				bottom: end.bottom - origin.top,
			},
		});
	});
	const report = useEffectEvent((state: EditorState): void =>
		props.onDrafts(hunks(state.field(localField), state.doc.toString())),
	);
	const typed = useEffectEvent((): void => props.onSelect(undefined));
	const typing = useEffectEvent((change: PendingCell | undefined): void => {
		pending.current = change;
		props.onTyping(change !== undefined);
	});
	const commit = useEffectEvent(commitPending);
	const isRecording = (at: number): boolean => {
		const { since, rows = [] } = saving.current ?? {};
		return rows.some(
			({ from, to, isInLine }) =>
				since &&
				since.mapPos(from, -1) <= at &&
				// The cell that follows a new one starts where the new one ends
				(isInLine ? at < since.mapPos(to, 1) : at <= since.mapPos(to, 1)),
		);
	};
	const resume = useEffectEvent((): void => {
		if (view.current) runWaiting();
	});
	/** Opens a link in a new tab, or explains why it cannot be opened */
	const openTab = (text: string): void => {
		const found = linkOf(text);
		if (found.url) window.open(found.url, "_blank", "noopener,noreferrer");
		else setLink(found);
	};
	/** On a Mac, a click with Control asks for the context menu and is not reported as a click */
	const menuAsked = useEffectEvent((event: MouseEvent): boolean => {
		const url = urlAt(event);
		if (!isMac || !event.ctrlKey || url === undefined) return false;
		event.preventDefault();
		openTab(url);
		return true;
	});
	const clicked = useEffectEvent((event: MouseEvent): boolean => {
		const target = event.target instanceof Element ? event.target : undefined;
		const url = urlAt(event);
		if (url !== undefined && (isMac ? event.metaKey : event.ctrlKey)) {
			openTab(url);
			return true;
		}
		// A plain click is easy to make by mistake, so ask first. On a proposal, it opens the card
		if (url !== undefined && readOnly && !target?.closest(".md-ins")) {
			setLink(linkOf(url));
			return true;
		}
		const id = target?.closest<HTMLElement>("[data-item]")?.dataset["item"];
		const isNote = items.some((i) => i.id === id && i.kind !== "change");
		if (getSelection()?.isCollapsed !== false || target?.closest(".md-image"))
			props.onSelect(isNote ? id : undefined);
		return false;
	});
	/** If a formatting menu is open, closes only the menu and keeps the selection */
	const closeMenu = useEffectEvent((): boolean => {
		const menu = canvas.current?.querySelector<HTMLElement>("[popover]:popover-open");
		menu?.hidePopover();
		return menu != null;
	});
	/** Makes the range bold, or removes the bold. Returns where the range is afterwards */
	const bold = useEffectEvent((range: Range): Range => {
		const editor = view.current;
		if (!editor) return range;
		const { state } = editor;
		const syntax = syntaxAt(state);
		const { scope } = formatsOf(state, syntax, range);
		const spec = scope === "none" ? undefined : toggleInline(state, syntax, range, "strong");
		if (!spec) {
			props.onNotice(CANNOT_FORMAT);
			return range;
		}
		const { newSelection } = state.update(spec);
		editor.dispatch(editor.hasFocus ? spec : { ...spec, selection: undefined });
		return newSelection.main;
	});
	const boldSelection = useEffectEvent((): boolean => {
		const editor = view.current;
		if (!editor?.hasFocus || editor.state.readOnly) return false;
		const { main } = editor.state.selection;
		if (!main.empty) bold(main);
		return !main.empty;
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
			// In the middle of text, insert right after the paragraph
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
			// Save after the contents of the committed cell have reached the UI
			onSave: (): void => void setTimeout(saveKey),
			onTyping: (change: PendingCell | undefined): void => typing(change),
			// If the table is removed during a composition, its end is not reported
			onLeave: (): void => void setTimeout(resume),
			isRecording,
			onCommit: (): void => commit(),
			onBold: (range: Range): Range => bold(range),
			onHistory: (step: "undo" | "redo", at: number): number | undefined => {
				const { current } = view;
				let next: number | undefined;
				if (!current) return next;
				(step === "undo" ? undoChange : redo)({
					state: current.state,
					dispatch: (change) => {
						const position = change.changes.mapPos(at, 1);
						next = position;
						// The change selects the place where the caret used to be and scrolls to it, which can
						// be far from the table, so put the caret at the table and stay where we are
						const stay = current.scrollSnapshot().map(change.changes);
						current.dispatch([
							change,
							change.state.update({ selection: { anchor: position }, effects: stay ?? [] }),
						]);
					},
				});
				return next;
			},
		};
		const editor = new EditorView({
			parent: host.current,
			state: EditorState.create({
				doc: content,
				extensions: [
					// Keep line break characters unchanged so that positions match the original content
					EditorState.lineSeparator.of("\n"),
					EditorView.clipboardInputFilter.of(toLf),
					lock.of(locked(readOnly, props.suggesting, props.showEdits)),
					indentUnit.of("  "),
					past.of(history()),
					drawSelection(),
					placeholder(t("ここに文章を書く", "Write here")),
					EditorView.lineWrapping,
					EditorView.contentAttributes.of({
						"aria-label": t("本文", "Content"),
						spellcheck: "false",
					}),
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
						contextmenu: (event) => menuAsked(event),
						focusout: () => void setTimeout(settle),
						[BOLD_KEY]: () => boldSelection(),
						paste: (event) => takeImage(event.clipboardData?.files[0]),
						drop: (event, target) => {
							const at = target.posAtCoords({ x: event.clientX, y: event.clientY });
							return takeImage(event.dataTransfer?.files[0], at ?? undefined);
						},
					}),
					EditorView.updateListener.of((update) => {
						const { state } = update;
						if (update.docChanged) {
							const { changes } = update;
							if (cellAt.current) cellAt.current = followCell(cellAt.current, changes);
							if (pending.current) {
								const { from, to, insert } = pending.current;
								const start = changes.mapPos(from, 1);
								const end = Math.max(start, changes.mapPos(to, -1));
								pending.current = { from: start, to: end, insert };
							}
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
		editor.contentDOM.addEventListener("compositionstart", () => {
			composing.current = true;
		});
		// The composed text reaches the cell first
		editor.contentDOM.addEventListener("compositionend", () => setTimeout(resume));
		if (content === "" && !readOnly) editor.focus();
		return () => {
			stopGliding.current?.();
			editor.destroy();
			view.current = null;
		};
		// The effect below applies content updates as diffs, so do not recreate the editor
		// oxlint-disable-next-line react-hooks/exhaustive-deps
	}, []);
	// Show a hand over links while the key that opens them is held
	useEffect(() => {
		const show = (on: boolean): void => void host.current?.toggleAttribute("data-link-key", on);
		// The key can also be pressed or released while another window has the focus, so check it
		// whenever the pointer moves as well
		const onInput = (event: KeyboardEvent | MouseEvent): void => show(holdsLinkKey(event));
		const onBlur = (): void => show(false);
		const inputs = ["keydown", "keyup", "mousemove"] as const;
		// Table cells stop key events from propagating, so capture them early
		for (const type of inputs) window.addEventListener(type, onInput, true);
		window.addEventListener("blur", onBlur);
		return () => {
			for (const type of inputs) window.removeEventListener(type, onInput, true);
			window.removeEventListener("blur", onBlur);
		};
	}, []);
	useEffect(() => {
		view.current?.dispatch({ effects: lock.reconfigure(locked(readOnly, suggesting, hasMarks)) });
	}, [readOnly, suggesting, hasMarks]);

	// Go on to record any edits that were finished while recording
	useEffect(() => settle(), [received]);

	// When a new version arrives, merge it in while keeping unsaved edits
	const applyNext = (next: string): void => {
		const editor = view.current;
		if (!editor) return;
		if (editor.state.field(localField).base === next) return;
		aroundCell(editor, () => mergeNext(editor, next));
	};
	const mergeNext = (editor: EditorView, next: string): void => {
		const { base } = editor.state.field(localField);
		if (base === next) return;
		const { changes: local } = editor.state.field(localField);
		const remote = difference(base, next);
		let overlaps = false;
		local.iterChangedRanges((from, to) => {
			if (remote.touchesRange(from, to) !== false) overlaps = true;
		});
		editor.dispatch({
			changes: remote.map(local),
			effects: setLocal.of({ base: next, changes: local.map(remote, true) }),
			annotations: [fromServer.of(true), Transaction.addToHistory.of(false)],
		});
		if (overlaps) props.onOverlap();
		else if (!local.empty) props.onMerged(hunks({ base, changes: remote }, next).length);
	};
	const merge = useEffectEvent(applyNext);
	useEffect(() => {
		// Merging the content from before the save would remove what was just saved, and move the caret
		if (saving.current || version < newest.current) return;
		newest.current = version;
		merge(content);
	}, [content, version, received]);

	useEffect(() => {
		const editor = view.current;
		if (!editor) return;
		latestImages.current = images;
		const place = (item: MarkdownItem): Mark[] => {
			const { state } = editor;
			const syntax = syntaxAt(state);
			const { base, changes } = state.field(localField);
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
				if (kind === "change") {
					const from = changes.mapPos(at.start, 1);
					const to = Math.max(from, changes.mapPos(at.end, -1));
					return [{ ...mark, from, to, removed: after }];
				}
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
		};
		const isInsertion = (m: Mark): boolean => m.kind === "proposal" && m.from === m.to;
		let isStopped = false;
		// Find the positions at the moment of applying, because the content may change while waiting
		const apply = (): void => {
			if (isStopped || view.current !== editor) return;
			const { activeElement } = document;
			// While a table cell is being edited, wait until it is finished before updating the marks.
			// The focus may also have moved on to another cell
			if (
				activeElement?.closest(".md-table td, .md-table th") &&
				editor.contentDOM.contains(activeElement)
			) {
				activeElement.addEventListener("blur", () => setTimeout(apply), { once: true });
				return;
			}
			const marks = items.flatMap(place);
			// Of the insertions at the same position, the newest one comes first when approved as well
			const ordered = [
				...marks.filter((m) => !isInsertion(m)),
				...marks.filter(isInsertion).toReversed(),
			];
			editor.dispatch({ effects: setMarks.of(ordered) });
		};
		apply();
		return () => {
			isStopped = true;
		};
	}, [items, active, images, content, received]);

	useImperativeHandle(ref, () => ({
		reveal: (id) => {
			const editor = view.current;
			const box = scroller.current;
			if (!editor || !box) return;
			const isWhole = items.some((i) => i.id === id && i.kind === "comment" && !i.anchor);
			const find = (): number | undefined =>
				isWhole
					? titleAt(editor.state)
					: editor.state.field(marksField).find((m) => m.id === id)?.from;
			stopGliding.current?.();
			if (find() === undefined) return;
			/** The position that puts the target in the middle, or its start at the top if it is tall */
			const goal = (): number => {
				const at = find();
				if (at === undefined) return box.scrollTop;
				const part = editor.contentDOM.querySelector(`[data-item="${CSS.escape(id)}"]`);
				const block = editor.lineBlockAt(at);
				const top = editor.documentTop + block.top;
				// Lines outside the viewport have not been drawn yet
				const target = part?.getClientRects()[0] ??
					editor.coordsAtPos(at) ?? { top, bottom: top + editor.defaultLineHeight };
				const room = Math.max(0, (box.clientHeight - (target.bottom - target.top)) / 2);
				const y = box.scrollTop + target.top - box.getBoundingClientRect().top - room;
				return Math.max(0, Math.min(y, box.scrollHeight - box.clientHeight));
			};
			stopGliding.current = glide([{ scroller: box, goal }], box);
		},
		beginSave: () => {
			const editor = view.current;
			if (!editor) throw new Error(t("本文が表示されていません", "The content is not shown"));
			// In edit mode, let the user go on typing in the cell. In suggestion mode, the typed text
			// moves into a proposal, which is shown only after the user leaves the cell
			const cell = suggesting || composing.current ? undefined : activeCell(editor);
			finishCell(editor);
			const { state } = editor;
			const local = state.field(localField);
			const rows: Array<Range & { isInLine: boolean }> = [];
			if (suggesting)
				local.changes.iterChanges((_fromA, _toA, from, to, text) => {
					// Such as a row, or the cell of a new column
					if (text.lines > 1 || /(?<!\\)\|/.test(text.toString()))
						rows.push({ from, to, isInLine: text.lines === 1 });
				});
			const edits = hunks(local, state.doc.toString(), suggesting).map((h) =>
				makeEdit(local.base, h.from, h.to, h.after),
			);
			const since = ChangeSet.empty(state.doc.length);
			saving.current = { base: state.doc.toString(), since, rows };
			if (cell) resumeCell(editor, cell);
			const finish = (): void => {
				saving.current = null;
				setReceived((n) => n + 1);
			};
			return {
				edits,
				saved: (next, number) =>
					aroundCell(editor, () => {
						newest.current = Math.max(newest.current, number ?? 0);
						if (saving.current) {
							const { base, since } = saving.current;
							editor.dispatch({ effects: setLocal.of({ base, changes: since }) });
						}
						finish();
						if (next !== undefined) mergeNext(editor, next);
					}),
				suggested: () =>
					aroundCell(editor, () => {
						if (saving.current) {
							const { since } = saving.current;
							const undo = local.changes.invert(textOf(local.base));
							editor.dispatch({
								changes: undo.map(since),
								effects: setLocal.of({ base: local.base, changes: since.map(undo, true) }),
								annotations: [fromServer.of(true), Transaction.addToHistory.of(false)],
							});
							// The recorded edits were removed from the content, so remove them from the undo
							// history as well
							editor.dispatch({ effects: past.reconfigure([]) });
							editor.dispatch({ effects: past.reconfigure(history()) });
						}
						finish();
					}),
				failed: finish,
			};
		},
		discard: () => {
			const editor = view.current;
			if (!editor) return;
			finishCell(editor);
			const { base, changes } = editor.state.field(localField);
			editor.dispatch({
				changes: changes.invert(textOf(base)),
				effects: setLocal.of({ base, changes: ChangeSet.empty(base.length) }),
			});
		},
		isComposing: () => composing.current || view.current?.composing === true,
		insert: (markup) => {
			const editor = view.current;
			editor?.dispatch(editor.state.replaceSelection(markup));
		},
	}));

	// The content can become shorter before the selection is measured again
	const length = view.current?.state.doc.length ?? 0;
	const chosen =
		selection && selection.range.from < length
			? {
					box: selection.box,
					range: { from: selection.range.from, to: Math.min(selection.range.to, length) },
				}
			: undefined;
	const hasText = chosen && view.current && anchorAt(view.current.state, chosen.range);
	const chosenIds = chosen && view.current ? proposalsIn(view.current.state, chosen.range) : [];
	const image =
		chosen &&
		view.current &&
		syntaxAt(view.current.state).spans.find(
			(s) => s.kind === "image" && s.from === chosen.range.from && s.to === chosen.range.to,
		);
	const formats =
		chosen && view.current && !readOnly
			? formatsOf(view.current.state, syntaxAt(view.current.state), chosen.range)
			: undefined;
	const format = (
		make: (state: EditorState, syntax: Syntax, range: Range) => TransactionSpec | undefined,
	): void => {
		const editor = view.current;
		if (!editor || !chosen) return;
		const spec = make(editor.state, syntaxAt(editor.state), chosen.range);
		if (!spec) return props.onNotice(CANNOT_FORMAT);
		// When a table cell is selected, the selection is not in the editor itself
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
		if (!editor || !chosen) return undefined;
		const { state } = editor;
		const { spec, at } = insertAfter(state, syntaxAt(state), chosen.range, text);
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
			// If it was added outside the viewport, wait for the editor to scroll there and draw it
			if (!focusCell()) requestAnimationFrame(focusCell);
		},
	};
	return (
		<div
			ref={scroller}
			data-scroller
			className="md-scroller relative min-h-0 flex-1 overflow-y-auto"
			style={{ backgroundColor: props.background }}
			data-ink={isDark(props.background) ? "light" : "dark"}
		>
			<div ref={canvas} className="relative min-h-full">
				<div ref={host} className="md-page" />
				{children}
				{chosen && (
					<SelectionButtons
						box={chosen.box}
						before={
							formats && formats.scope !== "none" && <FormatBar formats={formats} {...actions} />
						}
					>
						<BatchButton
							ids={chosenIds}
							onClick={() => {
								if (view.current) finishCell(view.current);
								// A key pressed while the card is open must not replace the selected text
								view.current?.contentDOM.blur();
								setSelection(undefined);
								props.onBatch(chosenIds, chosen.box);
							}}
						/>
						{hasText && (
							<button
								type="button"
								className="btn btn-primary btn-sm shadow-md"
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => {
									// Typing the comment must not replace the text that is still selected in a cell
									if (view.current) finishCell(view.current);
									const anchor = view.current && anchorAt(view.current.state, chosen.range);
									setSelection(undefined);
									if (anchor) props.onComment(anchor);
								}}
							>
								{t("コメントする", "Comment")}
							</button>
						)}
						{image?.kind === "image" && !readOnly && (
							<button
								type="button"
								className="btn btn-sm shadow-md"
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => picker.current?.click()}
							>
								{t("画像を差し替える", "Replace image")}
							</button>
						)}
					</SelectionButtons>
				)}
				<input
					ref={picker}
					type="file"
					accept="image/*"
					aria-label={t("新しい画像", "New image")}
					className="hidden"
					onChange={async (event) => {
						const [file] = event.target.files ?? [];
						event.target.value = "";
						if (!file) return;
						if (image?.kind !== "image") {
							takeImage(file, chosen?.range.to);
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

/** Position of the first heading, or the start of the document if there is none */
const titleAt = (state: EditorState): number =>
	syntaxAt(state).lines.find((l) => /md-h\d/.test(l.class))?.from ?? 0;

const textOf = (source: string) =>
	EditorState.create({ doc: source, extensions: EditorState.lineSeparator.of("\n") }).doc;
