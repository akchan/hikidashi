import { useSyncExternalStore } from "react";

export type Route = {
	id: string | undefined;
	version: number | undefined;
	/** Whether to show in the content what the version changed */
	changes: boolean;
};

const CHANGED = "hikidashi:route";

function subscribe(listener: () => void): () => void {
	window.addEventListener("popstate", listener);
	window.addEventListener(CHANGED, listener);
	return () => {
		window.removeEventListener("popstate", listener);
		window.removeEventListener(CHANGED, listener);
	};
}

/**
 * Parses /d/<document>?v=<version>&changes=1. Without a version, the latest one is used. With
 * changes, what the version changed is shown in the content
 */
export function parseRoute(href: string): Route {
	const url = new URL(href);
	const id = /^\/d\/([^/]+)\/?$/.exec(url.pathname)?.[1];
	const version = Number(url.searchParams.get("v"));
	return {
		id,
		version: Number.isInteger(version) && version > 0 ? version : undefined,
		changes: url.searchParams.get("changes") === "1",
	};
}

export function routePath(id: string, version?: number, changes = false): string {
	const query = [
		...(version === undefined ? [] : [`v=${version}`]),
		...(changes ? ["changes=1"] : []),
	].join("&");
	return `/d/${id}${query === "" ? "" : `?${query}`}`;
}

export function navigate(path: string): void {
	history.pushState(null, "", path);
	window.dispatchEvent(new Event(CHANGED));
}

export const useRoute = (): Route =>
	parseRoute(useSyncExternalStore(subscribe, () => location.href));
