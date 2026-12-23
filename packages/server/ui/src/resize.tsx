import { useState, type KeyboardEvent, type PointerEvent } from "react";

export type Resizable = {
	width: number;
	min: number;
	max: number;
	set: (width: number | undefined) => void;
};

/** 左右の欄の幅。このブラウザに覚えておく */
export function useWidth(name: string, initial: number, min: number, max: number): Resizable {
	const key = `hikidashi:${name}`;
	const clamp = (value: number): number => Math.round(Math.min(max, Math.max(min, value)));
	const [width, setWidth] = useState(() => {
		const saved = Number(localStorage.getItem(key));
		return saved > 0 ? clamp(saved) : initial;
	});
	return {
		width,
		min,
		max,
		set: (value) => {
			const next = clamp(value ?? initial);
			setWidth(next);
			localStorage.setItem(key, String(next));
		},
	};
}

/** 欄の境目。ドラッグか左右の矢印キーで幅を変え、ダブルクリックで元の幅に戻す */
export function ResizeHandle({
	label,
	pane,
	side = "right",
}: {
	label: string;
	pane: Resizable;
	/** 欄のどちら側に付けるか */
	side?: "left" | "right";
}) {
	const sign = side === "right" ? 1 : -1;
	const { width, min, max, set } = pane;
	const [from, setFrom] = useState<{ x: number; width: number }>();
	const onKeyDown = (event: KeyboardEvent): void => {
		const step = { ArrowLeft: -16, ArrowRight: 16 }[event.key];
		if (step === undefined) return;
		event.preventDefault();
		set(width + step * sign);
	};
	return (
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label={label}
			aria-valuenow={width}
			aria-valuemin={min}
			aria-valuemax={max}
			tabIndex={0}
			className={`group absolute inset-y-0 z-30 w-2.5 cursor-col-resize touch-none focus-visible:outline-none ${side === "right" ? "-right-1.5" : "-left-1.5"}`}
			onKeyDown={onKeyDown}
			onDoubleClick={() => set(undefined)}
			onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
				if (event.button !== 0) return;
				event.preventDefault();
				// 本文の枠の上に出ても、ドラッグを受け取り続ける
				event.currentTarget.setPointerCapture(event.pointerId);
				setFrom({ x: event.clientX, width });
			}}
			onPointerMove={(event) => from && set(from.width + (event.clientX - from.x) * sign)}
			onLostPointerCapture={() => setFrom(undefined)}
		>
			<span
				className={`absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-colors group-focus-visible:bg-secondary ${
					from ? "bg-base-content/50" : "group-hover:bg-base-content/25"
				}`}
			/>
		</div>
	);
}
