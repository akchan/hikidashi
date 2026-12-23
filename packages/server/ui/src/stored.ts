import { useCallback, useSyncExternalStore } from "react";

const CHANGED = "hikidashi:stored";

function subscribe(listener: () => void): () => void {
	window.addEventListener("storage", listener);
	window.addEventListener(CHANGED, listener);
	return () => {
		window.removeEventListener("storage", listener);
		window.removeEventListener(CHANGED, listener);
	};
}

function store(key: string, value: string): void {
	localStorage.setItem(key, value);
	window.dispatchEvent(new Event(CHANGED));
}

/** このブラウザに覚えておく設定。隠れている文書の表示とも一致させる */
export function useStored(key: string): [string, (value: string) => void] {
	const value = useSyncExternalStore(subscribe, () => localStorage.getItem(key) ?? "");
	const set = useCallback((next: string): void => store(key, next), [key]);
	return [value, set];
}

/** 左の一覧と右のコメントは、本文を広く保つため、どちらか一方だけを開く */
export type Side = "documents" | "comments" | "none";
const SIDE = "hikidashi:side";
const toSide = (value: string | null): Side =>
	value === "comments" || value === "none" ? value : "documents";
const openSide = (side: Side): void => store(SIDE, side);
const currentSide = (): Side => toSide(localStorage.getItem(SIDE));
export const useSide = (): Side => toSide(useStored(SIDE)[0]);
export const toggleSidebar = (): void =>
	openSide(currentSide() === "documents" ? "none" : "documents");

/** コメントを開く前に、左の一覧を開いていたか */
const BEFORE = "hikidashi:side-before";
export function openComments(): void {
	store(BEFORE, currentSide());
	openSide("comments");
}
export const closeComments = (): void =>
	openSide(toSide(localStorage.getItem(BEFORE)) === "none" ? "none" : "documents");
