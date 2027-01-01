import { Text, type ChangeDesc } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import { commonEnds, isSplit } from "@hikidashi/core";
import katex from "katex";
import { BOLD_KEY } from "../bold-key.ts";
import { isMac, MOD_KEY, t } from "../i18n.ts";
import { COLORS, ME } from "../people.ts";
import { changeTable, type TableStep } from "./format.ts";
import {
	analyze,
	parse,
	type Cell,
	type Range,
	type Span,
	type Syntax,
	type Table,
} from "./syntax.ts";

/** A mark shown over the content. The range is a position in the document */
export type Mark = Range & {
	id: string;
	color: number;
	/** image is a proposal that replaces a whole image */
	kind: "comment" | "change" | "proposal" | "image" | "draft";
	active: boolean;
	/** The new text in a proposal */
	after?: string;
	/** The text in the previous version */
	before?: string;
	/** The part of the previous text to show, struck through, in front of the new one */
	removed?: string;
};
export type ImageSource = (ref: string) => string | undefined;

export const markClass = ({ kind, active }: Mark): string => {
	if (kind === "proposal") return `md-del${active ? " md-active" : ""}`;
	return `${kind === "comment" ? "md-comment" : "md-mark"}${active ? " md-active" : ""}`;
};
export const markAttributes = (mark: Mark): Record<string, string> => ({
	style: `--who: ${COLORS[mark.color]}`,
	"data-item": mark.id,
	...(mark.kind === "change"
		? { title: t("変更前：", "Before: ") + (mark.before || t("（なし）", "(none)")) }
		: {}),
});

function mathElement(tex: string, block: boolean): HTMLElement {
	const element = document.createElement(block ? "div" : "span");
	element.className = block ? "md-math-block" : "md-math";
	katex.render(tex, element, {
		displayMode: block,
		output: "mathml",
		throwOnError: false,
		trust: false,
	});
	return element;
}
/**
 * Returns a proposal that changes or deletes the whole formula. A change to part of a formula
 * cannot be shown in the content
 */
export const markOf = (marks: Mark[], { from, to }: Range): Mark | undefined =>
	marks.find((m) => m.kind === "proposal" && m.from < m.to && m.from <= from && to <= m.to);
/** Text strikethrough does not apply to formulas, so draws a line over them */
function strike(element: HTMLElement, mark: Mark): void {
	element.classList.add("md-del", "md-math-del");
	for (const [name, value] of Object.entries(markAttributes(mark)))
		element.setAttribute(name, value);
}
function imageElement(url: string | undefined, alt: string, ref: string): HTMLElement {
	if (url === undefined) {
		const missing = document.createElement("span");
		missing.className = "md-missing";
		missing.textContent = `${t("画像を表示できません：", "Cannot show the image: ")}${alt || ref}`;
		return missing;
	}
	const image = document.createElement("img");
	image.src = url;
	image.alt = alt;
	return image;
}

/** The title shows the URL, because the text of a link can say anything */
export const linkAttributes = (url: string): Record<string, string> => ({
	"data-url": url,
	title: t(
		`${url}\n${MOD_KEY} を押しながらクリックすると新しいタブで開きます`,
		`${url}\nHold ${MOD_KEY} and click to open in a new tab`,
	),
});
/** Whether a key is held that makes a click open a link */
export const holdsLinkKey = (event: MouseEvent | KeyboardEvent): boolean =>
	event.ctrlKey || (isMac && event.metaKey);
const isOnLink = ({ target }: Event): boolean =>
	target instanceof Element && target.closest("[data-url]") !== null;

/**
 * Renders a range of the source into element with the markers hidden. HTML in the document is
 * treated as plain text
 */
function renderInline(
	element: HTMLElement,
	doc: Text,
	{ spans }: Syntax,
	range: Range,
	marks: Mark[],
	images: ImageSource,
): void {
	const inside = spans.filter(
		(s) => s.from >= range.from && s.to <= range.to && s.kind !== "table",
	);
	const over = marks.filter((m) => m.from <= range.to && m.to >= range.from);
	const edges = new Set([range.from, range.to]);
	for (const r of [...inside, ...over]) {
		for (const at of [r.from, r.to]) if (at > range.from && at < range.to) edges.add(at);
	}
	const points = [...edges].sort((a, b) => a - b);
	const insertAfter = (at: number): void => {
		for (const mark of over) {
			if (mark.kind === "proposal" && mark.to === at && mark.after)
				element.append(insertion(mark, images));
		}
	};
	const insertRemoved = (at: number): void => {
		for (const mark of over)
			if (mark.removed && mark.from === at) element.append(deletion(mark.removed, mark));
	};
	if (range.from === range.to) {
		insertRemoved(range.from);
		insertAfter(range.from);
	}
	for (let i = 0; i + 1 < points.length; i++) {
		const [from = 0, to = 0] = [points[i], points[i + 1]];
		if (i === 0) insertAfter(from);
		insertRemoved(from);
		const covering = inside.filter((s) => s.from <= from && s.to >= to);
		const special = covering.find(
			(s) => s.kind === "math" || s.kind === "image" || s.kind === "task",
		);
		if (special) {
			if (special.from === from) {
				const node = specialElement(special, images);
				const mark = markOf(over, special);
				if (mark && special.kind === "math" && node instanceof HTMLElement) strike(node, mark);
				if (mark && special.kind === "image" && node instanceof HTMLElement)
					node.classList.add("md-image-del");
				element.append(node);
			}
		} else if (!covering.some((s) => s.kind === "hide")) {
			const piece = document.createElement("span");
			piece.textContent = doc.sliceString(from, to);
			for (const s of covering) {
				if (s.kind !== "style") continue;
				piece.classList.add(s.class);
				for (const [name, value] of Object.entries(s.url ? linkAttributes(s.url) : {}))
					piece.setAttribute(name, value);
			}
			// Give each mark an element of its own so that overlapping marks keep their own colors
			let outer = piece;
			for (const mark of over.filter((m) => m.from <= from && m.to >= to)) {
				const box = document.createElement("span");
				box.className = markClass(mark);
				for (const [name, value] of Object.entries(markAttributes(mark)))
					box.setAttribute(name, value);
				box.append(outer);
				outer = box;
			}
			element.append(outer);
		}
		insertAfter(to);
	}
	if (range.from < range.to) insertRemoved(range.to);
}
/** Where the pointer is being pressed on a table */
let pressed: { x: number; y: number } | undefined;

const tablesIn = (view: EditorView): HTMLElement[] => [
	...view.contentDOM.querySelectorAll<HTMLElement>(".md-table"),
];
const specialElement = (span: Span, images: ImageSource): Node =>
	span.kind === "math"
		? mathElement(span.tex, false)
		: span.kind === "image"
			? imageElement(images(span.ref), span.alt, span.ref)
			: span.kind === "task"
				? taskElement(span.checked)
				: new globalThis.Text("");
function taskElement(checked: boolean): HTMLElement {
	const box = document.createElement("input");
	box.type = "checkbox";
	box.className = "md-task";
	box.checked = checked;
	box.disabled = true;
	return box;
}

function insertion(mark: Mark, images: ImageSource): HTMLElement {
	const element = document.createElement("span");
	element.className = `md-ins${mark.active ? " md-active" : ""}`;
	for (const [name, value] of Object.entries(markAttributes(mark)))
		element.setAttribute(name, value);
	const source = mark.after ?? "";
	const doc = Text.of(source.split("\n"));
	const syntax = analyze(doc, parse(source));
	// Hiding heading and quote markers would make formatting-only changes impossible to see
	const spans = syntax.spans.filter(
		(s) => s.kind !== "hide" || !/^(#+|>)\s*$/.test(source.slice(s.from, s.to)),
	);
	renderInline(element, doc, { ...syntax, spans }, { from: 0, to: doc.length }, [], images);
	return element;
}

/** Text that is no longer in the content. Line breaks are shown with a sign */
function deletion(text: string, mark?: Mark): HTMLElement {
	const element = document.createElement("del");
	element.className = "md-del md-gone";
	element.style.setProperty("--who", COLORS[mark?.color ?? ME] ?? "");
	if (mark) element.dataset["item"] = mark.id;
	element.textContent = text.replace(/\n(?=[\s\S])/g, "↵\n").replace(/\n$/, "↵");
	return element;
}

abstract class SignedWidget extends WidgetType {
	abstract readonly signature: string;
	override eq(other: SignedWidget): boolean {
		return other.signature === this.signature;
	}
}

export class Insertion extends SignedWidget {
	readonly signature: string;
	private readonly mark: Mark;
	private readonly images: ImageSource;
	private readonly place: "inline" | "block" | "center";
	/**
	 * Next to a formula on its own line, the text cannot be placed inline, so it is shown on a
	 * separate line
	 */
	constructor(mark: Mark, images: ImageSource, place: "inline" | "block" | "center" = "inline") {
		super();
		this.mark = mark;
		this.images = images;
		this.place = place;
		this.signature = JSON.stringify([mark.id, mark.color, mark.after, mark.active, place]);
	}
	toDOM(): HTMLElement {
		const { mark, images, place } = this;
		if (place === "inline") return insertion(mark, images);
		const box = document.createElement("div");
		box.className = `md-ins-line${place === "center" ? " text-center" : ""}`;
		const after = (mark.after ?? "").replace(/^\n+|\n+$/g, "");
		box.append(insertion({ ...mark, after }, images));
		return box;
	}
	override ignoreEvent(): boolean {
		return false;
	}
}

/**
 * Text deleted in suggestion mode, shown with a strikethrough until it is recorded, or text that a
 * version removed
 */
export class Deletion extends SignedWidget {
	readonly signature: string;
	private readonly text: string;
	private readonly mark: Mark | undefined;
	/** mark is given for the text that a version removed */
	constructor(text: string, mark?: Mark) {
		super();
		this.text = text;
		this.mark = mark;
		this.signature = JSON.stringify([text, mark?.id, mark?.color]);
	}
	toDOM(): HTMLElement {
		return deletion(this.text, this.mark);
	}
	override ignoreEvent(): boolean {
		return false;
	}
}

/** Bullets, horizontal rules, and formulas */
export class Simple extends SignedWidget {
	readonly signature: string;
	private readonly span: Span;
	private readonly mark: Mark | undefined;
	constructor(span: Span, mark?: Mark) {
		super();
		this.span = span;
		this.mark = mark;
		this.signature =
			span.kind === "math"
				? JSON.stringify([span.block, span.tex, mark?.id, mark?.color, mark?.active])
				: span.kind;
	}
	toDOM(): HTMLElement {
		const { span, mark } = this;
		if (span.kind === "math") {
			const math = mathElement(span.tex, span.block);
			if (mark) strike(math, mark);
			return math;
		}
		const element = document.createElement("span");
		element.className = this.span.kind === "bullet" ? "md-bullet" : "md-rule";
		if (this.span.kind === "bullet") element.textContent = "•";
		return element;
	}
	override ignoreEvent(): boolean {
		return false;
	}
}

export class Checkbox extends SignedWidget {
	readonly signature: string;
	private readonly checked: boolean;
	private readonly readOnly: boolean;
	constructor(checked: boolean, readOnly: boolean) {
		super();
		this.checked = checked;
		this.readOnly = readOnly;
		this.signature = `${checked} ${readOnly}`;
	}
	toDOM(view: EditorView): HTMLElement {
		const box = document.createElement("input");
		box.type = "checkbox";
		box.checked = this.checked;
		box.disabled = this.readOnly;
		box.className = "md-task";
		box.addEventListener("click", (event) => {
			event.preventDefault();
			const from = view.posAtDOM(box);
			view.dispatch({ changes: { from, to: from + 3, insert: this.checked ? "[ ]" : "[x]" } });
		});
		return box;
	}
	override ignoreEvent(): boolean {
		return true;
	}
}

export class Picture extends SignedWidget {
	readonly signature: string;
	private readonly url: string | undefined;
	private readonly span: Extract<Span, { kind: "image" }>;
	private readonly mark: Mark | undefined;
	constructor(
		url: string | undefined,
		span: Extract<Span, { kind: "image" }>,
		mark: Mark | undefined,
	) {
		super();
		this.url = url;
		this.span = span;
		this.mark = mark;
		this.signature = JSON.stringify([
			url,
			span.alt,
			span.ref,
			span.to - span.from,
			mark?.id,
			mark?.active,
			mark?.color,
		]);
	}
	toDOM(view: EditorView): HTMLElement {
		const box = document.createElement("span");
		box.className = "md-image";
		if (this.mark) {
			// A proposal that covers a whole image deletes it. One that replaces it has another kind
			box.classList.add(this.mark.kind === "proposal" ? "md-image-del" : "md-image-mark");
			for (const [name, value] of Object.entries(markAttributes(this.mark)))
				box.setAttribute(name, value);
		}
		const image = imageElement(this.url, this.span.alt, this.span.ref);
		image.addEventListener("load", () => view.requestMeasure());
		box.append(image);
		// Selecting an image shows the replace and comment buttons
		box.addEventListener("mousedown", (event) => {
			event.preventDefault();
			const at = view.posAtDOM(box);
			const length = this.span.to - this.span.from;
			const before = view.state.sliceDoc(at, at + 2) === "![";
			const from = before ? at : at - length;
			view.focus();
			view.dispatch({ selection: { anchor: from, head: from + length } });
		});
		return box;
	}
	override ignoreEvent(event: Event): boolean {
		return event.type === "mousedown";
	}
}

/** Text typed in a cell, and the range it replaces */
export type PendingCell = Range & { insert: string };

export type TableEvents = {
	onSource: (from: number) => void;
	onSelection: (range: Range | undefined) => void;
	onSave: () => void;
	/** A cell holds typed text that is not in the content yet, or undefined if it no longer does */
	onTyping: (pending: PendingCell | undefined) => void;
	onLeave: () => void;
	/** Whether the text at the position is about to move out of the content and into a proposal */
	isRecording: (at: number) => boolean;
	/** Puts the typed text into the content */
	onCommit: () => void;
	/**
	 * Undoes or redoes a change to the content, without scrolling. Returns where the given position is
	 * afterwards, or undefined if there was nothing to undo
	 */
	onHistory: (step: "undo" | "redo", at: number) => number | undefined;
	/** Returns where the range is after it is made bold */
	onBold: (range: Range) => Range;
};

/** The selected part of the element's text */
function selectedIn(element: HTMLElement): Range | undefined {
	const selection = getSelection();
	if (!selection || selection.isCollapsed || !element.contains(selection.anchorNode))
		return undefined;
	const before = document.createRange();
	before.selectNodeContents(element);
	const range = selection.getRangeAt(0);
	before.setEnd(range.startContainer, range.startOffset);
	const from = before.toString().length;
	return { from, to: from + range.toString().length };
}

/** Selects a range of the element's text, which is turned into a single text node */
function selectIn(element: HTMLElement, from: number, to: number): void {
	element.replaceChildren(element.textContent ?? "");
	const node = element.firstChild;
	if (node) getSelection()?.setBaseAndExtent(node, from, node, to);
}

/** Where the cells that are drawn are in the content now */
const drawnCells = new WeakMap<Element, () => Cell>();
/** The text of a cell as it is written in the content, apart from spaces at the ends */
const escapeCell = (text: string): string =>
	text.replace(/\s*\n\s*/g, " ").replace(/\\[^]|\|/g, (m) => (m === "|" ? "\\|" : m));
/** Narrows a change down, so that a change to another part of the text can be merged with it */
function narrow(from: number, before: string, after: string): PendingCell {
	const { head, tail } = commonEnds(before, after);
	const start = isSplit(before, head) || isSplit(after, head) ? head - 1 : head;
	const [endA, endB] = [before.length - tail, after.length - tail];
	const more = isSplit(before, endA) || isSplit(after, endB) ? 1 : 0;
	return { from: from + start, to: from + endA + more, insert: after.slice(start, endB + more) };
}

/** The table cell being edited, and what is needed to go on editing it after it is redrawn */
export type ActiveCell = {
	/** The cell in the content after the typed text is committed */
	cell: Range & { bars: Range };
	/** Both ends of the selection in the content */
	anchor: number;
	head: number;
	/** The typed text, including spaces at the ends, and both ends of the selection in it */
	shown: { text: string; anchor: number; head: number };
};
export function activeCell(view: EditorView): ActiveCell | undefined {
	const { activeElement } = document;
	const cell = activeElement && drawnCells.get(activeElement)?.();
	if (!cell || !view.contentDOM.contains(activeElement)) return undefined;
	const typed = activeElement.textContent ?? "";
	const selection = getSelection();
	const offsetOf = (node: Node | null | undefined, offset = 0): number => {
		if (!node || !activeElement.contains(node)) return typed.length;
		const before = document.createRange();
		before.selectNodeContents(activeElement);
		before.setEnd(node, offset);
		return before.toString().length;
	};
	const ends = [
		offsetOf(selection?.anchorNode, selection?.anchorOffset),
		offsetOf(selection?.focusNode, selection?.focusOffset),
	].map((end) => escapeCell(typed.slice(0, end)).length);
	const [anchor = 0, head = 0] = ends;
	const text = escapeCell(typed);
	const raw = text.trim();
	const lead = text.length - text.trimStart().length;
	// Text typed in an empty cell is committed with a space on each side
	const from = cell.from + (cell.from === cell.to && raw !== "" ? 1 : 0);
	const grown = from + raw.length + (from - cell.from) - cell.to;
	const inContent = (end: number): number => from + Math.max(0, Math.min(end - lead, raw.length));
	return {
		cell: {
			from,
			to: from + raw.length,
			bars: { from: cell.bars.from, to: cell.bars.to + grown },
		},
		anchor: inContent(anchor),
		head: inContent(head),
		shown: { text, anchor, head },
	};
}
/** Where the cell is after a change to the content, or undefined if the change removed it */
export function followCell(
	{ cell, anchor, head, shown }: ActiveCell,
	changes: ChangeDesc,
): ActiveCell | undefined {
	const { from, to, bars } = cell;
	let isGone = false;
	changes.iterChangedRanges((start, end) => {
		// A change to the text of the cell alone leaves the bars around it
		if (start <= from && end > bars.to) isGone = true;
		if (start < bars.from && end >= Math.max(to, from + 1)) isGone = true;
	});
	if (isGone) return undefined;
	const start = changes.mapPos(from, 1);
	const mapped = {
		from: start,
		to: Math.max(start, changes.mapPos(to, -1)),
		bars: { from: changes.mapPos(bars.from, 1), to: changes.mapPos(bars.to, -1) },
	};
	return {
		cell: mapped,
		anchor: changes.mapPos(anchor, -1),
		head: changes.mapPos(head, -1),
		shown,
	};
}
/** Continues editing the cell, which may have moved and been redrawn */
export function resumeCell(view: EditorView, { cell, anchor, head, shown }: ActiveCell): void {
	for (const table of tablesIn(view)) {
		for (const element of table.querySelectorAll<HTMLElement>("td,th")) {
			const now = drawnCells.get(element)?.();
			if (!now || cell.from < now.bars.from || cell.from > now.bars.to) continue;
			element.focus({ preventScroll: true });
			if (document.activeElement !== element) return;
			// Spaces typed at the end are not in the content, but the user may be in the middle of a
			// sentence
			if (view.state.sliceDoc(now.from, now.to) === shown.text.trim()) {
				element.textContent = shown.text;
				selectIn(element, shown.anchor, shown.head);
				return;
			}
			const inCell = (at: number): number => Math.max(now.from, Math.min(at, now.to)) - now.from;
			selectIn(element, inCell(anchor), inCell(head));
			return;
		}
	}
}

/** A table whose cells can be edited in place */
export class TableWidget extends SignedWidget {
	readonly signature: string;
	private readonly doc: Text;
	private readonly table: Table;
	private readonly syntax: Syntax;
	private readonly marks: Mark[];
	private readonly images: ImageSource;
	private readonly events: TableEvents;
	private readonly readOnly: boolean;
	constructor(
		doc: Text,
		table: Table,
		syntax: Syntax,
		marks: Mark[],
		images: ImageSource,
		events: TableEvents,
		readOnly: boolean,
	) {
		super();
		this.doc = doc;
		this.table = table;
		this.syntax = syntax;
		this.marks = marks.filter((m) => m.from <= table.to && m.to >= table.from);
		this.images = images;
		this.events = events;
		this.readOnly = readOnly;
		const relative = this.marks.map((m) => ({
			...m,
			from: m.from - table.from,
			to: m.to - table.from,
		}));
		this.signature = doc.sliceString(table.from, table.to) + JSON.stringify([readOnly, relative]);
	}
	toDOM(view: EditorView): HTMLElement {
		const { table } = this;
		const wrap = document.createElement("div");
		wrap.className = "md-table";
		wrap.contentEditable = "false";
		// If the editor took the focus, it would put its own selection back and undo the user's first one
		if (this.readOnly) wrap.tabIndex = -1;
		wrap.addEventListener("pointerdown", ({ clientX: x, clientY: y }) => {
			pressed = { x, y };
			setTimeout(() => (pressed = undefined));
		});
		const element = document.createElement("table");
		const columns = Math.max(...table.rows.map((r) => r.length));
		for (const cells of table.rows) {
			const row = element.insertRow();
			for (let i = 0; i < columns; i++) {
				const cell = cells[i];
				const td = document.createElement(cell?.header ? "th" : "td");
				td.style.textAlign = table.align[i] ?? "";
				row.append(td);
				if (cell) this.fill(view, wrap, td, cell);
			}
		}
		wrap.append(element);
		// Proposals that cannot be shown inside a cell, such as changes to a whole row, appear right
		// below the table
		const cells = table.rows.flat();
		for (const mark of this.marks) {
			if (mark.removed && !cells.some((c) => c.from <= mark.from && mark.from <= c.to)) {
				const removed = deletion(mark.removed, mark);
				removed.classList.add("md-ins-block");
				if (mark.from <= table.from) wrap.prepend(removed);
				else wrap.append(removed);
			}
			if (mark.kind !== "proposal" || !mark.after) continue;
			if (cells.some((c) => c.from <= mark.to && mark.to <= c.to)) continue;
			const added = insertion(mark, this.images);
			added.classList.add("md-ins-block");
			wrap.append(added);
		}
		if (!this.readOnly) {
			wrap.append(this.tools(view, wrap, columns));
		}
		return wrap;
	}
	/** The table handles its own events, except for those that open a link */
	override ignoreEvent(event: Event): boolean {
		return !(["click", "contextmenu"].includes(event.type) && isOnLink(event));
	}
	/** Buttons above the table. They act on the cell with the caret, or on the end of the table */
	private tools(view: EditorView, wrap: HTMLElement, columns: number): HTMLElement {
		const bar = document.createElement("div");
		bar.className = "md-table-tools";
		const add = (text: string, label: string, run: () => void): HTMLButtonElement => {
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = text;
			if (label !== "") {
				button.title = label;
				button.ariaLabel = label;
			}
			// Keep the caret in the cell
			button.addEventListener("mousedown", (event) => event.preventDefault());
			button.addEventListener("click", run);
			bar.append(button);
			return button;
		};
		const current = (): number =>
			[...wrap.querySelectorAll("td,th")].findIndex((cell) => cell === document.activeElement);
		const change = (step: TableStep) => (): void => {
			const index = current();
			const last = this.table.rows.length * columns - 1;
			this.change(view, wrap, step, index === -1 ? last : index, columns);
		};
		add(t("行＋", "Row +"), t("下に行を追加", "Add a row below"), change("addRow"));
		const row = add(t("行−", "Row −"), t("この行を削除", "Remove this row"), change("removeRow"));
		add(t("列＋", "Column +"), t("右に列を追加", "Add a column to the right"), change("addColumn"));
		const column = add(
			t("列−", "Column −"),
			t("この列を削除", "Remove this column"),
			change("removeColumn"),
		);
		add(t("元の文を編集", "Edit source"), "", () => this.events.onSource(this.start(view, wrap)));
		const update = (): void => {
			const index = current();
			// The header row and the last column have to stay
			row.disabled = index < columns;
			column.disabled = index === -1 || columns < 2;
		};
		update();
		wrap.addEventListener("focusin", update);
		wrap.addEventListener("focusout", () => setTimeout(update));
		return bar;
	}
	private change(
		view: EditorView,
		wrap: HTMLElement,
		step: TableStep,
		index: number,
		columns: number,
	): void {
		const { number } = view.state.doc.lineAt(view.posAtDOM(wrap));
		const count = this.table.rows.length + 1;
		const { activeElement } = document;
		// Puts the text typed in the cell into the content
		if (activeElement instanceof HTMLElement && wrap.contains(activeElement)) activeElement.blur();
		const { doc } = view.state;
		const lines = Array.from({ length: count }, (_, i) => doc.line(number + i));
		const [row, column] = [Math.floor(index / columns), index % columns];
		const before = lines.map((line) => line.text);
		const after = changeTable(before, step, row, column);
		const added = after.length - before.length;
		const first = lines[0]?.from ?? 0;
		const changes: Array<{ from: number; to: number; insert: string }> = [];
		if (added === 0) {
			// Change only a part of each line, so that a change to another cell can be merged with it
			for (const [i, line] of lines.entries()) {
				const next = after[i] ?? "";
				const { head, tail } = commonEnds(line.text, next);
				changes.push({
					from: line.from + head,
					to: line.to - tail,
					insert: next.slice(head, next.length - tail),
				});
			}
		} else {
			const at = after.findIndex((text, i) => text !== before[i]);
			const place = at === -1 ? after.length : at;
			const [previous, removed] = [lines[place - 1], lines[place]];
			if (added > 0) {
				const from = previous?.to ?? first;
				changes.push({ from, to: from, insert: `\n${after[place] ?? ""}` });
			} else if (previous && removed)
				changes.push({ from: previous.to, to: removed.to, insert: "" });
		}
		view.dispatch({ changes, userEvent: "input" });
		const rows = after.length - 1;
		const width = columns + (step === "addColumn" ? 1 : step === "removeColumn" ? -1 : 0);
		const nextRow = Math.min(row + (step === "addRow" ? 1 : 0), rows - 1);
		const nextColumn = Math.min(column + (step === "addColumn" ? 1 : 0), width - 1);
		this.focusCell(view, number, nextRow * width + nextColumn);
	}
	/**
	 * The table's DOM is reused even when the text above it changes, so look up the current position
	 * again
	 */
	private start(view: EditorView, wrap: HTMLElement): number {
		return view.posAtDOM(wrap) + (this.table.from - this.doc.lineAt(this.table.from).from);
	}
	private fill(view: EditorView, wrap: HTMLElement, td: HTMLElement, cell: Cell): void {
		const raw = this.doc.sliceString(cell.from, cell.to);
		const show = (): void => {
			td.replaceChildren();
			renderInline(td, this.doc, this.syntax, cell, this.marks, this.images);
		};
		show();
		const at = (): number => this.start(view, wrap) + cell.from - this.table.from;
		drawnCells.set(td, () => {
			const moved = at() - cell.from;
			const { from, to } = cell.bars;
			return {
				...cell,
				from: cell.from + moved,
				to: cell.to + moved,
				bars: { from: from + moved, to: to + moved },
			};
		});
		const readSelection = (): void => {
			const selected = selectedIn(td);
			const start = at();
			if (!selected) return this.events.onSelection(undefined);
			if (td.textContent === raw)
				return this.events.onSelection({ from: start + selected.from, to: start + selected.to });
			// The cell shows proposals, so the positions in it differ from those in the source
			this.events.onSelection(this.readOnly ? { from: start, to: start + raw.length } : undefined);
		};
		td.addEventListener("pointerup", () => setTimeout(readSelection));
		if (this.readOnly) return;
		td.contentEditable = "plaintext-only";
		td.spellcheck = false;
		const isPlain = td.textContent === raw && !this.marks.some((m) => m.kind === "proposal");
		// Entering the cell would replace the link with its source before the click opens it
		td.addEventListener("mousedown", (event) => {
			if (holdsLinkKey(event) && isOnLink(event)) event.preventDefault();
		});
		td.addEventListener("focus", () => {
			// The row is about to move into a proposal, and text typed in it now would be left behind
			if (this.events.isRecording(at())) return td.blur();
			if (!isPlain) {
				td.textContent = raw;
				getSelection()?.selectAllChildren(td);
				getSelection()?.collapseToEnd();
			}
		});
		td.addEventListener("keyup", readSelection);
		const typed = (): string => escapeCell((td.textContent ?? "").trim());
		td.addEventListener("input", () => {
			const text = typed();
			const from = at();
			const change = raw === "" ? { from, to: from, insert: ` ${text} ` } : narrow(from, raw, text);
			// A backslash right before the bar would escape it and join the cell with the next one
			const isOpen = change.to === from + raw.length && /(?<!\\)(?:\\\\)*\\$/.test(text);
			if (isOpen && view.state.sliceDoc(change.to, change.to + 1) === "|") change.insert += " ";
			this.events.onTyping(text === raw ? undefined : change);
		});
		let cancelled = false;
		td.addEventListener("blur", (event) => {
			this.events.onSelection(undefined);
			this.events.onLeave();
			if (cancelled || typed() === raw) {
				cancelled = false;
				this.events.onTyping(undefined);
				show();
				return;
			}
			const next = [...wrap.querySelectorAll("td,th")].findIndex((c) => c === event.relatedTarget);
			let number = 0;
			try {
				({ number } = view.state.doc.lineAt(view.posAtDOM(wrap)));
				this.events.onCommit();
			} catch {
				// The editor removes tables that are scrolled far out of view, and cannot be updated while it
				// does so
				setTimeout(() => this.events.onCommit());
				return;
			}
			// The cell that was clicked has been redrawn, so move the focus to the new one
			const cell = next === -1 ? undefined : this.focusCell(view, number, next);
			if (!cell) return;
			getSelection()?.selectAllChildren(cell);
			getSelection()?.collapseToEnd();
			const caret = pressed && document.caretPositionFromPoint?.(pressed.x, pressed.y);
			if (caret && cell.contains(caret.offsetNode))
				getSelection()?.collapse(caret.offsetNode, caret.offset);
		});
		td.addEventListener(BOLD_KEY, (event) => {
			const selected = selectedIn(td);
			if (!selected) return;
			event.preventDefault();
			event.stopPropagation();
			const text = td.textContent ?? "";
			const { length } = typed();
			// Positions in the text that is committed when the cell loses focus
			const [from = 0, to = 0] = [selected.from, selected.to].map((end) =>
				Math.min(length, escapeCell(text.slice(0, end).trimStart()).length),
			);
			if (from === to) return;
			const base = at() + (raw === "" ? 1 : 0);
			const { number } = view.state.doc.lineAt(view.posAtDOM(wrap));
			const index = [...wrap.querySelectorAll("td,th")].indexOf(td);
			td.blur();
			const next = this.events.onBold({ from: base + from, to: base + to });
			// The table has been redrawn, so select the same text in the new cell
			const cell = this.focusCell(view, number, index);
			if (cell) selectIn(cell, next.from - base, next.to - base);
		});
		td.addEventListener("keydown", (event) => {
			if (event.isComposing) return;
			event.stopPropagation();
			if ((event.metaKey || event.ctrlKey) && event.key === "s") {
				event.preventDefault();
				this.events.onSave();
				return;
			}
			// Changes that are already in the content, such as bold, are not in the cell's own history
			const isHistory = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z";
			if (isHistory && typed() === raw) {
				const index = [...wrap.querySelectorAll("td,th")].indexOf(td);
				const step = event.shiftKey ? "redo" : "undo";
				const next = this.events.onHistory(step, view.posAtDOM(wrap));
				if (next === undefined) return;
				event.preventDefault();
				const table = tablesIn(view).find((element) => view.posAtDOM(element) === next);
				const cells = [...(table?.querySelectorAll<HTMLElement>("td,th") ?? [])];
				// If the row is gone, use the same column of the last row
				const columns = table?.querySelector("tr")?.children.length || 1;
				const old = Math.max(1, ...this.table.rows.map((r) => r.length));
				const last = Math.ceil(cells.length / columns) - 1;
				const row = Math.min(Math.floor(index / old), last);
				const cell = cells[row * columns + Math.min(index % old, columns - 1)] ?? cells.at(-1);
				if (!cell) return view.focus();
				cell.focus();
				getSelection()?.selectAllChildren(cell);
				getSelection()?.collapseToEnd();
				return;
			}
			if ((event.metaKey || event.ctrlKey) && event.key === "a") {
				event.preventDefault();
				getSelection()?.selectAllChildren(td);
			} else if (event.key === "Escape") {
				cancelled = true;
				td.blur();
			} else if (event.key === "Enter" || event.key === "Tab") {
				event.preventDefault();
				const cells = [...wrap.querySelectorAll("td,th")];
				const columns = Math.max(1, ...this.table.rows.map((r) => r.length));
				const step = event.key === "Enter" ? columns : event.shiftKey ? -1 : 1;
				this.move(view, wrap, td, cells.indexOf(td) + step, cells.length, columns);
			}
		});
	}
	/** Moves between cells. Going on from the last row adds a row, or leaves the table if it is empty */
	private move(
		view: EditorView,
		wrap: HTMLElement,
		td: HTMLElement,
		next: number,
		count: number,
		columns: number,
	): void {
		const line = view.state.doc.lineAt(view.posAtDOM(wrap)).number;
		const last = this.table.rows.length;
		td.blur();
		if (next >= count) {
			// The body rows come after the header row and the delimiter row
			const end = view.state.doc.line(Math.min(line + last, view.state.doc.lines));
			// In a quote or a list, the new row needs the same marks or indentation in front of it
			const lead = /^[\s>]*/.exec(end.text)?.[0] ?? "";
			if (last > 1 && /^[\s>|]*$/.test(end.text)) return this.leave(view, end.number);
			view.dispatch({ changes: { from: end.to, insert: `\n${lead}|${"  |".repeat(columns)}` } });
		}
		this.focusCell(view, line, Math.max(0, next));
	}
	/** Puts the caret below the table that ends at the line, where typing does not add a row */
	private leave(view: EditorView, end: number): void {
		const { doc } = view.state;
		const isBlank = (number: number): boolean =>
			number > doc.lines || /^[\s>]*$/.test(doc.line(number).text);
		const target = isBlank(end + 1) ? end + 2 : end + 1;
		const missing = Math.max(0, target - doc.lines);
		view.focus();
		view.dispatch({
			...(missing > 0 ? { changes: { from: doc.length, insert: "\n".repeat(missing) } } : {}),
			selection: { anchor: missing > 0 ? doc.length + missing : doc.line(target).from },
			scrollIntoView: true,
		});
	}
	/** Focuses a cell of the table that starts at the line, after the table may have been redrawn */
	private focusCell(view: EditorView, line: number, index: number): HTMLElement | undefined {
		const { from } = view.state.doc.line(line);
		const table = tablesIn(view).find((element) => view.posAtDOM(element) === from);
		const cell = table?.querySelectorAll<HTMLElement>("td,th")[index];
		cell?.focus();
		return cell;
	}
}
