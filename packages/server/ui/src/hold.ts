import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/**
 * Time a person needs to look at something that has just appeared and decide whether to press it
 */
const DELAY = 500;
/** Anything that moves farther than this is treated as having appeared in a new place */
const MOVED = 8;

/**
 * A document's scripts can choose where and when a card appears. They could insert a button just as
 * the user is about to press something else, so a button becomes usable only after staying in the
 * same place for a moment.
 */
export function useSteady(target: RefObject<HTMLElement | null>): {
	steady: boolean;
	/**
	 * Checks again using the current position. It does not wait for a render, so use it to decide
	 * whether to accept a press
	 */
	isSteady: () => boolean;
} {
	const [steady, setSteady] = useState(false);
	const last = useRef({ x: Number.NaN, y: Number.NaN, since: 0 });
	const isSteady = useCallback((): boolean => {
		const box = target.current?.getBoundingClientRect();
		if (!box) return false;
		const now = performance.now();
		const { x, y, since } = last.current;
		if (Math.hypot(box.x - x, box.y - y) <= MOVED) return now - since >= DELAY;
		last.current = { x: box.x, y: box.y, since: now };
		return false;
	}, [target]);
	useEffect(() => {
		let timer = 0;
		const watch = (): void => {
			setSteady(isSteady());
			timer = requestAnimationFrame(watch);
		};
		watch();
		return () => cancelAnimationFrame(timer);
	}, [isSteady]);
	return { steady, isSteady };
}
