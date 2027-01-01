import type { DocumentSummary } from "@hikidashi/core";
import { LOCALE, titleOf } from "./i18n.ts";

export const GROUPS = ["host", "none"] as const;
export type Grouping = (typeof GROUPS)[number];
export const ORDERS = ["updated", "created", "name"] as const;
export type Order = (typeof ORDERS)[number];

/** Read a remembered setting. The first choice is the default */
export const toGrouping = (value: string): Grouping =>
	GROUPS.find((choice) => choice === value) ?? GROUPS[0];
export const toOrder = (value: string): Order =>
	ORDERS.find((choice) => choice === value) ?? ORDERS[0];

const byText = (a: string, b: string): number => a.localeCompare(b, LOCALE, { numeric: true });
const COMPARE: Record<Order, (a: DocumentSummary, b: DocumentSummary) => number> = {
	updated: (a, b) => b.updatedAt - a.updatedAt,
	created: (a, b) => b.createdAt - a.createdAt,
	// Documents with the same title must not change places whenever one is updated
	name: (a, b) => byText(titleOf(a), titleOf(b)) || b.createdAt - a.createdAt,
};

/** A document pushed to /mcp has the name of its sender, such as codex@server1, as its source */
const hostOf = (d: DocumentSummary): string => d.sourceHost.replace(/^.*@/, "");

/**
 * Divides the list into groups by host, sorted by name. Documents written in the browser have no
 * host, so they come first. Without grouping, everything is in one group with an empty name
 */
export function arrange(
	documents: DocumentSummary[],
	grouping: Grouping,
	order: Order,
): Array<[string, DocumentSummary[]]> {
	const sorted = documents.toSorted(COMPARE[order]);
	const groups = Map.groupBy(sorted, (d) => (grouping === "host" ? hostOf(d) : ""));
	return [...groups].sort(([a], [b]) => byText(a, b));
}
