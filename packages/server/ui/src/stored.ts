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

/** A setting remembered in this browser. Also kept in sync with documents that are hidden */
export function useStored(key: string): [string, (value: string) => void] {
	const value = useSyncExternalStore(subscribe, () => localStorage.getItem(key) ?? "");
	const set = useCallback((next: string): void => store(key, next), [key]);
	return [value, set];
}

/**
 * Only one of the list on the left and the comments on the right is open at a time, to leave more
 * room for the content
 */
export type Side = "documents" | "comments" | "none";
/** On a narrow screen the list would cover the content, so do not start with it open */
const isNarrow = innerWidth <= 480;
const SIDE = isNarrow ? "hikidashi:side-narrow" : "hikidashi:side";
if (isNarrow) localStorage.setItem(SIDE, location.pathname === "/" ? "documents" : "none");
const toSide = (value: string | null): Side =>
	value === "comments" || value === "none" ? value : "documents";
const openSide = (side: Side): void => store(SIDE, side);
const currentSide = (): Side => toSide(localStorage.getItem(SIDE));
export const useSide = (): Side => toSide(useStored(SIDE)[0]);
export const toggleSidebar = (): void =>
	openSide(currentSide() === "documents" ? "none" : "documents");

/** Whether the list on the left was open before the comments were opened */
const BEFORE = "hikidashi:side-before";
export function openComments(): void {
	store(BEFORE, currentSide());
	openSide("comments");
}
export const closeComments = (): void =>
	openSide(toSide(localStorage.getItem(BEFORE)) === "none" ? "none" : "documents");
