import { useSyncExternalStore } from "react";

export type Route = { id: string | undefined; version: number | undefined };

const CHANGED = "hikidashi:route";

function subscribe(listener: () => void): () => void {
	window.addEventListener("popstate", listener);
	window.addEventListener(CHANGED, listener);
	return () => {
		window.removeEventListener("popstate", listener);
		window.removeEventListener(CHANGED, listener);
	};
}

/** /d/<文書>?v=<版> を読む。版がなければ最新版 */
export function parseRoute(href: string): Route {
	const url = new URL(href);
	const id = /^\/d\/([^/]+)\/?$/.exec(url.pathname)?.[1];
	const version = Number(url.searchParams.get("v"));
	return { id, version: Number.isInteger(version) && version > 0 ? version : undefined };
}

export const routePath = (id: string, version?: number): string =>
	`/d/${id}${version === undefined ? "" : `?v=${version}`}`;

export function navigate(path: string): void {
	history.pushState(null, "", path);
	window.dispatchEvent(new Event(CHANGED));
}

export const useRoute = (): Route =>
	parseRoute(useSyncExternalStore(subscribe, () => location.href));
