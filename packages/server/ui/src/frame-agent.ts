import type { Anchor, QuoteAnchor } from "@hikidashi/core";
import type { glide } from "./glide.ts";

/** Items sent from the UI to the frame */
export type FrameItem = {
	id: string;
	/** Color number of the author */
	color: number;
	/** Target of the item. A comment without one is on the whole document */
	anchor?: Anchor;
	/** Selector for the element that contains the target of a proposal that cannot be drawn */
	element?: string;
	/** Number of the image that a proposal would replace */
	image?: number;
	/** Comments are highlighted without an underline */
	isComment?: boolean;
};
export type FrameMode = "read" | "edit" | "pick";
export type ToFrame =
	| {
			type: "hikidashi:state";
			mode: FrameMode;
			/** Edits become proposals. The frame locks an edited element when the user leaves it */
			suggesting: boolean;
			/** Whether to highlight what the user typed */
			showEdits: boolean;
			items: FrameItem[];
			active: string | undefined;
	  }
	/**
	 * Replace the contents of elements and make them editable again. saved lists the texts that the
	 * new contents already include
	 */
	| {
			type: "hikidashi:patch";
			patches: Array<{ hk: number; html: string }>;
			saved: Array<{ hk: number; index: number; text: string }>;
	  }
	| { type: "hikidashi:unlock" }
	| { type: "hikidashi:reveal"; id: string }
	| { type: "hikidashi:scroll"; y: number }
	/**
	 * Ask the frame to reply once it has no unsent edits. In suggestion mode, the UI then records what
	 * it has received, except for the elements in skip, which are waiting for a patch
	 */
	| { type: "hikidashi:flush"; skip: number[] | undefined }
	/** Put the caret back after the content was reloaded */
	| { type: "hikidashi:caret"; caret: Caret }
	| { type: "hikidashi:clear-selection" }
	/** The scrollbar on the UI side was moved */
	| { type: "hikidashi:scroll-to"; y: number }
	| { type: "hikidashi:revert"; hk: number; index: number }
	| { type: "hikidashi:image"; target: ImageTarget; url: string };
export type ImageTarget = { image: number } | { hk: number };
/** A position in an element's text. Proposed insertions do not count, and other elements count as 1 */
export type Caret = { hk: number; at: number };
/** Red, green, and blue from 0 to 255 */
export type Rgb = [number, number, number];
/** Position relative to the top left corner of the document */
export type Box = { left: number; top: number; right: number; bottom: number };

/**
 * Messages sent from the frame to the UI. The document's scripts can send the same messages, so the
 * receiver must validate them
 */
export type FromFrame =
	| { type: "hikidashi:ready" }
	| { type: "hikidashi:loaded" }
	/** The colors of the page and its text, sent again whenever they change */
	| { type: "hikidashi:colors"; background: Rgb; ink: Rgb }
	| { type: "hikidashi:open"; key: string; url: string }
	/** items lists what is in the selected range, even if it contains no text to comment on */
	| { type: "hikidashi:selection"; anchor: Anchor | null; box: Box | null; items: string[] }
	| { type: "hikidashi:pick"; key: string; anchor: Anchor }
	| {
			type: "hikidashi:located";
			boxes: Record<string, Box>;
			/** Items whose target is scrolled out of view inside an element of the document */
			hidden: string[];
			contentRight: number;
			max: number;
	  }
	| { type: "hikidashi:select"; id: string | undefined }
	/** max is the furthest position that can be scrolled to */
	| { type: "hikidashi:scrolled"; y: number; max: number }
	/** patches is the number of patch messages applied so far. They change what index refers to */
	| {
			type: "hikidashi:edit";
			key: string;
			hk: number;
			index: number;
			before: string;
			after: string;
			patches: number;
	  }
	/** Text typed while a proposal was being recorded has no place left in the content */
	| { type: "hikidashi:dropped" }
	/** All edits have been sent again after a patch */
	| { type: "hikidashi:patched"; patches: number }
	/**
	 * The user left an element. In suggestion mode, hks lists the elements the user has finished
	 * editing. They cannot be edited further until a reply arrives
	 */
	| { type: "hikidashi:settled"; key: string; hks: number[] }
	/**
	 * The user pressed the key to save. In this and in the other messages that change the document,
	 * key is the one given to the agent
	 */
	| { type: "hikidashi:save-key"; key: string; patches: number }
	| { type: "hikidashi:sidebar-key" }
	/** caret is set only if the user is typing in the frame */
	| { type: "hikidashi:flushed"; caret?: Caret | undefined; isBusy: boolean }
	| { type: "hikidashi:idle" }
	| { type: "hikidashi:uneditable" }
	| { type: "hikidashi:edit-image"; key: string; image: number }
	| {
			type: "hikidashi:drop";
			key: string;
			target: ImageTarget;
			name: string;
			mime: string;
			data: ArrayBuffer;
	  };

/**
 * Code that runs inside the sandboxed frame. It is converted to a string and embedded at the start
 * of the document, so it must not reference anything outside this function.
 */
export function frameAgent(
	locate: (text: string, anchor: QuoteAnchor) => { start: number; end: number } | undefined,
	colors: string[],
	saveKey: string,
	scrollSmoothly: typeof glide,
): void {
	// The document's scripts must not be able to read the key, replace what it is sent through, or
	// tamper with built-in getters/methods used to read trusted user input
	document.currentScript?.remove();
	const host = parent;
	const call = Reflect.apply.bind(Reflect);
	const getterOf = <T, R>(proto: object, name: string): ((target: T) => R) => {
		// oxlint-disable-next-line typescript/unbound-method
		const getter = Object.getOwnPropertyDescriptor(proto, name)?.get;
		return (target) => (getter ? (call(getter, target, []) as R) : (undefined as R));
	};
	const keyOf = getterOf<KeyboardEvent, unknown>(KeyboardEvent.prototype, "key");
	const metaOf = getterOf<KeyboardEvent, unknown>(KeyboardEvent.prototype, "metaKey");
	const ctrlOf = getterOf<KeyboardEvent, unknown>(KeyboardEvent.prototype, "ctrlKey");
	const shiftOf = getterOf<KeyboardEvent, unknown>(KeyboardEvent.prototype, "shiftKey");
	const altOf = getterOf<KeyboardEvent, unknown>(KeyboardEvent.prototype, "altKey");
	const keyComposingOf = getterOf<KeyboardEvent, unknown>(KeyboardEvent.prototype, "isComposing");
	const inputDataOf = getterOf<InputEvent, string | null>(InputEvent.prototype, "data");
	const inputTypeOf = getterOf<InputEvent, string>(InputEvent.prototype, "inputType");
	const inputTransferOf = getterOf<InputEvent, DataTransfer | null>(
		InputEvent.prototype,
		"dataTransfer",
	);
	const transferFilesOf = getterOf<DataTransfer, FileList>(DataTransfer.prototype, "files");
	const transferGetData = Object.getOwnPropertyDescriptor(DataTransfer.prototype, "getData")
		?.value as typeof DataTransfer.prototype.getData;
	const clipboardDataOf = getterOf<ClipboardEvent, DataTransfer | null>(
		ClipboardEvent.prototype,
		"clipboardData",
	);
	const dragDataOf = getterOf<DragEvent, DataTransfer | null>(DragEvent.prototype, "dataTransfer");
	const fileNameOf = getterOf<File, string>(File.prototype, "name");
	const fileTypeOf = getterOf<Blob, string>(Blob.prototype, "type");
	const blobArrayBuffer = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer")
		?.value as typeof Blob.prototype.arrayBuffer;
	const inputValueOf = getterOf<HTMLInputElement, string>(HTMLInputElement.prototype, "value");
	const textDataOf = getterOf<CharacterData, string>(CharacterData.prototype, "data");
	const strSlice = Object.getOwnPropertyDescriptor(String.prototype, "slice")
		?.value as typeof String.prototype.slice;
	const strTrim = Object.getOwnPropertyDescriptor(String.prototype, "trim")
		?.value as typeof String.prototype.trim;
	const strTrimEnd = Object.getOwnPropertyDescriptor(String.prototype, "trimEnd")
		?.value as typeof String.prototype.trimEnd;
	const strReplace = Object.getOwnPropertyDescriptor(String.prototype, "replace")
		?.value as typeof String.prototype.replace;
	const strStartsWith = Object.getOwnPropertyDescriptor(String.prototype, "startsWith")
		?.value as typeof String.prototype.startsWith;
	const isSaveKey = (event: KeyboardEvent): boolean => {
		const key = keyOf(event);
		if (!event.isTrusted || (key !== "s" && key !== "S")) return false;
		return metaOf(event) === true || ctrlOf(event) === true;
	};
	const SKIP = "script,style,noscript,template,textarea,title,[data-hk-ui],ins[data-hk-p]";
	const PICKABLE = "figure,table,img,svg,canvas,iframe,video,pre,blockquote,math";
	let mode: FrameMode = "read";
	let suggesting = false;
	let showEdits = true;
	let items: FrameItem[] = [];
	let active: string | undefined;
	let nodes: Text[] = [];
	let starts: number[] = [];
	let plain = "";
	const found = new Map<string, Range | Element>();
	/** Items in found that are only shown next to the element, because they have no exact place */
	const beside = new Set<string>();
	const post = (message: FromFrame, transfer?: Transferable[]): void => {
		if (transfer && transfer.length > 0) host.postMessage(message, "*", transfer);
		else host.postMessage(message, "*");
	};
	const strip = (value: string): string => value.replace(/\s+/g, "");
	const elementOf = (target: EventTarget | Node | null): Element | null =>
		target instanceof Element ? target : target instanceof Node ? target.parentElement : null;

	const style = document.createElement("style");
	style.dataset["hkUi"] = "";
	style.textContent = `${colors
		.map(
			(c, i) => `
::highlight(hk-${i}) { background-color: rgb(${c} / .16); text-decoration: underline 2px rgb(${c}); }
::highlight(hk-active-${i}) { background-color: rgb(${c} / .36); text-decoration: underline 2px rgb(${c}); }
::highlight(hk-ins-${i}) { text-decoration: underline 2px rgb(${c}); }
::highlight(hk-del-${i}) { text-decoration: line-through 2px rgb(${c}); }
::highlight(hk-comment-${i}) { background-color: rgb(${c} / .16); }
::highlight(hk-active-comment-${i}) { background-color: rgb(${c} / .36); }`,
		)
		.join("")}
/* The UI shows the vertical scrollbar at the right edge of the screen */
html { scrollbar-width: auto !important; scrollbar-color: auto !important; }
html::-webkit-scrollbar { width: 0 !important; height: 10px; }
html::-webkit-scrollbar-thumb { border-radius: 5px; background: rgb(128 128 128 / .5); }
@supports not selector(::-webkit-scrollbar) { html { scrollbar-width: none !important; } }
[data-hk-c], ins[data-hk-p] img { outline: 2px solid rgb(var(--hk-who) / .75) !important; outline-offset: 3px; }
del[data-hk-p], .hk-gone { text-decoration: line-through 2px rgb(var(--hk-who, ${colors[0]})); opacity: .65; }
ins[data-hk-p] { text-decoration: underline; text-decoration-color: rgb(var(--hk-who)); text-decoration-thickness: 2px; background: rgb(var(--hk-who) / .16); }
:is(del, ins)[data-hk-p]:has(> :is(p, h1, h2, h3, h4, h5, h6, ul, ol, table, pre, blockquote, div, figure, section)) { display: block; }
del[data-hk-p], ins[data-hk-p], [data-hk-c] { cursor: pointer; }
[data-hk-p].hk-active { background: rgb(var(--hk-who) / .36); opacity: 1; }
/* Snapping would hold the content back and then make it jump */
[data-hk-gliding], [data-hk-gliding] * { scroll-snap-type: none !important; }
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

	// ---- Index of the displayed text (without whitespace) ----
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
	/** Converts a position in the index back to a text node and an offset within it */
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
		table: "Table",
		img: "Image",
		pre: "Code",
		video: "Video",
		math: "Formula",
	};
	/** The UI translates the first part. It is stored in English so that AIs can read it */
	const labelOf = (element: Element): string => {
		const caption = element.querySelector("figcaption,caption,title");
		const text =
			element.getAttribute("alt") ??
			element.getAttribute("aria-label") ??
			element.getAttribute("title") ??
			caption?.textContent ??
			(element.matches("svg,iframe,canvas") ? "" : element.textContent) ??
			"";
		const name = NAMES[element.localName] ?? "Figure";
		return `${name}: ${text.replace(/\s+/g, " ").trim().slice(0, 80)}`.replace(/: $/, "");
	};
	/** The part after the kind of element. Older comments store the kind in Japanese */
	const captionOf = (label: string): string => /^[^:：]*(?:: |：)(.*)$/s.exec(label)?.[1] ?? "";
	const hasLabel = (element: Element, label: string): boolean =>
		captionOf(labelOf(element)) === captionOf(label);
	const locateElement = (target: { path: string; label: string }): Element | undefined => {
		let exact: Element | null = null;
		try {
			exact = document.body.querySelector(`:scope>${target.path}`);
		} catch {
			// Ignore an invalid selector
		}
		if (exact && hasLabel(exact, target.label)) return exact;
		const tag = /([a-z][\w-]*):nth-of-type\(\d+\)$/.exec(target.path)?.[1];
		const same = [...document.body.getElementsByTagName(tag ?? "none")].filter((e) =>
			hasLabel(e, target.label),
		);
		return same.length === 1 ? same[0] : undefined;
	};

	/** Comments on the whole document are shown next to the title */
	const titleElement = (): Element | undefined => {
		const isShown = (e: Element): boolean =>
			e.getClientRects().length > 0 && !e.closest("[data-hk-ui]");
		return ["h1,h2,h3,h4,h5,h6", "[data-hk]", "[data-hk-box]"]
			.map((selector) => [...document.querySelectorAll(selector)].find(isShown))
			.find((e) => e !== undefined);
	};
	/** Whether the element stays in place while the document scrolls */
	const isPinned = (element: Element): boolean => {
		for (let e: Element | null = element; e; e = e.parentElement)
			if (getComputedStyle(e).position === "fixed") return true;
		return false;
	};
	/** Measures something in the element where it is in the document, even if it is stuck now */
	const measureUnstuck = <T>(element: Element, measure: () => T): T => {
		const changed: Array<[Element, string | null]> = [];
		for (let e: Element | null = element; e; e = e.parentElement) {
			if (!(e instanceof HTMLElement) || getComputedStyle(e).position !== "sticky") continue;
			changed.push([e, e.getAttribute("style")]);
			e.style.setProperty("position", "static", "important");
		}
		const measured = measure();
		for (const [e, style] of changed)
			if (style === null) e.removeAttribute("style");
			else e.setAttribute("style", style);
		return measured;
	};
	const holderOf = (target: Element | Range): Element =>
		target instanceof Element
			? target
			: (elementOf(target.startContainer) ?? document.documentElement);
	/** The elements around it, other than the document itself, that scroll vertically */
	const scrollersOf = (target: Element | Range): Element[] => {
		const scrollers: Element[] = [];
		for (let e = holderOf(target).parentElement; e && e !== document.body; e = e.parentElement)
			if (e.scrollHeight > e.clientHeight && /auto|scroll/.test(getComputedStyle(e).overflowY))
				scrollers.push(e);
		return scrollers;
	};
	const paint = (element: Element, color: number): void => {
		if (element instanceof HTMLElement || element instanceof SVGElement)
			element.style.setProperty("--hk-who", colors[color] ?? "");
	};
	const sampler = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
	let sentColors = "";
	const reportColors = (): void => {
		if (!document.body || !sampler) return;
		// The browser's own background depends on the color scheme of the document
		const canvas = document.createElement("div");
		canvas.dataset["hkUi"] = "";
		canvas.style.cssText = "display: none; background-color: Canvas";
		document.documentElement.append(canvas);
		const base = getComputedStyle(canvas).backgroundColor;
		canvas.remove();
		const [root, body] = [document.documentElement, document.body].map((e) => getComputedStyle(e));
		if (!root || !body) return;
		// Drawing the colors resolves transparency and every color format of CSS
		const draw = (color: string): [number, number, number] => {
			sampler.fillStyle = color;
			sampler.fillRect(0, 0, 1, 1);
			const [r = 0, g = 0, b = 0] = sampler.getImageData(0, 0, 1, 1).data;
			return [r, g, b];
		};
		draw(base);
		let background = draw(root.backgroundColor);
		// A body that is narrower than the page only covers the page if the page has no background
		const isPlain = root.backgroundColor === "rgba(0, 0, 0, 0)" && root.backgroundImage === "none";
		if (isPlain || document.body.getBoundingClientRect().left + scrollX <= 0)
			background = draw(body.backgroundColor);
		const ink = draw(body.color);
		const key = [...background, ...ink].join();
		if (key === sentColors) return;
		sentColors = key;
		post({ type: "hikidashi:colors", background, ink });
	};
	const update = (): void => {
		if (!document.body) return;
		reportColors();
		buildIndex();
		found.clear();
		beside.clear();
		const putBeside = (id: string, element: Element): void => {
			let shown: Element | null = element;
			while (shown && shown.getClientRects().length === 0) shown = shown.parentElement;
			if (!shown || shown === document.documentElement) return;
			found.set(id, shown);
			beside.add(id);
		};
		for (const element of document.querySelectorAll("[data-hk-c]"))
			element.removeAttribute("data-hk-c");
		for (const element of document.querySelectorAll(".hk-active"))
			element.classList.remove("hk-active");
		const sets = new Map<string, Range[]>(
			colors.flatMap((_, i) =>
				["hk-", "hk-active-", "hk-comment-", "hk-active-comment-", "hk-ins-", "hk-del-"].map(
					(name): [string, Range[]] => [`${name}${i}`, []],
				),
			),
		);
		const inside = (element: Element): Range => {
			const range = document.createRange();
			range.selectNodeContents(element);
			return range;
		};
		for (const item of items) {
			const isActive = item.id === active;
			const holder = item.element ? document.querySelector(item.element) : undefined;
			if (holder) putBeside(item.id, holder);
			if (item.anchor?.element || item.image !== undefined) {
				const element = item.anchor?.element
					? locateElement(item.anchor.element)
					: document.querySelector(`[data-hk-img="${item.image}"]`);
				if (!element) continue;
				found.set(item.id, element);
				element.setAttribute("data-hk-c", item.id);
				paint(element, item.color);
			} else if (item.anchor) {
				// The same text can appear elsewhere, so search only the element if it is known
				const within = nodes.flatMap((node, i) => (holder?.contains(node) ? [i] : []));
				const [first, last] = [within[0], within.at(-1)];
				if (holder && first === undefined) continue;
				const base = first === undefined ? 0 : (starts[first] ?? 0);
				const end = last === undefined ? plain.length : (starts[last + 1] ?? plain.length);
				const at = locate(plain.slice(base, end), item.anchor);
				if (!at) continue;
				const from = pointAt(base + at.start, false);
				const to = pointAt(base + at.end, true);
				if (!from || !to) continue;
				const range = document.createRange();
				range.setStart(...from);
				range.setEnd(...to);
				found.set(item.id, range);
				beside.delete(item.id);
				const name = `hk-${isActive ? "active-" : ""}${item.isComment ? "comment-" : ""}`;
				sets.get(`${name}${item.color}`)?.push(range);
			} else if (item.isComment) {
				const title = titleElement();
				if (title) putBeside(item.id, title);
			} else if (!holder) {
				const marks = document.querySelectorAll(`[data-hk-p="${CSS.escape(item.id)}"]`);
				const [first] = marks;
				if (!first) continue;
				found.set(item.id, first);
				for (const mark of marks) {
					paint(mark, item.color);
					mark.classList.toggle("hk-active", isActive);
					// A comment over the mark would repaint its line in the color of the text
					const kind = mark.localName === "del" ? "del" : "ins";
					sets.get(`hk-${kind}-${item.color}`)?.push(inside(mark));
				}
			}
		}
		// What the user typed since the content was loaded is one of the user's own changes too
		for (const entry of new Set(showEdits ? entries.values() : []))
			sets.get("hk-0")?.push(...changedRanges(entry));
		if ("highlights" in CSS) {
			for (const [name, ranges] of sets) {
				const highlight = new Highlight(...ranges);
				if (/^hk-(ins|del)-/.test(name)) highlight.priority = 1;
				CSS.highlights.set(name, highlight);
			}
		}
		report();
	};
	/** Inside a horizontally scrolling container, use the right edge of the visible part */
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
		const hidden: string[] = [];
		for (const [id, target] of found) {
			// For a range that spans several lines, use the top of the first line and the position of the
			// last line
			const [rects, whole] = measureUnstuck(holderOf(target), () => [
				target instanceof Range ? [...target.getClientRects()] : [],
				target.getBoundingClientRect(),
			]);
			const last = rects.at(-1) ?? whole;
			const top = (rects[0] ?? last).top;
			// Do not point at a place that is scrolled out of view inside the document
			const isHidden = scrollersOf(target).some((e) => {
				const view = e.getBoundingClientRect();
				return last.bottom <= view.top || top >= view.bottom;
			});
			if (isHidden) hidden.push(id);
			const isBeside = beside.has(id);
			const y = isBeside && target instanceof Element && isPinned(target) ? 0 : scrollY;
			boxes[id] = {
				left: last.left + scrollX,
				right: last.right + scrollX,
				top: top + y,
				// The element can be taller than the screen, so use only its first line
				bottom: (isBeside ? Math.min(last.bottom, top + 40) : last.bottom) + y,
			};
		}
		let contentRight = 0;
		for (const element of document.body.querySelectorAll(
			"[data-hk],img,svg,iframe,canvas,video,table,pre",
		)) {
			if (element.closest("[data-hk-ui]")) continue;
			contentRight = Math.max(contentRight, visibleRight(element) + scrollX);
		}
		post({ type: "hikidashi:located", boxes, hidden, contentRight, max: maxScroll() });
	};
	let timer = 0;
	const later = (): void => {
		clearTimeout(timer);
		timer = window.setTimeout(update, 250);
	};

	// ---- Selection and comments ----
	/** The items whose target is at least partly in the range */
	const itemsIn = (range: Range): string[] => {
		const covers = (element: Element): boolean => {
			const texts = nodes.filter((node) => element.contains(node) && strip(node.data) !== "");
			const [first, last] = [texts[0], texts.at(-1)];
			if (!first || !last) return range.intersectsNode(element);
			// The source can be indented, and a selection does not include that whitespace
			const start = first.data.search(/\S/);
			const end = last.data.trimEnd().length;
			return range.comparePoint(first, start) >= 0 && range.comparePoint(last, end) <= 0;
		};
		/** Whether any text of the mark is selected, and not just the position in front of it */
		const touches = (mark: Element): boolean => {
			const walker = document.createTreeWalker(mark, NodeFilter.SHOW_TEXT);
			let isEmpty = true;
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				const text = node.nodeValue ?? "";
				if (strip(text) === "") continue;
				isEmpty = false;
				if (!range.intersectsNode(node)) continue;
				const start = node === range.startContainer ? range.startOffset : 0;
				const end = node === range.endContainer ? range.endOffset : text.length;
				if (strip(text.slice(start, end)) !== "") return true;
			}
			return isEmpty && range.intersectsNode(mark);
		};
		return [...found].flatMap(([id, target]) => {
			const marks = [...document.querySelectorAll(`[data-hk-p="${CSS.escape(id)}"]`)];
			const isIn =
				marks.length > 0
					? marks.some(touches)
					: target instanceof Element
						? // An item without an exact place is shown next to a whole element
							covers(target)
						: range.compareBoundaryPoints(Range.END_TO_START, target) < 0 &&
							range.compareBoundaryPoints(Range.START_TO_END, target) > 0;
			return isIn ? [id] : [];
		});
	};
	const readSelection = (): void => {
		const selection = getSelection();
		if (mode !== "read" || !selection || selection.isCollapsed || selection.rangeCount === 0) {
			post({ type: "hikidashi:selection", anchor: null, box: null, items: [] });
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
		const selected = itemsIn(range);
		const hasText = from >= 0 && to > from;
		if (!hasText && selected.length === 0) {
			post({ type: "hikidashi:selection", anchor: null, box: null, items: [] });
			return;
		}
		const rects = range.getClientRects();
		const rect = rects[rects.length - 1] ?? range.getBoundingClientRect();
		const { top } = rects[0] ?? rect;
		post({
			type: "hikidashi:selection",
			anchor: hasText
				? {
						quote: quote.replace(/\s+/g, " ").trim().slice(0, 4000),
						prefix: plain.slice(Math.max(0, from - 32), from),
						suffix: plain.slice(to, to + 32),
					}
				: null,
			items: selected,
			box: {
				left: rect.left + scrollX,
				top: top + scrollY,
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
			if (beside.has(id)) continue;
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

	// ---- Editing ----
	// Makes the whole document editable, then intercepts input and rewrites only the text nodes.
	// The tag structure never changes, so it is always clear which text in the original content was
	// edited.
	const BREAK = "\u2028";
	const EMPTY = "\u200b";
	/**
	 * One text node from the original content. Adding line breaks turns it into several text nodes
	 * with br elements between them
	 */
	type Entry = {
		hk: number;
		index: number;
		before: string;
		parts: Text[];
		/** What sits between the parts: a br for a line break, or a del showing deleted text */
		glue: HTMLElement[];
		value: string;
		/**
		 * Index in the original text of each character in value. Added characters are -1, or -2 once
		 * the UI is recording them as a proposal
		 */
		origin: number[];
		/** The characters of the original text that were left when the recording started */
		kept?: Set<number>;
		sent: string;
	};
	type State = [entry: Entry, value: string, origin: number[]];
	type Snapshot = { values: State[]; caret: [Entry, number] | undefined };
	const entries = new Map<Text, Entry>();
	const undo: Snapshot[] = [];
	const redo: Snapshot[] = [];
	let lastTyped = 0;
	let patchCount = 0;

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
	/**
	 * Compares with the current value and carries over where each remaining character was in the
	 * original
	 */
	const trace = (
		{ value: old, origin }: Pick<Entry, "value" | "origin">,
		value: string,
	): number[] => {
		const room = Math.min(old.length, value.length);
		let head = 0;
		while (head < room && old[head] === value[head]) head++;
		let tail = 0;
		while (tail < room - head && old.at(-1 - tail) === value.at(-1 - tail)) tail++;
		const added = Array.from({ length: value.length - head - tail }, () => -1);
		return [...origin.slice(0, head), ...added, ...origin.slice(origin.length - tail)];
	};
	/** Returns the entry's private in-memory state, without reading DOM text that scripts may alter */
	const stateOf = (entry: Entry): State => [entry, entry.value, entry.origin];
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
		// In suggestion mode, keep deleted text visible with a strikethrough. del cannot be placed
		// inside SVG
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
			// A space at the edge of a line is not displayed as it is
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
		const after = entry.value;
		if (after === entry.sent) return;
		entry.sent = after;
		const { hk, index, before } = entry;
		post({ type: "hikidashi:edit", key: saveKey, hk, index, before, after, patches: patchCount });
	};
	/**
	 * The text turned out not to correspond to the original content, so restore it and make it
	 * uneditable from now on
	 */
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
	/** Ranges of the added text */
	const changedRanges = (entry: Entry): Range[] => {
		const ranges: Range[] = [];
		let offset = 0;
		for (const [i, part] of entry.parts.entries()) {
			const length = lengthOf(part);
			let from = -1;
			for (let at = 0; at <= length; at++) {
				const isAdded = at < length && (entry.origin[offset + at] ?? 0) < 0;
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

	// ---- Notify the UI when the user leaves an element, so that it saves or records the edits ----
	const locked = new Set<HTMLElement>();
	const unlock = (): void => {
		for (const holder of locked) holder.contentEditable = "inherit";
		locked.clear();
	};
	let lastHolder: Element | null | undefined;
	const settle = (): void => {
		if (mode !== "edit" || composing || document.querySelector(".hk-label")) return;
		const caret = document.hasFocus()
			? elementOf(getSelection()?.anchorNode ?? null)?.closest("[data-hk]")
			: undefined;
		if (!suggesting) {
			if (caret !== lastHolder) post({ type: "hikidashi:settled", key: saveKey, hks: [] });
			lastHolder = caret;
			return;
		}
		const hks = new Set<number>();
		for (const entry of new Set(entries.values())) {
			const holder = entry.parts[0]?.parentElement;
			if (!holder || entry.value === entry.before || locked.has(holder)) continue;
			// SVG text is edited in an input field, so ignore the caret position
			const isInside = caret && (holder.contains(caret) || caret.contains(holder));
			if (isInside && holder instanceof HTMLElement) continue;
			hks.add(entry.hk);
			if (!(holder instanceof HTMLElement)) continue;
			holder.contentEditable = "false";
			locked.add(holder);
		}
		if (hks.size > 0) post({ type: "hikidashi:settled", key: saveKey, hks: [...hks] });
	};
	type Span = { entry: Entry; start: number; end: number };
	/**
	 * The original text of an element, and where each of its editable texts is in it. Proposals split
	 * the texts, but do not change these positions
	 */
	const layout = (holder: Element): { spans: Span[]; text: string } => {
		const spans: Span[] = [];
		const glue = new Set<Element>([...entries.values()].flatMap((entry) => entry.glue));
		let text = "";
		const visit = (parent: Element): void => {
			for (const child of parent.childNodes) {
				if (child instanceof Text) {
					const entry = entries.get(child);
					const start = text.length;
					if (!entry) text += child.data;
					else if (entry.parts[0] === child) {
						text += entry.before;
						spans.push({ entry, start, end: text.length });
					}
				} else if (child instanceof Element && !glue.has(child)) {
					if (child.matches("[data-hk-ui], ins[data-hk-p]")) continue;
					if (child.matches("del[data-hk-p]")) visit(child);
					else text += child instanceof HTMLBRElement ? BREAK : "\ufffc";
				}
			}
		};
		visit(holder);
		return { spans, text };
	};
	/** The text that a position is in, at the end of, or closest to */
	const spanAt = (spans: Span[], at: number): Span | undefined => {
		const distance = ({ start, end }: { start: number; end: number }): number =>
			Math.max(start - at, at - end, 0);
		return spans.reduce<Span | undefined>(
			(best, span) => (best && distance(best) <= distance(span) ? best : span),
			undefined,
		);
	};
	const caretIn = (): Caret | undefined => {
		const [entry, position] = caretNow() ?? [];
		const holder = entry?.parts[0]?.parentElement?.closest("[data-hk]");
		if (!holder || position === undefined) return undefined;
		let grown = 0;
		for (const span of layout(holder).spans) {
			if (span.entry === entry) return { hk: entry.hk, at: span.start + grown + position };
			grown += span.entry.value.length - span.entry.before.length;
		}
		return undefined;
	};
	const restoreCaret = ({ hk, at }: Caret): void => {
		const holder = document.querySelector(`[data-hk="${hk}"]`);
		const span = holder && spanAt(layout(holder).spans, at);
		if (!span) return;
		document.body.focus({ preventScroll: true });
		placeCaret(span.entry, Math.max(0, Math.min(at, span.end) - span.start));
	};
	/** Remembers what is being recorded, to tell it apart from what the user types from now on */
	const markRecorded = (skip: number[]): void => {
		const seal = (origin: number[]): number[] => origin.map((at) => (at < 0 ? -2 : at));
		for (const entry of new Set(entries.values())) {
			if (skip.includes(entry.hk)) continue;
			entry.origin = seal(entry.origin);
			entry.kept = new Set(entry.origin);
		}
		for (const step of [...undo, ...redo])
			for (const state of step.values) if (!skip.includes(state[0].hk)) state[2] = seal(state[2]);
	};
	type Run = { a: number; b: number; size: number };
	/** The parts that two texts have in common, in order. Ends with one at the end of both texts */
	const commonRuns = (x: string, y: string): Run[] => {
		const room = Math.min(x.length, y.length);
		let head = 0;
		while (head < room && x[head] === y[head]) head++;
		let tail = 0;
		while (tail < room - head && x.at(-1 - tail) === y.at(-1 - tail)) tail++;
		const runs: Run[] = [];
		const visit = (a: number, aEnd: number, b: number, bEnd: number): void => {
			if ((aEnd - a) * (bEnd - b) > 4_000_000) return;
			// Shorter matches are mostly particles that happen to be the same
			let best: Run = { a, b, size: 3 };
			let row = new Uint32Array(bEnd - b + 1);
			for (let i = a; i < aEnd; i++) {
				const now = new Uint32Array(row.length);
				for (let j = b; j < bEnd; j++) {
					if (x[i] !== y[j]) continue;
					const size = (row[j - b] ?? 0) + 1;
					now[j - b + 1] = size;
					if (size > best.size) best = { a: i - size + 1, b: j - size + 1, size };
				}
				row = now;
			}
			if (best.size === 3) return;
			visit(a, best.a, b, best.b);
			runs.push(best);
			visit(best.a + best.size, aEnd, best.b + best.size, bEnd);
		};
		visit(head, x.length - tail, head, y.length - tail);
		return [
			{ a: 0, b: 0, size: head },
			...runs,
			{ a: x.length - tail, b: y.length - tail, size: tail },
		];
	};
	/** Replaces the contents of an element. Keeps the caret, and what was typed during the recording */
	const patch = (hk: number, html: string): void => {
		const holder = document.querySelector<HTMLElement | SVGElement>(`[data-hk="${hk}"]`);
		if (!holder) return;
		const caret = caretNow();
		/** Typed characters and the caret, which has no text, in order */
		const typed: Array<{ at: number; text: string | undefined }> = [];
		const removed = new Set<number>();
		const old = layout(holder);
		for (const { entry, start } of old.spans) {
			const { value, origin } = entry;
			const left = new Set(origin);
			for (const at of entry.kept ?? positions(entry.before))
				if (at >= 0 && !left.has(at)) removed.add(start + at);
			let next = entry.before.length;
			const places = origin.map(() => 0);
			for (let i = origin.length - 1; i >= 0; i--) {
				const at = origin[i] ?? -1;
				if (at >= 0) next = at;
				places[i] = start + next;
			}
			for (let i = 0; i <= value.length; i++) {
				const at = places[i] ?? start + entry.before.length;
				if (caret?.[0] === entry && caret[1] === i) typed.push({ at, text: undefined });
				if (origin[i] === -1) typed.push({ at, text: value[i] });
			}
		}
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
		const { spans, text: next } = layout(holder);
		// Another version can have changed the text. What is typed in a changed part goes to its end
		const isChanged = old.text !== next;
		if (isChanged) {
			const runs = commonRuns(old.text, next);
			for (const t of typed) {
				const run = runs.find((r) => t.at <= r.a + r.size);
				if (run) t.at = Math.max(run.b, t.at - run.a + run.b);
			}
			// Text that both sides deleted has no place left
			const kept = [...removed].flatMap((at) => {
				const run = runs.find((r) => r.a <= at && at < r.a + r.size);
				return run ? [at - run.a + run.b] : [];
			});
			removed.clear();
			for (const at of kept) removed.add(at);
		}
		if (spans.length === 0 && typed.some((t) => t.text !== undefined))
			post({ type: "hikidashi:dropped" });
		const placed = typed.map((t) => ({ ...t, span: spanAt(spans, t.at) }));
		for (const span of spans) {
			const { entry, start, end } = span;
			const mine = placed.filter((t) => t.span === span);
			let value = "";
			const origin: number[] = [];
			let position: number | undefined;
			for (let at = start; at <= end; at++) {
				// What was typed outside this text goes to the closer end
				for (const t of mine) {
					if (Math.max(start, Math.min(t.at, end)) !== at) continue;
					if (t.text === undefined) position = value.length;
					else {
						value += t.text;
						origin.push(-1);
					}
				}
				if (at === end || removed.has(at)) continue;
				value += entry.before[at - start] ?? "";
				origin.push(at - start);
			}
			if (value !== entry.before) write(entry, value, origin);
			if (position !== undefined) placeCaret(entry, position);
		}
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
	/** Right next to struck-through text, skips over it and deletes the next character */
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
	/**
	 * Deletes the text in the range and inserts text. Does nothing if the range includes text that
	 * cannot be edited
	 */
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
	/** Whether the event is in an input field, where the browser handles it */
	const isOwnField = (event: Event): boolean =>
		mode !== "edit" ||
		elementOf(event.target)?.closest("input,textarea,select,[data-hk-ui]") != null;
	// The document's scripts can only create untrusted events
	const onBeforeInput = (event: InputEvent): void => {
		if (isOwnField(event) || !event.isTrusted) return;
		event.stopImmediatePropagation();
		const inputType = inputTypeOf(event) ?? "";
		// Leave IME composition to the browser and track only the trusted composition text
		if (inputType === "insertCompositionText" || inputType === "insertFromComposition") {
			if (composing) composing.inserted = inputDataOf(event) ?? "";
			return;
		}
		if (inputType === "deleteCompositionText") {
			if (composing) composing.inserted = "";
			return;
		}
		event.preventDefault();
		const [range] = event.getTargetRanges();
		if (!range) return;
		if (/^delete.*(Backward|Forward)$/.test(inputType)) {
			if (deleteAcross(inputType.endsWith("Forward"))) return;
		}
		if (inputType === "insertParagraph" || inputType === "insertLineBreak") {
			replaceRange(range, BREAK);
		} else if (call(strStartsWith, inputType, ["delete"])) replaceRange(range, "");
		else if (call(strStartsWith, inputType, ["insert"])) {
			const transfer = inputTransferOf(event);
			const text =
				inputDataOf(event) ??
				(transfer ? call(transferGetData, transfer, ["text/plain"]) : "") ??
				"";
			if (text !== "") {
				const trimmed = call(strTrimEnd, text, []);
				const normalized = call(strReplace, trimmed, [/\r?\n/g, BREAK]);
				replaceRange(range, normalized || text);
			}
		}
	};
	/**
	 * Replacing the text during IME composition would end it, and an input field that is open over a
	 * label belongs to the text below it, so this waits until they are finished
	 */
	const delayed: Array<() => void> = [];
	const afterComposing = (run: () => void): void => {
		if (composing || document.querySelector(".hk-label")) delayed.push(run);
		else run();
	};
	let composing:
		| {
				node: Text | undefined;
				text: string;
				entry: Entry | undefined;
				at: number;
				inserted: string;
		  }
		| undefined;
	const onCompositionStart = (event: CompositionEvent): void => {
		if (isOwnField(event) || !event.isTrusted) return;
		event.stopImmediatePropagation();
		const selection = getSelection();
		if (selection && !selection.isCollapsed) replaceRange(selection.getRangeAt(0), "");
		const node = selection?.anchorNode instanceof Text ? selection.anchorNode : undefined;
		const entry = node && entries.get(node);
		const at = entry && node ? positionIn(entry, node, selection?.anchorOffset ?? 0) : 0;
		if (entry) undo.push({ values: [stateOf(entry)], caret: caretNow() });
		redo.length = 0;
		composing = { node, text: node ? textDataOf(node) : "", entry, at, inserted: "" };
	};
	const onCompositionEnd = (event: CompositionEvent): void => {
		// Chrome sends this one as an untrusted event
		if (isOwnField(event) || !composing) return;
		event.stopImmediatePropagation();
		const { node, text, entry, at, inserted } = composing;
		composing = undefined;
		setTimeout(() => {
			if (entry) {
				const value =
					call(strSlice, entry.value, [0, at]) + inserted + call(strSlice, entry.value, [at]);
				const origin = [
					...entry.origin.slice(0, at),
					...Array.from({ length: inserted.length }, () => -1),
					...entry.origin.slice(at),
				];
				write(entry, value, origin);
				placeCaret(entry, at + inserted.length);
				send(entry);
			} else {
				if (node) node.data = text ?? "";
				post({ type: "hikidashi:uneditable" });
			}
			for (const run of delayed.splice(0)) run();
			later();
		}, 0);
	};
	/** Key that toggles the left panel. Makes it work while focus is inside the frame */
	const onSidebarKey = (event: KeyboardEvent): void => {
		const isMac = navigator.platform.startsWith("Mac");
		if (!(isMac ? metaOf(event) : ctrlOf(event)) || shiftOf(event) || altOf(event)) return;
		const key = keyOf(event);
		if (typeof key !== "string" || key.toLowerCase() !== "b") return;
		event.preventDefault();
		event.stopImmediatePropagation();
		post({ type: "hikidashi:sidebar-key" });
	};
	const onKeyDown = (event: KeyboardEvent): void => {
		if (isOwnField(event) || !event.isTrusted) return;
		// Keep typed characters from triggering the document's own shortcuts
		event.stopImmediatePropagation();
		if (isSaveKey(event) && !keyComposingOf(event)) {
			event.preventDefault();
			post({ type: "hikidashi:save-key", key: saveKey, patches: patchCount });
			return;
		}
		if (!(metaOf(event) || ctrlOf(event)) || keyComposingOf(event)) return;
		const rawKey = keyOf(event);
		const key = typeof rawKey === "string" ? rawKey.toLowerCase() : "";
		if (key === "z" || key === "y") {
			event.preventDefault();
			if (key === "y" || shiftOf(event)) travel(redo, undo);
			else travel(undo, redo);
		}
	};
	/** SVG text cannot be edited in place, so an input field is placed over it */
	const editLabel = (label: SVGElement): void => {
		const node = [...label.childNodes].find((n) => n instanceof Text && entries.has(n));
		const entry = node instanceof Text ? entries.get(node) : undefined;
		if (!entry) {
			post({ type: "hikidashi:uneditable" });
			return;
		}
		const box = label.getBoundingClientRect();
		const field = document.createElement("input");
		const started = entry.value;
		const startedTrimmed = call(strTrim, started, []);
		const startedAt = stateOf(entry);
		field.className = "hk-label";
		field.dataset["hkUi"] = "";
		field.value = startedTrimmed;
		field.style.cssText = `left:${box.left + scrollX - 6}px;top:${box.top + scrollY - 4}px;width:${box.width + 32}px;font:${Math.max(12, box.height * 0.7)}px sans-serif`;
		document.documentElement.append(field);
		field.focus();
		// The document's scripts can change the field, but only the user can cause trusted events
		let typed = startedTrimmed;
		field.addEventListener("input", (event) => {
			if (!event.isTrusted) return;
			typed = inputValueOf(field);
			write(entry, typed);
		});
		field.addEventListener("keydown", (event) => {
			event.stopPropagation();
			if (keyComposingOf(event) || !event.isTrusted) return;
			const key = keyOf(event);
			if (key === "Escape") typed = startedTrimmed;
			const isSave = isSaveKey(event);
			if (isSave) event.preventDefault();
			// Leaving the field sends its text
			if (key === "Escape" || key === "Enter" || isSave) field.blur();
			if (isSave) post({ type: "hikidashi:save-key", key: saveKey, patches: patchCount });
		});
		field.addEventListener("blur", () => {
			const value = typed === startedTrimmed ? started : typed;
			if (value !== started) undo.push({ values: [startedAt], caret: undefined });
			write(entry, value);
			send(entry);
			field.remove();
			for (const run of delayed.splice(0)) run();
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
		let file: File | undefined;
		let mime = "";
		if (files) {
			for (let i = 0; i < files.length; i++) {
				const candidate = files[i];
				if (!candidate) continue;
				const candidateMime = fileTypeOf(candidate) ?? "";
				if (call(strStartsWith, candidateMime, ["image/"])) {
					file = candidate;
					mime = candidateMime;
					break;
				}
			}
		}
		const target = imageTarget(element);
		if (!file) return;
		if (!target) {
			post({ type: "hikidashi:uneditable" });
			return;
		}
		const name = fileNameOf(file) ?? "";
		const data = await call(blobArrayBuffer, file, []);
		post({ type: "hikidashi:drop", key: saveKey, target, name, mime, data }, [data]);
	};

	addEventListener(
		"click",
		(event) => {
			const element = elementOf(event.target);
			if (element?.closest("[data-hk-ui]")) return;
			if (mode === "pick") {
				if (!event.isTrusted) return;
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
				post({ type: "hikidashi:pick", key: saveKey, anchor });
				return;
			}
			if (mode === "edit") {
				if (!event.isTrusted) return;
				event.preventDefault();
				event.stopPropagation();
				const marked = element?.closest<HTMLElement>("[data-hk-p]")?.dataset["hkP"];
				post({ type: "hikidashi:select", id: marked });
				if (marked) return;
				lastPoint = element;
				const image = element?.closest<HTMLElement>("img[data-hk-img]")?.dataset["hkImg"];
				if (image !== undefined) {
					post({ type: "hikidashi:edit-image", key: saveKey, image: Number(image) });
					return;
				}
				const label = element?.closest<SVGElement>("svg [data-hk]");
				if (label) editLabel(label);
				return;
			}
			const link = element?.closest("a[href]");
			if (link && !event.defaultPrevented) {
				const href = link.getAttribute("href") ?? "";
				if (!call(strStartsWith, href, ["#"])) {
					event.preventDefault();
					if (event.isTrusted) post({ type: "hikidashi:open", key: saveKey, url: href });
				}
				return;
			}
			if (getSelection()?.isCollapsed !== false) {
				post({ type: "hikidashi:select", id: itemAt(event) });
			}
		},
		// When editing or picking, handle the event before the document's scripts do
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
		// While Command is held, the browser reports the release of that key only, as after ⌘A
		if (event.shiftKey || ["Shift", "Meta", "Control"].includes(event.key)) readSelection();
	});
	addEventListener("dragover", (event) => {
		if (mode === "edit") event.preventDefault();
	});
	addEventListener("drop", (event) => {
		// In every mode, keep a dropped image file from opening inside the frame
		event.preventDefault();
		if (mode === "edit" && event.isTrusted) {
			const transfer = dragDataOf(event);
			void takeImage(transfer ? transferFilesOf(transfer) : undefined, elementOf(event.target));
		}
	});
	addEventListener("paste", (event) => {
		const clipboard = clipboardDataOf(event);
		const files = clipboard ? transferFilesOf(clipboard) : undefined;
		if (mode !== "edit" || !event.isTrusted || !files?.length) return;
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
	let isInside = false;
	const onScroll = (event: Event): void => {
		isInside ||= event.target !== document;
		if (ticking) return;
		ticking = true;
		requestAnimationFrame(() => {
			ticking = false;
			if (isInside && found.size > 0) report();
			isInside = false;
			post({ type: "hikidashi:scrolled", y: scrollY, max: maxScroll() });
			if (getSelection()?.isCollapsed === false) readSelection();
		});
	};
	// Elements that scroll inside the document do not pass the event on, so capture it
	addEventListener("scroll", onScroll, true);
	addEventListener("wheel", () => (scrolled = true), { passive: true });
	addEventListener("resize", later);
	addEventListener("load", later);

	let target = 0;
	const restoreScroll = (): void => {
		if (!scrolled && target > 0) scrollTo({ top: target, behavior: "instant" });
	};
	let stopGliding = (): void => {};
	/** Scrolls smoothly to where jump scrolls the elements to */
	const glideTo = (scrollers: Element[], jump: () => void): void => {
		stopGliding();
		const root = document.documentElement;
		const from = scrollers.map((scroller) => scroller.scrollTop);
		jump();
		const moves = scrollers.map((scroller) => {
			const top = scroller.scrollTop;
			return { scroller, goal: () => top };
		});
		root.dataset["hkGliding"] = "";
		for (const [i, scroller] of scrollers.entries())
			scroller.scrollTo({ top: from[i] ?? 0, behavior: "instant" });
		stopGliding = scrollSmoothly(moves, window, () => delete root.dataset["hkGliding"]);
	};
	addEventListener("message", (event: MessageEvent<ToFrame>) => {
		if (event.source !== host) return;
		const message = event.data;
		if (message.type === "hikidashi:state") {
			const isSwitched = mode !== message.mode;
			({ mode, suggesting, showEdits, items, active } = message);
			document.documentElement.dataset["hkMode"] = mode;
			setEditable(mode === "edit");
			if (mode !== "pick") picker.remove();
			if (isSwitched) readSelection();
			update();
		} else if (message.type === "hikidashi:reveal") {
			const element = found.get(message.id);
			if (!element) return;
			const page = document.scrollingElement ?? document.documentElement;
			if (element instanceof Element && beside.has(message.id) && isPinned(element)) {
				glideTo([page], () => scrollTo({ top: 0, behavior: "instant" }));
				return;
			}
			const measure = (): DOMRect =>
				measureUnstuck(holderOf(element), () => element.getBoundingClientRect());
			const inner = scrollersOf(element);
			glideTo([...inner, page], () => {
				for (const scroller of inner) {
					const { top, height } = measure();
					const view = scroller.getBoundingClientRect();
					const by = top - view.top - Math.max(0, (view.height - height) / 3);
					scroller.scrollBy({ top: by, behavior: "instant" });
				}
				const box = measure();
				scrollTo({
					top: scrollY + box.top - Math.max(80, (innerHeight - box.height) / 3),
					behavior: "instant",
				});
			});
		} else if (message.type === "hikidashi:scroll") {
			target = message.y;
			restoreScroll();
			addEventListener("load", restoreScroll);
		} else if (message.type === "hikidashi:scroll-to") {
			scrolled = true;
			stopGliding();
			scrollTo({ top: message.y, behavior: "instant" });
		} else if (message.type === "hikidashi:revert") {
			for (const entry of new Set(entries.values())) {
				if (entry.hk === message.hk && entry.index === message.index) release(entry);
			}
		} else if (message.type === "hikidashi:patch") {
			afterComposing(() => {
				patchCount++;
				const all = new Set(entries.values());
				for (const { hk, index, text } of message.saved) {
					const entry = [...all].find((e) => e.hk === hk && e.index === index);
					if (!entry) continue;
					const { value } = entry;
					entry.before = text;
					entry.origin = trace({ value: text, origin: positions(text) }, value);
				}
				for (const { hk, html } of message.patches) patch(hk, html);
				// The UI ignored what was sent before it knew that the patch was applied. Leaves out text
				// that only the document's scripts changed
				for (const entry of new Set(entries.values())) {
					entry.sent = entry.before;
					if (entry.value !== entry.before) send(entry);
				}
				post({ type: "hikidashi:patched", patches: patchCount });
				update();
				settle();
			});
		} else if (message.type === "hikidashi:unlock") {
			unlock();
		} else if (message.type === "hikidashi:caret") {
			restoreCaret(message.caret);
		} else if (message.type === "hikidashi:flush") {
			if (suggesting && message.skip && delayed.length === 0) markRecorded(message.skip);
			const isBusy = composing !== undefined || document.querySelector(".hk-label") !== null;
			if (isBusy) delayed.push(() => post({ type: "hikidashi:idle" }));
			const caret = mode === "edit" && document.hasFocus() ? caretIn() : undefined;
			post({ type: "hikidashi:flushed", caret, isBusy });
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
			else {
				let last: Element | null = holder;
				while (last?.nextElementSibling?.matches("[data-hk-new]")) last = last.nextElementSibling;
				image.dataset["hkNew"] = "";
				last?.after(image);
			}
		}
	});
	const start = (): void => {
		new MutationObserver((records) => {
			const isOwn = records.every((r) => elementOf(r.target)?.closest("[data-hk-ui]"));
			if (!isOwn) later();
		}).observe(document.body, { childList: true, characterData: true, subtree: true });
		// Handles cases where only the height changes, such as when a collapsible section is opened
		new ResizeObserver(later).observe(document.body);
		// The document can have its own button that switches between light and dark
		const themed = new MutationObserver(reportColors);
		for (const element of [document.documentElement, document.body]) {
			themed.observe(element, { attributeFilter: ["class", "style", "data-theme"] });
			element.addEventListener("transitionend", (event) => {
				if (event.target === element) reportColors();
			});
		}
		matchMedia("(prefers-color-scheme: dark)").addEventListener("change", reportColors);
		reportColors();
		post({ type: "hikidashi:loaded" });
	};
	if (document.readyState === "loading") addEventListener("DOMContentLoaded", start);
	else start();
}
