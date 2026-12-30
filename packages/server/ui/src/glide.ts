export type Glide = {
	scroller: Element;
	/**
	 * Where to scroll to. Asked on every frame, because the height of content that has not been drawn
	 * yet is only an estimate
	 */
	goal: () => number;
};

/**
 * Scrolls smoothly, fast at first and slowing down toward the goal. Stops when the user scrolls,
 * clicks, or types within the input target. Returns a function that stops it.
 *
 * It is also converted to a string and embedded in the frame, so it must not reference anything
 * outside this function.
 */
export function glide(moves: Glide[], input: EventTarget, onEnd?: () => void): () => void {
	const DURATION = 600;
	const easeOutQuint = (t: number): number => 1 - (1 - t) ** 5;
	const INPUTS = ["wheel", "touchstart", "pointerdown", "keydown"];
	// The browser rounds the position, so keep the exact one here
	const tracks = moves.map(({ scroller, goal }) => {
		const y = scroller.scrollTop;
		return { scroller, goal, y, seen: y };
	});
	let frame = 0;
	let started: number | undefined;
	let eased = 0;
	let isOver = false;
	const stop = (): void => {
		if (isOver) return;
		isOver = true;
		cancelAnimationFrame(frame);
		for (const type of INPUTS) input.removeEventListener(type, stop, true);
		onEnd?.();
	};
	const tick = (now: number): void => {
		started ??= now;
		const next = easeOutQuint(Math.min(1, (now - started) / DURATION));
		// The share of the remaining distance, so that a goal that moves does not make it jump
		const share = (next - eased) / (1 - eased);
		eased = next;
		let isThere = true;
		for (const track of tracks) {
			const { scroller } = track;
			const goal = track.goal();
			// The editor shifts the position when the content above turns out taller or shorter
			track.y += scroller.scrollTop - track.seen;
			track.y += (goal - track.y) * share;
			// The last fraction of a pixel cannot be seen
			if (Math.abs(goal - track.y) < 0.5) track.y = goal;
			else isThere = false;
			scroller.scrollTo({ top: track.y, behavior: "instant" });
			track.seen = scroller.scrollTop;
		}
		if (isThere) stop();
		else frame = requestAnimationFrame(tick);
	};
	for (const type of INPUTS) input.addEventListener(type, stop, { capture: true, passive: true });
	frame = requestAnimationFrame(tick);
	return stop;
}
