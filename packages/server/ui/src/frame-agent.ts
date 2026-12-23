import type { Anchor, QuoteAnchor } from "@hikidashi/core";

/** 画面から枠に送るもの */
export type FrameItem = {
	id: string;
	/** 編集者の色の番号 */
	color: number;
	/** コメントの対象 */
	anchor?: Anchor;
	/** 差し替えを提案されている画像の番号 */
	image?: number;
	/** 前の版からの変更。クリックするまで吹き出しは出さない */
	quiet?: boolean;
};
export type FrameMode = "read" | "edit" | "pick";
export type ToFrame =
	| {
			type: "hikidashi:state";
			mode: FrameMode;
			/** 書き換えた要素を離れたら、settled を送ってもらう */
			suggesting: boolean;
			items: FrameItem[];
			active: string | undefined;
	  }
	/** 要素の中身を入れ替え、書き換えを受け付ける状態に戻す */
	| { type: "hikidashi:patch"; patches: Array<{ hk: number; html: string }> }
	| { type: "hikidashi:unlock" }
	| { type: "hikidashi:reveal"; id: string }
	| { type: "hikidashi:scroll"; y: number }
	/** 送り終えていない書き換えがないことを、返事で知らせてもらう */
	| { type: "hikidashi:flush" }
	| { type: "hikidashi:clear-selection" }
	/** 画面側のスクロールバーを動かした */
	| { type: "hikidashi:scroll-to"; y: number }
	| { type: "hikidashi:revert"; hk: number; index: number }
	| { type: "hikidashi:image"; target: ImageTarget; url: string };
export type ImageTarget = { image: number } | { hk: number };
/** 資料の左上を原点とする位置 */
export type Box = { left: number; top: number; right: number; bottom: number };

/** 枠から画面に送るもの。資料のスクリプトも同じ形で送れるので、受け取る側で検証すること */
export type FromFrame =
	| { type: "hikidashi:ready" }
	| { type: "hikidashi:loaded" }
	| { type: "hikidashi:open"; url: string }
	| { type: "hikidashi:selection"; anchor: Anchor | null; box: Box | null }
	| { type: "hikidashi:pick"; anchor: Anchor }
	| { type: "hikidashi:located"; boxes: Record<string, Box>; contentRight: number; max: number }
	| { type: "hikidashi:select"; id: string | undefined }
	/** max は、スクロールできる最大の位置 */
	| { type: "hikidashi:scrolled"; y: number; max: number }
	| { type: "hikidashi:edit"; hk: number; index: number; before: string; after: string }
	/** 書き換えの終わった要素。返事が来るまで、続きは書き換えさせない */
	| { type: "hikidashi:settled"; hks: number[] }
	| { type: "hikidashi:save-key" }
	| { type: "hikidashi:sidebar-key" }
	| { type: "hikidashi:flushed" }
	| { type: "hikidashi:uneditable" }
	| { type: "hikidashi:edit-image"; image: number }
	| { type: "hikidashi:drop"; target: ImageTarget; name: string; mime: string; data: ArrayBuffer };

/**
 * 隔離した枠の中で動く処理。文字列にして資料の先頭に埋め込むので、この関数の外のものを参照しないこと。
 */
export function frameAgent(
	locate: (text: string, anchor: QuoteAnchor) => { start: number; end: number } | undefined,
	colors: string[],
): void {
	const SKIP = "script,style,noscript,template,textarea,title,[data-hk-ui],ins[data-hk-p]";
	const PICKABLE = "figure,table,img,svg,canvas,iframe,video,pre,blockquote,math";
	let mode: FrameMode = "read";
	let suggesting = false;
	let items: FrameItem[] = [];
	let active: string | undefined;
	let nodes: Text[] = [];
	let starts: number[] = [];
	let plain = "";
	const found = new Map<string, Range | Element>();
	const post = (message: FromFrame, transfer: Transferable[] = []): void =>
		parent.postMessage(message, "*", transfer);
	const strip = (value: string): string => value.replace(/\s+/g, "");
	const elementOf = (target: EventTarget | Node | null): Element | null =>
		target instanceof Element ? target : target instanceof Node ? target.parentElement : null;

	const style = document.createElement("style");
	style.dataset["hkUi"] = "";
	style.textContent = `${colors
		.map(
			(c, i) => `
::highlight(hk-${i}) { background-color: rgb(${c} / .16); text-decoration: underline 2px rgb(${c}); }
::highlight(hk-active-${i}) { background-color: rgb(${c} / .36); text-decoration: underline 2px rgb(${c}); }`,
		)
		.join("")}
/* 縦のスクロールバーは、画面の右端に画面側で出す */
html { scrollbar-width: auto !important; scrollbar-color: auto !important; }
html::-webkit-scrollbar { width: 0 !important; height: 10px; }
html::-webkit-scrollbar-thumb { border-radius: 5px; background: rgb(128 128 128 / .5); }
@supports not selector(::-webkit-scrollbar) { html { scrollbar-width: none !important; } }
[data-hk-c] { outline: 2px solid rgb(var(--hk-who) / .75) !important; outline-offset: 3px; }
del[data-hk-p], .hk-gone { text-decoration: line-through 2px rgb(var(--hk-who, ${colors[0]})); opacity: .65; }
ins[data-hk-p] { text-decoration: underline; text-decoration-color: rgb(var(--hk-who)); text-decoration-thickness: 2px; background: rgb(var(--hk-who) / .16); }
:is(del, ins)[data-hk-p]:has(> :is(p, h1, h2, h3, h4, h5, h6, ul, ol, table, pre, blockquote, div, figure, section)) { display: block; }
del[data-hk-p], ins[data-hk-p], [data-hk-c] { cursor: pointer; }
[data-hk-p].hk-active { background: rgb(var(--hk-who) / .36); opacity: 1; }
[data-hk-mode="edit"] body { outline: none; caret-color: rgb(${colors[0]}); }
[data-hk-mode="edit"] img[data-hk-img]:hover { outline: 2px dashed rgb(${colors[0]} / .8); outline-offset: 2px; cursor: pointer; }
[data-hk-mode="edit"] svg text { cursor: text; }
[data-hk-mode="pick"] * { cursor: crosshair !important; }
.hk-label { position: absolute; z-index: 2147483647; box-sizing: border-box; min-width: 6em; margin: 0; padding: 2px 4px; border: 2px solid rgb(${colors[0]}); border-radius: 3px; background: Canvas; color: CanvasText; }
.hk-pick { position: fixed; z-index: 2147483647; pointer-events: none; border: 2px solid rgb(${colors[0]}); background: rgb(${colors[0]} / .08); border-radius: 3px; }`;
	document.head.append(style);
	const picker = document.createElement("div");
	picker.className = "hk-pick";
	picker.dataset["hkUi"] = "";

	// ---- 表示された文章の索引（空白は除く） ----
	const buildIndex = (): void => {
		nodes = [];
		starts = [];
		const parts: string[] = [];
		let length = 0;
		const walker = document.createTreeWalker(
			document.body,
			NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
			(node) =>
				node instanceof Element
					? node.matches(SKIP)
						? NodeFilter.FILTER_REJECT
						: NodeFilter.FILTER_SKIP
					: NodeFilter.FILTER_ACCEPT,
		);
		while (walker.nextNode()) {
			const node = walker.currentNode;
			if (!(node instanceof Text)) continue;
			const text = strip(node.data);
			if (text === "") continue;
			nodes.push(node);
			starts.push(length);
			parts.push(text);
			length += text.length;
		}
		plain = parts.join("");
	};
	/** 索引の位置を、文字ノードと、その中の位置に戻す */
	const pointAt = (position: number, isEnd: boolean): [Text, number] | undefined => {
		let low = 0;
		let high = nodes.length - 1;
		const target = isEnd ? position - 1 : position;
		while (low < high) {
			const middle = Math.ceil((low + high) / 2);
			if ((starts[middle] ?? 0) <= target) low = middle;
			else high = middle - 1;
		}
		const node = nodes[low];
		if (!node) return undefined;
		let left = target - (starts[low] ?? 0);
		for (let i = 0; i < node.data.length; i++) {
			if (/\s/.test(node.data[i] ?? "")) continue;
			if (left-- === 0) return [node, isEnd ? i + 1 : i];
		}
		return undefined;
	};
	const pathOf = (element: Element): string => {
		const parts: string[] = [];
		for (let e: Element | null = element; e && e !== document.body; e = e.parentElement) {
			const tag = e.localName;
			let n = 1;
			for (let s = e.previousElementSibling; s; s = s.previousElementSibling) {
				if (s.localName === tag) n++;
			}
			parts.unshift(`${CSS.escape(tag)}:nth-of-type(${n})`);
		}
		return parts.join(">");
	};
	const NAMES: Record<string, string> = {
		table: "表",
		img: "画像",
		pre: "コード",
		video: "動画",
		math: "数式",
	};
	const labelOf = (element: Element): string => {
		const caption = element.querySelector("figcaption,caption,title");
		const text =
			element.getAttribute("alt") ??
			element.getAttribute("aria-label") ??
			element.getAttribute("title") ??
			caption?.textContent ??
			(element.matches("svg,iframe,canvas") ? "" : element.textContent) ??
			"";
		const name = NAMES[element.localName] ?? "図";
		return `${name}：${text.replace(/\s+/g, " ").trim().slice(0, 80)}`.replace(/：$/, "");
	};
	const locateElement = (target: { path: string; label: string }): Element | undefined => {
		let exact: Element | null = null;
		try {
			exact = document.body.querySelector(`:scope>${target.path}`);
		} catch {
			// 壊れた指定は無視する
		}
		if (exact && labelOf(exact) === target.label) return exact;
		const tag = /([a-z][\w-]*):nth-of-type\(\d+\)$/.exec(target.path)?.[1];
		const same = [...document.body.getElementsByTagName(tag ?? "none")].filter(
			(e) => labelOf(e) === target.label,
		);
		return same.length === 1 ? same[0] : undefined;
	};

	const paint = (element: Element, color: number): void => {
		if (element instanceof HTMLElement || element instanceof SVGElement)
			element.style.setProperty("--hk-who", colors[color] ?? "");
	};
	const update = (): void => {
		if (!document.body) return;
		buildIndex();
		found.clear();
		for (const element of document.querySelectorAll("[data-hk-c]"))
			element.removeAttribute("data-hk-c");
		for (const element of document.querySelectorAll(".hk-active"))
			element.classList.remove("hk-active");
		const sets = new Map<string, Range[]>(
			colors.flatMap((_, i) => [
				[`hk-${i}`, []],
				[`hk-active-${i}`, []],
			]),
		);
		for (const item of items) {
			const isActive = item.id === active;
			if (item.anchor?.element || item.image !== undefined) {
				const element = item.anchor?.element
					? locateElement(item.anchor.element)
					: document.querySelector(`[data-hk-img="${item.image}"]`);
				if (!element) continue;
				found.set(item.id, element);
				element.setAttribute("data-hk-c", item.id);
				paint(element, item.color);
			} else if (item.anchor) {
				const at = locate(plain, item.anchor);
				if (!at) continue;
				const from = pointAt(at.start, false);
				const to = pointAt(at.end, true);
				if (!from || !to) continue;
				const range = document.createRange();
				range.setStart(...from);
				range.setEnd(...to);
				found.set(item.id, range);
				sets.get(`hk-${isActive ? "active-" : ""}${item.color}`)?.push(range);
			} else {
				const marks = document.querySelectorAll(`[data-hk-p="${CSS.escape(item.id)}"]`);
				const [first] = marks;
				if (!first) continue;
				found.set(item.id, first);
				for (const mark of marks) {
					paint(mark, item.color);
					mark.classList.toggle("hk-active", isActive);
				}
			}
		}
		// まだ保存していない書き換えも、自分の変更として示す
		for (const entry of new Set(entries.values())) sets.get("hk-0")?.push(...changedRanges(entry));
		if ("highlights" in CSS) {
			for (const [name, ranges] of sets) CSS.highlights.set(name, new Highlight(...ranges));
		}
		report();
	};
	/** 横にスクロールする入れ物の中では、見えている部分の右端にする */
	const visibleRight = (element: Element): number => {
		let { right } = element.getBoundingClientRect();
		for (let up = element.parentElement; up && up !== document.body; up = up.parentElement) {
			if (up.scrollWidth > up.clientWidth && getComputedStyle(up).overflowX !== "visible")
				right = Math.min(right, up.getBoundingClientRect().right);
		}
		return Math.min(right, innerWidth);
	};
	const maxScroll = (): number => {
		const { scrollHeight, clientHeight } = document.scrollingElement ?? document.documentElement;
		return Math.max(0, scrollHeight - clientHeight);
	};
	const report = (): void => {
		const boxes: Record<string, Box> = {};
		for (const [id, target] of found) {
			// 行をまたぐ範囲では、始まりの行の上端と、終わりの行の位置を使う
			const rects = target instanceof Range ? [...target.getClientRects()] : [];
			const last = rects.at(-1) ?? target.getBoundingClientRect();
			const top = (rects[0] ?? last).top;
			boxes[id] = {
				left: last.left + scrollX,
				right: last.right + scrollX,
				top: top + scrollY,
				bottom: last.bottom + scrollY,
			};
		}
		let contentRight = 0;
		for (const element of document.body.querySelectorAll(
			"[data-hk],img,svg,iframe,canvas,video,table,pre",
		)) {
			if (element.closest("[data-hk-ui]")) continue;
			contentRight = Math.max(contentRight, visibleRight(element) + scrollX);
		}
		post({ type: "hikidashi:located", boxes, contentRight, max: maxScroll() });
	};
	let timer = 0;
	const later = (): void => {
		clearTimeout(timer);
		timer = window.setTimeout(update, 250);
	};

	// ---- 選択とコメント ----
	const readSelection = (): void => {
		const selection = getSelection();
		if (mode !== "read" || !selection || selection.isCollapsed || selection.rangeCount === 0) {
			post({ type: "hikidashi:selection", anchor: null, box: null });
			return;
		}
		const range = selection.getRangeAt(0);
		let from = -1;
		let to = -1;
		let quote = "";
		for (const [i, node] of nodes.entries()) {
			if (!range.intersectsNode(node)) continue;
			const start = node === range.startContainer ? range.startOffset : 0;
			const end = node === range.endContainer ? range.endOffset : node.data.length;
			if (strip(node.data.slice(start, end)) === "") continue;
			const base = starts[i] ?? 0;
			if (from < 0) from = base + strip(node.data.slice(0, start)).length;
			to = base + strip(node.data.slice(0, end)).length;
			quote += node.data.slice(start, end);
		}
		if (from < 0 || to <= from) {
			post({ type: "hikidashi:selection", anchor: null, box: null });
			return;
		}
		const rects = range.getClientRects();
		const rect = rects[rects.length - 1] ?? range.getBoundingClientRect();
		post({
			type: "hikidashi:selection",
			anchor: {
				quote: quote.replace(/\s+/g, " ").trim().slice(0, 4000),
				prefix: plain.slice(Math.max(0, from - 32), from),
				suffix: plain.slice(to, to + 32),
			},
			box: {
				left: rect.left + scrollX,
				top: rect.top + scrollY,
				right: rect.right + scrollX,
				bottom: rect.bottom + scrollY,
			},
		});
	};
	const pickable = (target: EventTarget | null): Element | null => {
		const element = elementOf(target);
		if (!element || element === document.documentElement || element === document.body) return null;
		const whole = element.closest("svg") ?? element;
		return whole.closest("figure") ?? whole.closest(PICKABLE) ?? whole;
	};
	const itemAt = (event: MouseEvent): string | undefined => {
		const marked = elementOf(event.target)?.closest<HTMLElement>("[data-hk-p]")?.dataset["hkP"];
		if (marked) return marked;
		for (const [id, target] of found) {
			if (target instanceof Element) {
				if (elementOf(event.target)?.closest("[data-hk-c]") === target) return id;
			} else {
				for (const r of target.getClientRects()) {
					const inX = event.clientX >= r.left && event.clientX <= r.right;
					if (inX && event.clientY >= r.top && event.clientY <= r.bottom) return id;
				}
			}
		}
		return undefined;
	};

	// ---- 書き換え ----
	// 本文全体を編集できる状態にし、入力を受け取って文字ノードだけを書き換える。
	// タグの構造は変えないので、元の本文のどの文字が変わったかが常に分かる。
	const BREAK = "\u2028";
	const EMPTY = "\u200b";
	/** 元の本文の文字ノード1つ分。改行を入れると、間に br を挟んで複数の文字ノードになる */
	type Entry = {
		hk: number;
		index: number;
		before: string;
		parts: Text[];
		/** parts の間に置いたもの。改行の br か、消した文字を示す del */
		glue: HTMLElement[];
		value: string;
		/** value の各文字が、元の何文字目か。書き足した文字は -1 */
		origin: number[];
		sent: string;
	};
	type State = [entry: Entry, value: string, origin: number[]];
	type Snapshot = { values: State[]; caret: [Entry, number] | undefined };
	const entries = new Map<Text, Entry>();
	const undo: Snapshot[] = [];
	const redo: Snapshot[] = [];
	let lastTyped = 0;

	const positions = (text: string): number[] => Array.from({ length: text.length }, (_, i) => i);
	const track = (root: ParentNode & Node): void => {
		for (const mark of root.querySelectorAll<HTMLElement>("[data-hk-p]"))
			mark.contentEditable = "false";
		const own = root instanceof Element && root.matches("[data-hk]") ? [root] : [];
		for (const holder of [...own, ...root.querySelectorAll("[data-hk]")]) {
			if (holder.closest("[data-hk-p]")) continue;
			const texts = [...holder.childNodes].filter((n) => n instanceof Text);
			for (const [index, node] of texts.entries()) {
				if (node.data.trim() === "") continue;
				const hk = Number(holder.getAttribute("data-hk"));
				const before = node.data;
				entries.set(node, {
					hk,
					index,
					before,
					parts: [node],
					glue: [],
					value: before,
					origin: positions(before),
					sent: before,
				});
			}
		}
	};
	const setEditable = (on: boolean): void => {
		if (on === (document.body.contentEditable === "true")) return;
		if (on && entries.size === 0) track(document);
		document.body.contentEditable = on ? "true" : "inherit";
		document.body.spellcheck = false;
		if (!on) getSelection()?.removeAllRanges();
	};
	const isBreak = (glue: HTMLElement | undefined): boolean => glue instanceof HTMLBRElement;
	const valueOf = (entry: Entry): string => {
		let value = entry.parts.map((p, i) => p.data + (isBreak(entry.glue[i]) ? BREAK : "")).join("");
		if (!entry.before.includes(EMPTY)) value = value.replaceAll(EMPTY, "");
		// 端の空白を見せるために入れた &nbsp; は、普通の空白として保存する
		return entry.before.includes("\u00a0") ? value : value.replaceAll("\u00a0", " ");
	};
	/** 今の値との違いから、残った文字が元のどこにあったかを引き継ぐ */
	const trace = ({ value: old, origin }: Entry, value: string): number[] => {
		const room = Math.min(old.length, value.length);
		let head = 0;
		while (head < room && old[head] === value[head]) head++;
		let tail = 0;
		while (tail < room - head && old.at(-1 - tail) === value.at(-1 - tail)) tail++;
		const added = Array.from({ length: value.length - head - tail }, () => -1);
		return [...origin.slice(0, head), ...added, ...origin.slice(origin.length - tail)];
	};
	/** 日本語の変換でブラウザが書き換えた分を取り込んでから、今の状態を返す */
	const stateOf = (entry: Entry): State => {
		const value = valueOf(entry);
		if (value !== entry.value) {
			entry.origin = trace(entry, value);
			entry.value = value;
		}
		return [entry, entry.value, entry.origin];
	};
	const goneMark = (text: string): HTMLElement => {
		const mark = document.createElement("del");
		mark.className = "hk-gone";
		mark.dataset["hkUi"] = "";
		mark.contentEditable = "false";
		mark.textContent = text;
		return mark;
	};
	const write = (entry: Entry, value: string, origin = trace(entry, value)): void => {
		const { before } = entry;
		const [first] = entry.parts;
		if (!first) return;
		for (const part of entry.parts.splice(1)) {
			entries.delete(part);
			part.remove();
		}
		for (const mark of entry.glue.splice(0)) mark.remove();
		entry.value = value;
		entry.origin = value === before ? positions(before) : origin;
		if (value === before) {
			first.data = value;
			return;
		}
		// 提案モードでは、消した文字を打ち消し線で残す。SVG の中には del を置けない
		const canShow = suggesting && first.parentElement instanceof HTMLElement;
		const texts = [""];
		const glue: HTMLElement[] = [];
		const cut = (mark: HTMLElement): void => {
			glue.push(mark);
			texts.push("");
		};
		const showGone = (from: number, to: number): void => {
			const text = before.slice(from, to);
			if (canShow && text !== "" && !/^\s*\n\s*$/.test(text)) cut(goneMark(text));
		};
		let next = before.length;
		const following = entry.origin
			.map((at) => at)
			.reverse()
			.map((at) => (at < 0 ? next : (next = at)))
			.reverse();
		let shown = 0;
		for (const [i, at] of entry.origin.entries()) {
			const until = following[i] ?? before.length;
			showGone(shown, until);
			shown = Math.max(shown, at < 0 ? until : at + 1);
			if (value[i] === BREAK) cut(document.createElement("br"));
			else texts[texts.length - 1] += value[i] ?? "";
		}
		showGone(shown, before.length);
		let last: ChildNode = first;
		for (const [i, text] of texts.entries()) {
			const [left, right] = [glue[i - 1], glue[i]];
			let data = text === "" ? EMPTY : text.replace(/ (?= )/g, "\u00a0");
			// 行の端の空白は、そのままでは表示されない
			if (!left || isBreak(left)) data = data.replace(/^ /, "\u00a0");
			if (!right || isBreak(right)) data = data.replace(/ $/, "\u00a0");
			if (!left) {
				first.data = data;
				continue;
			}
			const part = new Text(data);
			last.after(left, part);
			entry.parts.push(part);
			entries.set(part, entry);
			last = part;
		}
		entry.glue.push(...glue);
	};
	const send = (entry: Entry): void => {
		const after = valueOf(entry);
		if (after === entry.sent) return;
		entry.sent = after;
		const { hk, index, before } = entry;
		post({ type: "hikidashi:edit", hk, index, before, after });
	};
	/** 元の本文と対応しない文字だと分かったので、元に戻し、以後は書き換えさせない */
	const release = (entry: Entry): void => {
		write(entry, entry.before);
		for (const part of entry.parts) entries.delete(part);
	};
	const lengthOf = (part: Text): number => (part.data === EMPTY ? 0 : part.data.length);
	const positionIn = (entry: Entry, node: Text, offset: number): number => {
		let position = 0;
		for (const [i, part] of entry.parts.entries()) {
			if (part === node) return position + Math.min(offset, lengthOf(part));
			position += lengthOf(part) + (isBreak(entry.glue[i]) ? 1 : 0);
		}
		return position;
	};
	const placeCaret = (entry: Entry, position: number): void => {
		let left = position;
		for (const [i, part] of entry.parts.entries()) {
			const length = lengthOf(part);
			if (left <= length) {
				getSelection()?.collapse(part, part.data === EMPTY ? 1 : left);
				return;
			}
			left -= length + (isBreak(entry.glue[i]) ? 1 : 0);
		}
	};
	const caretNow = (): Snapshot["caret"] => {
		const { anchorNode, anchorOffset } = getSelection() ?? {};
		const entry = anchorNode instanceof Text ? entries.get(anchorNode) : undefined;
		return entry && anchorNode instanceof Text
			? [entry, positionIn(entry, anchorNode, anchorOffset ?? 0)]
			: undefined;
	};
	/** 書き足した文字の範囲 */
	const changedRanges = (entry: Entry): Range[] => {
		const ranges: Range[] = [];
		let offset = 0;
		for (const [i, part] of entry.parts.entries()) {
			const length = lengthOf(part);
			let from = -1;
			for (let at = 0; at <= length; at++) {
				const isAdded = at < length && entry.origin[offset + at] === -1;
				if (isAdded && from < 0) from = at;
				if (isAdded || from < 0) continue;
				const range = document.createRange();
				range.setStart(part, from);
				range.setEnd(part, at);
				if (part.isConnected) ranges.push(range);
				from = -1;
			}
			offset += length + (isBreak(entry.glue[i]) ? 1 : 0);
		}
		return ranges;
	};

	// ---- 提案モード：書き換えた要素を離れたら、画面に知らせる ----
	const locked = new Set<HTMLElement>();
	const unlock = (): void => {
		for (const holder of locked) holder.contentEditable = "inherit";
		locked.clear();
	};
	const settle = (): void => {
		if (!suggesting || mode !== "edit" || composing || document.querySelector(".hk-label")) return;
		const caret = document.hasFocus()
			? elementOf(getSelection()?.anchorNode ?? null)?.closest("[data-hk]")
			: undefined;
		const hks = new Set<number>();
		for (const entry of new Set(entries.values())) {
			const holder = entry.parts[0]?.parentElement;
			if (!holder || valueOf(entry) === entry.before || locked.has(holder)) continue;
			// SVG の文字は入力欄で書き換えるので、カーソルの位置は見ない
			const isInside = caret && (holder.contains(caret) || caret.contains(holder));
			if (isInside && holder instanceof HTMLElement) continue;
			hks.add(entry.hk);
			if (!(holder instanceof HTMLElement)) continue;
			holder.contentEditable = "false";
			locked.add(holder);
		}
		if (hks.size > 0) post({ type: "hikidashi:settled", hks: [...hks] });
	};
	const patch = (hk: number, html: string): void => {
		const holder = document.querySelector<HTMLElement | SVGElement>(`[data-hk="${hk}"]`);
		if (!holder) return;
		const gone = new Set<Entry>();
		for (const [node, entry] of entries) {
			if (!holder.contains(node)) continue;
			gone.add(entry);
			entries.delete(node);
		}
		for (const list of [undo, redo]) {
			const rest = list.filter((step) => !step.values.some(([entry]) => gone.has(entry)));
			list.splice(0, list.length, ...rest);
		}
		holder.innerHTML = html;
		if (holder instanceof HTMLElement) {
			holder.contentEditable = "inherit";
			locked.delete(holder);
		}
		track(holder);
	};
	const apply = (
		spans: Map<Entry, [number, number]>,
		target: Entry,
		text: string,
		isTyping: boolean,
	): void => {
		const top = undo.at(-1);
		const now = performance.now();
		if (!isTyping || now - lastTyped > 1000 || top?.values[0]?.[0] !== target) {
			undo.push({ values: [...spans.keys()].map(stateOf), caret: caretNow() });
		}
		lastTyped = isTyping ? now : 0;
		redo.length = 0;
		for (const [entry, [start, end]] of spans) {
			const [, value, origin] = stateOf(entry);
			const added = entry === target ? text : "";
			write(entry, value.slice(0, start) + added + value.slice(end), [
				...origin.slice(0, start),
				...Array.from({ length: added.length }, () => -1),
				...origin.slice(end),
			]);
			send(entry);
		}
		placeCaret(target, (spans.get(target)?.[0] ?? 0) + text.length);
		later();
	};
	/** 打ち消し線の文字のすぐ隣では、その文字を飛ばして次の1文字を消す */
	const deleteAcross = (forward: boolean): boolean => {
		const { anchorNode: node, anchorOffset = 0, isCollapsed } = getSelection() ?? {};
		const entry = node instanceof Text ? entries.get(node) : undefined;
		if (!isCollapsed || !entry || !(node instanceof Text)) return false;
		const i = entry.parts.indexOf(node);
		const length = lengthOf(node);
		const isAtEdge = length === 0 || (forward ? anchorOffset >= length : anchorOffset === 0);
		const beside = entry.glue[forward ? i : i - 1];
		if (!isAtEdge || !beside || isBreak(beside)) return false;
		const [, value] = stateOf(entry);
		const at = positionIn(entry, node, anchorOffset);
		const isPair = /^[\ud800-\udbff][\udc00-\udfff]$/.test(
			forward ? value.slice(at, at + 2) : value.slice(Math.max(0, at - 2), at),
		);
		const size = isPair ? 2 : 1;
		const [from, to] = forward
			? [at, Math.min(value.length, at + size)]
			: [Math.max(0, at - size), at];
		if (from < to) apply(new Map([[entry, [from, to]]]), entry, "", false);
		return true;
	};
	/** 範囲の文字を消して text を入れる。書き換えられない文字にかかるときは何もしない */
	const replaceRange = (range: AbstractRange, text: string): void => {
		const live = document.createRange();
		live.setStart(range.startContainer, range.startOffset);
		live.setEnd(range.endContainer, range.endOffset);
		const { startContainer: from, endContainer: to, commonAncestorContainer: root } = live;
		const spans = new Map<Entry, [number, number]>();
		const extend = (entry: Entry, start: number, end: number): void => {
			const [a, b] = spans.get(entry) ?? [start, end];
			spans.set(entry, [Math.min(a, start), Math.max(b, end)]);
		};
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		let isLocked = false;
		for (let node: Node | null = root instanceof Text ? root : walker.nextNode(); node;) {
			if (node instanceof Text && live.intersectsNode(node)) {
				const start = node === from ? range.startOffset : 0;
				const end = node === to ? range.endOffset : node.data.length;
				const entry = entries.get(node);
				if (entry) extend(entry, positionIn(entry, node, start), positionIn(entry, node, end));
				else if (
					node.data.trim() !== "" &&
					!node.parentElement?.closest(`${SKIP},del[data-hk-p]`)
				) {
					if (start < end || live.collapsed) isLocked = true;
				}
			}
			node = walker.nextNode();
		}
		for (const entry of new Set(entries.values())) {
			for (const [i, line] of entry.glue.entries()) {
				const part = entry.parts[i];
				if (!part || !isBreak(line) || !live.intersectsNode(line)) continue;
				const at = positionIn(entry, part, lengthOf(part));
				extend(entry, at, at + 1);
			}
		}
		const [target] = spans.keys();
		if (isLocked || !target) {
			if (isLocked || text !== "") post({ type: "hikidashi:uneditable" });
			return;
		}
		const isTyping = text.length === 1 && text !== BREAK && spans.size === 1 && live.collapsed;
		apply(spans, target, text, isTyping);
	};
	const travel = (from: Snapshot[], to: Snapshot[]): void => {
		const step = from.pop();
		if (!step) return;
		to.push({ values: step.values.map(([e]) => stateOf(e)), caret: caretNow() });
		for (const [entry, value, origin] of step.values) {
			write(entry, value, origin);
			send(entry);
		}
		if (step.caret) placeCaret(...step.caret);
		lastTyped = 0;
		later();
	};
	const isOwnField = (event: Event): boolean =>
		mode !== "edit" ||
		elementOf(event.target)?.closest("input,textarea,select,[data-hk-ui]") != null;
	const onBeforeInput = (event: InputEvent): void => {
		if (isOwnField(event)) return;
		event.stopImmediatePropagation();
		// 日本語の変換中はブラウザに任せ、確定してから読み取る
		if (event.inputType === "insertCompositionText") return;
		event.preventDefault();
		const [range] = event.getTargetRanges();
		if (!range) return;
		const { inputType } = event;
		if (/^delete.*(Backward|Forward)$/.test(inputType)) {
			if (deleteAcross(inputType.endsWith("Forward"))) return;
		}
		if (inputType === "insertParagraph" || inputType === "insertLineBreak") {
			replaceRange(range, BREAK);
		} else if (inputType.startsWith("delete")) replaceRange(range, "");
		else if (inputType.startsWith("insert")) {
			const text = event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
			if (text !== "") replaceRange(range, text.trimEnd().replace(/\r?\n/g, BREAK) || text);
		}
	};
	let composing: { node: Text | undefined; text: string; entry: Entry | undefined } | undefined;
	const onCompositionStart = (event: CompositionEvent): void => {
		if (isOwnField(event)) return;
		event.stopImmediatePropagation();
		const selection = getSelection();
		if (selection && !selection.isCollapsed) replaceRange(selection.getRangeAt(0), "");
		const node = selection?.anchorNode instanceof Text ? selection.anchorNode : undefined;
		const entry = node && entries.get(node);
		if (entry) undo.push({ values: [stateOf(entry)], caret: caretNow() });
		redo.length = 0;
		composing = { node, text: node?.data ?? "", entry };
	};
	const onCompositionEnd = (event: CompositionEvent): void => {
		if (isOwnField(event)) return;
		event.stopImmediatePropagation();
		const { node, text, entry } = composing ?? {};
		composing = undefined;
		setTimeout(() => {
			if (entry) {
				const caret = caretNow();
				write(entry, valueOf(entry));
				if (caret) placeCaret(...caret);
				send(entry);
			} else {
				if (node) node.data = text ?? "";
				post({ type: "hikidashi:uneditable" });
			}
			later();
		}, 0);
	};
	/** 左の欄を開閉するキー。枠の中にいても使えるようにする */
	const onSidebarKey = (event: KeyboardEvent): void => {
		const isMac = navigator.platform.startsWith("Mac");
		if (!(isMac ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return;
		if (event.key.toLowerCase() !== "b") return;
		event.preventDefault();
		event.stopImmediatePropagation();
		post({ type: "hikidashi:sidebar-key" });
	};
	const onKeyDown = (event: KeyboardEvent): void => {
		if (isOwnField(event)) return;
		// 入力した文字で、資料のショートカットが動かないようにする
		event.stopImmediatePropagation();
		if (!(event.metaKey || event.ctrlKey) || event.isComposing) return;
		const key = event.key.toLowerCase();
		if (key === "z" || key === "y") {
			event.preventDefault();
			if (key === "y" || event.shiftKey) travel(redo, undo);
			else travel(undo, redo);
		} else if (key === "s") {
			event.preventDefault();
			post({ type: "hikidashi:save-key" });
		}
	};
	/** SVG の文字はその場では編集できないので、同じ位置に入力欄を重ねる */
	const editLabel = (label: SVGElement): void => {
		const node = [...label.childNodes].find((n) => n instanceof Text && entries.has(n));
		const entry = node instanceof Text ? entries.get(node) : undefined;
		if (!entry) {
			post({ type: "hikidashi:uneditable" });
			return;
		}
		const box = label.getBoundingClientRect();
		const field = document.createElement("input");
		const started = valueOf(entry);
		const startedAt = stateOf(entry);
		field.className = "hk-label";
		field.dataset["hkUi"] = "";
		field.value = started.trim();
		field.style.cssText = `left:${box.left + scrollX - 6}px;top:${box.top + scrollY - 4}px;width:${box.width + 32}px;font:${Math.max(12, box.height * 0.7)}px sans-serif`;
		document.documentElement.append(field);
		field.focus();
		field.addEventListener("input", () => write(entry, field.value));
		field.addEventListener("keydown", (event) => {
			event.stopPropagation();
			if (event.isComposing) return;
			if (event.key === "Escape") field.value = started.trim();
			if (event.key === "Escape" || event.key === "Enter") field.blur();
		});
		field.addEventListener("blur", () => {
			const value = field.value === started.trim() ? started : field.value;
			if (value !== started) undo.push({ values: [startedAt], caret: undefined });
			write(entry, value);
			send(entry);
			field.remove();
			later();
			setTimeout(settle);
		});
	};
	let lastPoint: Element | null = null;
	const imageTarget = (element: Element | null): ImageTarget | undefined => {
		const image = element?.closest<HTMLElement>("img[data-hk-img]")?.dataset["hkImg"];
		if (image !== undefined) return { image: Number(image) };
		let holder = element?.closest<HTMLElement>("[data-hk]") ?? null;
		while (holder && getComputedStyle(holder).display.startsWith("inline")) {
			const up: HTMLElement | null =
				holder.parentElement?.closest<HTMLElement>("[data-hk]") ?? null;
			if (!up) break;
			holder = up;
		}
		return holder ? { hk: Number(holder.dataset["hk"]) } : undefined;
	};
	const takeImage = async (files: FileList | undefined, element: Element | null): Promise<void> => {
		const file = [...(files ?? [])].find((f) => f.type.startsWith("image/"));
		const target = imageTarget(element);
		if (!file) return;
		if (!target) {
			post({ type: "hikidashi:uneditable" });
			return;
		}
		const data = await file.arrayBuffer();
		post({ type: "hikidashi:drop", target, name: file.name, mime: file.type, data }, [data]);
	};

	addEventListener(
		"click",
		(event) => {
			const element = elementOf(event.target);
			if (element?.closest("[data-hk-ui]")) return;
			if (mode === "pick") {
				event.preventDefault();
				event.stopPropagation();
				const target = pickable(event.target);
				if (!target) return;
				const anchor = {
					quote: "",
					prefix: "",
					suffix: "",
					element: { path: pathOf(target), label: labelOf(target) },
				};
				post({ type: "hikidashi:pick", anchor });
				return;
			}
			if (mode === "edit") {
				event.preventDefault();
				event.stopPropagation();
				const marked = element?.closest<HTMLElement>("[data-hk-p]")?.dataset["hkP"];
				post({ type: "hikidashi:select", id: marked });
				if (marked) return;
				lastPoint = element;
				const image = element?.closest<HTMLElement>("img[data-hk-img]")?.dataset["hkImg"];
				if (image !== undefined) {
					post({ type: "hikidashi:edit-image", image: Number(image) });
					return;
				}
				const label = element?.closest<SVGElement>("svg [data-hk]");
				if (label) editLabel(label);
				return;
			}
			const link = element?.closest("a[href]");
			if (link && !event.defaultPrevented) {
				const href = link.getAttribute("href") ?? "";
				if (!href.startsWith("#")) {
					event.preventDefault();
					post({ type: "hikidashi:open", url: href });
				}
				return;
			}
			if (getSelection()?.isCollapsed !== false) {
				post({ type: "hikidashi:select", id: itemAt(event) });
			}
		},
		// 書き換えと選択のときは、資料のスクリプトより先に受け取る
		true,
	);
	addEventListener("pointermove", (event) => {
		const target = mode === "pick" ? pickable(event.target) : null;
		if (!target) {
			picker.remove();
			return;
		}
		const box = target.getBoundingClientRect();
		picker.style.cssText = `left:${box.left - 3}px;top:${box.top - 3}px;width:${box.width + 2}px;height:${box.height + 2}px`;
		if (!picker.isConnected) document.documentElement.append(picker);
	});
	document.addEventListener("pointerleave", () => picker.remove());
	addEventListener("pointerup", () => setTimeout(readSelection, 0));
	addEventListener("keyup", (event) => {
		if (event.shiftKey || event.key === "Shift") readSelection();
	});
	addEventListener("dragover", (event) => {
		if (mode === "edit") event.preventDefault();
	});
	addEventListener("drop", (event) => {
		// 枠の中に画像ファイルが開いてしまうのを、どのモードでも防ぐ
		event.preventDefault();
		if (mode === "edit") void takeImage(event.dataTransfer?.files, elementOf(event.target));
	});
	addEventListener("paste", (event) => {
		const files = event.clipboardData?.files;
		if (mode !== "edit" || !files?.length) return;
		event.preventDefault();
		event.stopImmediatePropagation();
		void takeImage(files, elementOf(getSelection()?.anchorNode ?? null) ?? lastPoint);
	});
	document.addEventListener("selectionchange", () => setTimeout(settle));
	addEventListener("blur", () => setTimeout(settle));
	addEventListener("beforeinput", onBeforeInput, true);
	addEventListener("compositionstart", onCompositionStart, true);
	addEventListener("compositionend", onCompositionEnd, true);
	addEventListener("keydown", onSidebarKey, true);
	addEventListener("keydown", onKeyDown, true);
	let scrolled = false;
	let ticking = false;
	addEventListener("scroll", () => {
		if (ticking) return;
		ticking = true;
		requestAnimationFrame(() => {
			ticking = false;
			post({ type: "hikidashi:scrolled", y: scrollY, max: maxScroll() });
			if (getSelection()?.isCollapsed === false) readSelection();
		});
	});
	addEventListener("wheel", () => (scrolled = true), { passive: true });
	addEventListener("resize", later);
	addEventListener("load", later);

	let target = 0;
	const restoreScroll = (): void => {
		if (!scrolled && target > 0) scrollTo({ top: target, behavior: "instant" });
	};
	addEventListener("message", (event: MessageEvent<ToFrame>) => {
		if (event.source !== parent) return;
		const message = event.data;
		if (message.type === "hikidashi:state") {
			({ mode, suggesting, items, active } = message);
			document.documentElement.dataset["hkMode"] = mode;
			setEditable(mode === "edit");
			if (mode !== "pick") picker.remove();
			update();
		} else if (message.type === "hikidashi:reveal") {
			const element = found.get(message.id);
			if (!element) return;
			const box = element.getBoundingClientRect();
			scrollTo({
				top: scrollY + box.top - Math.max(80, (innerHeight - box.height) / 3),
				behavior: "smooth",
			});
		} else if (message.type === "hikidashi:scroll") {
			target = message.y;
			restoreScroll();
			addEventListener("load", restoreScroll);
		} else if (message.type === "hikidashi:scroll-to") {
			scrolled = true;
			scrollTo({ top: message.y, behavior: "instant" });
		} else if (message.type === "hikidashi:revert") {
			for (const entry of new Set(entries.values())) {
				if (entry.hk === message.hk && entry.index === message.index) release(entry);
			}
		} else if (message.type === "hikidashi:patch") {
			for (const { hk, html } of message.patches) patch(hk, html);
			update();
		} else if (message.type === "hikidashi:unlock") {
			unlock();
		} else if (message.type === "hikidashi:flush") {
			post({ type: "hikidashi:flushed" });
		} else if (message.type === "hikidashi:clear-selection") {
			getSelection()?.removeAllRanges();
		} else if (message.type === "hikidashi:image") {
			const to = message.target;
			if ("image" in to) {
				const image = document.querySelector<HTMLImageElement>(`img[data-hk-img="${to.image}"]`);
				image?.removeAttribute("srcset");
				if (image) image.src = message.url;
				return;
			}
			const holder = document.querySelector<HTMLElement>(`[data-hk="${to.hk}"]`);
			const image = new Image();
			image.src = message.url;
			image.style.maxWidth = "100%";
			if (holder?.matches("td,th,li,dd,dt,figcaption,summary")) holder.append(image);
			else holder?.after(image);
		}
	});
	const start = (): void => {
		new MutationObserver((records) => {
			const isOwn = records.every((r) => elementOf(r.target)?.closest("[data-hk-ui]"));
			if (!isOwn) later();
		}).observe(document.body, { childList: true, characterData: true, subtree: true });
		// 折りたたみを開いたときなど、高さだけが変わる場合に備える
		new ResizeObserver(later).observe(document.body);
		post({ type: "hikidashi:loaded" });
	};
	if (document.readyState === "loading") addEventListener("DOMContentLoaded", start);
	else start();
}
