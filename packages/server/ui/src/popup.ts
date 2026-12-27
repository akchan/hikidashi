import { useLayoutEffect, useState, type CSSProperties, type RefObject } from "react";

const GAP = 8;
/** Height at the top of the content that the buttons at the top right cover */
const COVERED = 60;
/** A popup is never made lower than this */
const LEAST = 160;
/** How long the content has to stay still before it counts as having stopped scrolling */
const STILL = 150;

export type PopupTarget = {
	top: number;
	bottom: number;
	/** The part of the target to use instead if there is no room above or below all of it */
	near?: { top: number; bottom: number } | undefined;
};

/** The end of a selected range, which can be taller than the window */
export const lastLine = ({ top, bottom }: { top: number; bottom: number }) => ({
	top: Math.max(top, bottom - 24),
	bottom,
});

/**
 * Places a card or a row of buttons below its target, or above it if there is no room below. If
 * neither side has enough room, scrolls the content. The target is given in the coordinates of the
 * offset parent, and the visible area is the closest ancestor with data-scroller
 */
export function usePopup(
	popup: RefObject<HTMLElement | null>,
	{ top, bottom, near }: PopupTarget,
): CSSProperties {
	const [isAbove, setAbove] = useState(false);
	/** Whether the popup is placed next to near instead */
	const [isNear, setNear] = useState(false);
	const [nearTop, nearBottom] = [near?.top ?? top, near?.bottom ?? bottom];
	useLayoutEffect(() => {
		const element = popup.current;
		const parent = element?.offsetParent;
		const scroller = element?.closest("[data-scroller]");
		if (!element || !parent || !scroller) return undefined;
		let side: "above" | "below" | undefined;
		let useNear = false;
		const measure = () => {
			const view = scroller.getBoundingClientRect();
			const origin = parent.getBoundingClientRect().top;
			const [start, end] = useNear
				? [origin + nearTop, origin + nearBottom]
				: [origin + top, origin + bottom];
			/** Scrolling down farther than this would hide the start of the popup */
			const most = end + GAP - view.top - COVERED;
			/** How far the content can still be scrolled down. The gap below the popup is not part of it */
			const rest = GAP + scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
			const height = element.offsetHeight;
			/** How far the popup would stick out of the visible area on each side */
			const below = end + GAP + height + GAP - view.bottom;
			const above = view.top + COVERED + GAP + height - start;
			return {
				origin,
				isVisible: end > view.top && start < view.bottom,
				below,
				above,
				most,
				rest,
				/** The height that fits on each side after scrolling as far as possible */
				roomBelow: height - below + Math.max(0, Math.min(rest, most)),
				roomAbove: height - above + Math.min(scroller.scrollTop, Math.max(0, view.bottom - start)),
			};
		};
		const decide = (): void => {
			// Measure the popup at its full height
			element.style.maxHeight = "";
			useNear = false;
			const all = measure();
			useNear = Math.max(all.roomBelow, all.roomAbove) < Math.min(LEAST, element.offsetHeight);
			setNear(useNear);
			const { below, above, rest, most, roomBelow, roomAbove } = measure();
			const height = element.offsetHeight;
			const isBelowBetter = below <= 0 || (above > 0 && (below <= rest || below <= above));
			const [first, second] = isBelowBetter ? [roomBelow, roomAbove] : [roomAbove, roomBelow];
			// If it does not fit on the better side, it has to scroll, so take the side with more room
			const isBelow = height > first && second > first ? !isBelowBetter : isBelowBetter;
			side = isBelow ? "below" : "above";
			const room = Math.max(LEAST, isBelow ? roomBelow : roomAbove);
			if (height > room) element.style.maxHeight = `${room}px`;
			setAbove(side === "above");
			if (side === "below" && below > 0) scroller.scrollBy({ top: Math.min(below, most) });
			if (side === "above" && above > 0) scroller.scrollBy({ top: -above });
		};

		// Opening a card from the list also scrolls to its target, so decide again once that is over
		let frame = 0;
		let last = Number.NaN;
		let since = 0;
		const watch = (): void => {
			const { origin, isVisible } = measure();
			const now = performance.now();
			if (origin !== last) [last, since] = [origin, now];
			if (isVisible && now - since >= STILL) decide();
			else frame = requestAnimationFrame(watch);
		};
		if (measure().isVisible) decide();
		watch();

		// While the user is typing, do not move a card that has grown to the other side
		let viewHeight = scroller.clientHeight;
		const observer = new ResizeObserver(() => {
			const isResized = scroller.clientHeight !== viewHeight;
			viewHeight = scroller.clientHeight;
			const { isVisible, below, rest } = measure();
			if (!isVisible || side === undefined) return;
			if (isResized) decide();
			else if (side === "below" && below > 0 && below <= rest) scroller.scrollBy({ top: below });
			else if (side === "above" || below > 0) decide();
		});
		observer.observe(element);
		observer.observe(scroller);
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
		};
	}, [popup, top, bottom, nearTop, nearBottom]);
	const [start, end] = isNear ? [nearTop, nearBottom] : [top, bottom];
	return isAbove ? { top: start - GAP, transform: "translateY(-100%)" } : { top: end + GAP };
}
