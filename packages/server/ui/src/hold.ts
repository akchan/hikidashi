import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/** 目の前に出たものを見て、押すかどうかを決めるのに要る時間 */
const DELAY = 500;
/** これより動いたら、別の場所に出たものとして扱う */
const MOVED = 8;

/**
 * 資料のスクリプトは、カードを出す場所と時機を選べる。別のところを押そうとした瞬間に
 * ボタンを差し込まれても反応しないように、同じ場所に少しの間とどまったものだけを使えるようにする。
 */
export function useSteady(target: RefObject<HTMLElement | null>): {
	steady: boolean;
	/** 今の位置で調べ直す。描画を待たないので、押されたときの判定に使う */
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

/** 呼んでから少しの間だけ held になる */
export function useHold(): { held: boolean; isHeld: () => boolean; hold: () => void } {
	const [held, setHeld] = useState(false);
	const until = useRef(0);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	return {
		held,
		isHeld: () => performance.now() < until.current,
		hold: () => {
			until.current = performance.now() + DELAY;
			setHeld(true);
			clearTimeout(timer.current);
			timer.current = setTimeout(() => setHeld(false), DELAY);
		},
	};
}
