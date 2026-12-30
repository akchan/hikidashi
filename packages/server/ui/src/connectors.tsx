import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Listed } from "./comment-panel.tsx";
import { authorOf } from "./notes.tsx";
import { useColor, whoStyle } from "./people.ts";
import type { Placement } from "./viewer.tsx";

/** Width of the curve at the end of a line, which has to fit next to the list */
const BEND = 96;
/** How long everything has to stay still before the lines are no longer updated */
const STILL = 300;

const clamp = (value: number, min: number, max: number): number =>
	Math.max(min, Math.min(value, max));

/**
 * Curves from the comments and proposals in the list to their targets in the content. Each runs
 * below the line of text first, so as not to cover the text. Draws only those with both ends in view
 */
export function Connectors({
	listed,
	placement: { boxes, hidden },
	active,
}: {
	listed: Listed[];
	placement: Placement;
	active: string | undefined;
}) {
	const svg = useRef<SVGSVGElement>(null);
	const [hovered, setHovered] = useState<string>();
	const lines = listed.filter(({ note }) => note.id in boxes && !hidden?.includes(note.id));

	/** Updates the lines, and returns a value that changes when any of them has moved */
	const draw = (): string => {
		const main = svg.current?.closest("main");
		const view = main?.querySelector("[data-scroller]")?.getBoundingClientRect();
		const layer = main?.querySelector("[data-notes]")?.getBoundingClientRect();
		const list = main?.querySelector("[data-list]");
		if (!svg.current || !main || !view || !layer || !list) return "";
		const origin = main.getBoundingClientRect();
		const listView = list.getBoundingClientRect();
		const items = new Map(
			[...list.querySelectorAll<HTMLElement>("[data-note]")].map((e) => [e.dataset["note"], e]),
		);
		const paths: string[] = [];
		for (const line of svg.current.querySelectorAll<SVGGElement>("[data-line]")) {
			const id = line.dataset["line"] ?? "";
			const box = boxes[id];
			const item = items.get(id);
			const row = item?.getBoundingClientRect();
			const stamp = item?.querySelector("[data-stamp]")?.getBoundingClientRect();
			let path = "";
			if (
				box &&
				row &&
				stamp &&
				layer.top + box.bottom > view.top &&
				layer.top + box.top < view.bottom &&
				row.bottom > listView.top &&
				row.top < listView.bottom
			) {
				const endX = stamp.left - 3 - origin.left;
				const endY =
					clamp((stamp.top + stamp.bottom) / 2, listView.top, listView.bottom) - origin.top;
				const isWhole = line.dataset["whole"] !== undefined;
				const right = view.right - 6 - origin.left;
				const startX = isWhole
					? endX - BEND
					: clamp(layer.left + box.right - origin.left, view.left - origin.left, right);
				const startY = clamp(layer.top + box.bottom, view.top, view.bottom) - origin.top;
				const bendX = Math.max(startX, endX - BEND);
				const middle = (bendX + endX) / 2;
				path = `M${startX} ${startY}H${bendX}C${middle} ${startY} ${middle} ${endY} ${endX} ${endY}`;
				const dot = line.querySelector("circle");
				dot?.setAttribute("cx", String(startX));
				dot?.setAttribute("cy", String(startY));
			}
			line.style.display = path ? "" : "none";
			line.querySelector("path")?.setAttribute("d", path);
			paths.push(path);
		}
		return paths.join();
	};
	const latest = useRef(draw);
	const follow = useRef<() => void>(undefined);
	useLayoutEffect(() => {
		latest.current = draw;
		draw();
		follow.current?.();
	});

	useEffect(() => {
		const main = svg.current?.closest("main");
		const list = main?.querySelector("[data-list]");
		if (!main || !list) return undefined;
		let frame = 0;
		let last = "";
		let since = 0;
		const watch = (now: number): void => {
			const drawn = latest.current();
			if (drawn !== last) [last, since] = [drawn, now];
			frame = now - since < STILL ? requestAnimationFrame(watch) : 0;
		};
		// The position of a document in the frame arrives a little later than the scroll event
		const start = (): void => {
			since = performance.now();
			if (frame === 0) frame = requestAnimationFrame(watch);
		};
		follow.current = start;
		const sizes = new ResizeObserver(start);
		const observe = (): void => {
			sizes.disconnect();
			for (const element of [main, list, ...list.querySelectorAll("[data-note]")])
				sizes.observe(element);
		};
		const changes = new MutationObserver(observe);
		changes.observe(list, { childList: true, subtree: true });
		observe();
		const onHover = (event: Event): void => {
			const item = event.target instanceof Element && event.target.closest("[data-note]");
			setHovered(item instanceof HTMLElement ? item.dataset["note"] : undefined);
		};
		const onLeave = (): void => setHovered(undefined);
		main.addEventListener("scroll", start, true);
		list.addEventListener("pointerover", onHover);
		list.addEventListener("pointerleave", onLeave);
		return () => {
			cancelAnimationFrame(frame);
			follow.current = undefined;
			sizes.disconnect();
			changes.disconnect();
			main.removeEventListener("scroll", start, true);
			list.removeEventListener("pointerover", onHover);
			list.removeEventListener("pointerleave", onLeave);
		};
	}, []);

	return (
		<svg
			ref={svg}
			aria-hidden="true"
			data-testid="connectors"
			// On a narrow screen the list covers the content
			className="pointer-events-none absolute inset-0 z-5 size-full narrow:hidden"
		>
			{lines.map((item) => (
				<Line
					key={item.note.id}
					item={item}
					isStrong={item.note.id === active || item.note.id === hovered}
				/>
			))}
		</svg>
	);
}

function Line({ item: { note, quote }, isStrong }: { item: Listed; isStrong: boolean }) {
	const { name, mine } = authorOf(note);
	return (
		<g
			data-line={note.id}
			data-whole={quote === undefined ? "" : undefined}
			style={whoStyle(useColor(name, mine))}
			className={`transition-opacity ${isStrong ? "" : "opacity-35"}`}
		>
			<path
				fill="none"
				stroke="rgb(var(--who))"
				strokeWidth={isStrong ? 2 : 1.25}
				strokeLinecap="round"
			/>
			<circle r={isStrong ? 3 : 2} fill="rgb(var(--who))" />
		</g>
	);
}
