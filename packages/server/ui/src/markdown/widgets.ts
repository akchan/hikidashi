import { Text } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import katex from "katex";
import { COLORS, ME } from "../people.ts";
import { analyze, parse, type Range, type Span, type Syntax, type Table } from "./syntax.ts";

/** 本文に重ねる印。範囲は文書での位置 */
export type Mark = Range & {
	id: string;
	color: number;
	kind: "comment" | "change" | "proposal" | "draft";
	active: boolean;
	/** 提案で新しくなる文 */
	after?: string;
	/** 前の版での文 */
	before?: string;
};
export type ImageSource = (ref: string) => string | undefined;

export const markClass = (mark: Mark): string =>
	mark.kind === "proposal" ? "md-del" : `md-mark${mark.active ? " md-active" : ""}`;
export const markAttributes = (mark: Mark): Record<string, string> => ({
	style: `--who: ${COLORS[mark.color]}`,
	"data-item": mark.id,
	...(mark.kind === "change" ? { title: `変更前：${mark.before || "（なし）"}` } : {}),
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
/** 式の全体を変えるか消す提案。式の一部だけの変更は、本文には示せない */
export const markOf = (marks: Mark[], { from, to }: Range): Mark | undefined =>
	marks.find((m) => m.kind === "proposal" && m.from < m.to && m.from <= from && to <= m.to);
/** 式は文字の打ち消し線が付かないので、線を重ねる */
function strike(element: HTMLElement, mark: Mark): void {
	element.classList.add("md-del", "md-math-del");
	for (const [name, value] of Object.entries(markAttributes(mark)))
		element.setAttribute(name, value);
}
function imageElement(url: string | undefined, alt: string, ref: string): HTMLElement {
	if (url === undefined) {
		const missing = document.createElement("span");
		missing.className = "md-missing";
		missing.textContent = `画像を表示できません：${alt || ref}`;
		return missing;
	}
	const image = document.createElement("img");
	image.src = url;
	image.alt = alt;
	return image;
}

/** 元の文の範囲を、記号を隠した見た目で element に入れる。資料の HTML は文字のまま扱う */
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
	if (range.from === range.to) insertAfter(range.from);
	for (let i = 0; i + 1 < points.length; i++) {
		const [from = 0, to = 0] = [points[i], points[i + 1]];
		if (i === 0) insertAfter(from);
		const covering = inside.filter((s) => s.from <= from && s.to >= to);
		const special = covering.find(
			(s) => s.kind === "math" || s.kind === "image" || s.kind === "task",
		);
		if (special) {
			if (special.from === from) {
				const node = specialElement(special, images);
				const mark = markOf(over, special);
				if (mark && special.kind === "math" && node instanceof HTMLElement) strike(node, mark);
				element.append(node);
			}
		} else if (!covering.some((s) => s.kind === "hide")) {
			const piece = document.createElement("span");
			piece.textContent = doc.sliceString(from, to);
			for (const s of covering) if (s.kind === "style") piece.classList.add(s.class);
			for (const mark of over.filter((m) => m.from <= from && m.to >= to)) {
				piece.className += ` ${markClass(mark)}`;
				for (const [name, value] of Object.entries(markAttributes(mark)))
					piece.setAttribute(name, value);
			}
			element.append(piece);
		}
		insertAfter(to);
	}
}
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
	// 見出しと引用の記号を隠すと、書式だけの変更が見分けられない
	const spans = syntax.spans.filter(
		(s) => s.kind !== "hide" || !/^(#+|>)\s*$/.test(source.slice(s.from, s.to)),
	);
	renderInline(element, doc, { ...syntax, spans }, { from: 0, to: doc.length }, [], images);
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
	/** 別の行に立てた式の前後では、文中に置けないので、行を分けて示す */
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

/** 提案モードで消した文字。記録するまでの間、打ち消し線で見せる */
export class Deletion extends SignedWidget {
	readonly signature: string;
	constructor(text: string) {
		super();
		this.signature = text.replace(/\n(?=[\s\S])/g, "↵\n").replace(/\n$/, "↵");
	}
	toDOM(): HTMLElement {
		const element = document.createElement("del");
		element.className = "md-del md-gone";
		element.style.setProperty("--who", COLORS[ME] ?? "");
		element.textContent = this.signature;
		return element;
	}
	override ignoreEvent(): boolean {
		return false;
	}
}

/** 点、罫線、数式 */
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
			box.classList.add("md-image-mark");
			for (const [name, value] of Object.entries(markAttributes(this.mark)))
				box.setAttribute(name, value);
		}
		const image = imageElement(this.url, this.span.alt, this.span.ref);
		image.addEventListener("load", () => view.requestMeasure());
		box.append(image);
		// 画像を選ぶと、差し替えとコメントのボタンが出る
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

export type TableEvents = {
	onSource: (from: number) => void;
	onSelection: (range: Range | undefined) => void;
	onSave: () => void;
};

/** 表。セルをその場で書き換えられる */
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
		// 行全体の変更など、セルの中には示せない提案は、表のすぐ下に出す
		const cells = table.rows.flat();
		for (const mark of this.marks) {
			if (mark.kind !== "proposal" || !mark.after) continue;
			if (cells.some((c) => c.from <= mark.to && mark.to <= c.to)) continue;
			const added = insertion(mark, this.images);
			added.classList.add("md-ins-block");
			wrap.append(added);
		}
		if (!this.readOnly) {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "md-table-source";
			button.textContent = "元の文を編集";
			button.addEventListener("click", () => this.events.onSource(this.start(view, wrap)));
			wrap.append(button);
		}
		return wrap;
	}
	/** 上の文が変わっても表の DOM は使い回されるので、今の位置を調べ直す */
	private start(view: EditorView, wrap: HTMLElement): number {
		return view.posAtDOM(wrap) + (this.table.from - this.doc.lineAt(this.table.from).from);
	}
	private fill(view: EditorView, wrap: HTMLElement, td: HTMLElement, cell: Range): void {
		const raw = this.doc.sliceString(cell.from, cell.to);
		const show = (): void => {
			td.replaceChildren();
			renderInline(td, this.doc, this.syntax, cell, this.marks, this.images);
		};
		show();
		const at = (): number => this.start(view, wrap) + cell.from - this.table.from;
		const readSelection = (): void => {
			const selection = getSelection();
			if (!selection || selection.isCollapsed || !td.contains(selection.anchorNode)) {
				this.events.onSelection(undefined);
				return;
			}
			const before = document.createRange();
			before.selectNodeContents(td);
			const range = selection.getRangeAt(0);
			before.setEnd(range.startContainer, range.startOffset);
			const from = at() + before.toString().length;
			this.events.onSelection(
				td.textContent === raw ? { from, to: from + range.toString().length } : undefined,
			);
		};
		td.addEventListener("pointerup", () => setTimeout(readSelection));
		if (this.readOnly) return;
		td.contentEditable = "plaintext-only";
		td.spellcheck = false;
		const isPlain = td.textContent === raw && !this.marks.some((m) => m.kind === "proposal");
		td.addEventListener("focus", () => {
			if (!isPlain) {
				td.textContent = raw;
				getSelection()?.selectAllChildren(td);
				getSelection()?.collapseToEnd();
			}
		});
		td.addEventListener("keyup", readSelection);
		let cancelled = false;
		td.addEventListener("blur", () => {
			this.events.onSelection(undefined);
			const text = (td.textContent ?? "")
				.trim()
				.replace(/\s*\n\s*/g, " ")
				.replace(/(?<!\\)\|/g, "\\|");
			if (cancelled || text === raw) {
				cancelled = false;
				show();
				return;
			}
			const from = at();
			view.dispatch({
				changes: { from, to: from + raw.length, insert: raw === "" ? ` ${text} ` : text },
			});
		});
		td.addEventListener("keydown", (event) => {
			if (event.isComposing) return;
			event.stopPropagation();
			if ((event.metaKey || event.ctrlKey) && event.key === "s") {
				event.preventDefault();
				td.blur();
				this.events.onSave();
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
	/** セルを移る。最後の行から下へ進むと、行を加える */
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
			// 見出しと区切りの2行のあとに、本文の行が続く
			const end = view.state.doc.line(Math.min(line + last, view.state.doc.lines)).to;
			view.dispatch({ changes: { from: end, insert: `\n|${"  |".repeat(columns)}` } });
		}
		const from = view.state.doc.line(line).from;
		const table = [...view.contentDOM.querySelectorAll<HTMLElement>(".md-table")].find(
			(t) => view.posAtDOM(t) === from,
		);
		table?.querySelectorAll<HTMLElement>("td,th")[Math.max(0, next)]?.focus();
	}
}
