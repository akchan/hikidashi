import type { DocumentSummary } from "@hikidashi/core";
import { expect, test } from "vitest";
import { arrange, toGrouping, toOrder } from "../ui/src/order.ts";

const make = (title: string, sourceHost: string, createdAt: number, updatedAt: number) =>
	({ title, sourceHost, createdAt, updatedAt }) as DocumentSummary;
const documents = [
	make("Report 10", "codex@server1", 1, 9),
	make("Report 2", "laptop", 3, 5),
	make("Alpha", "", 2, 7),
	make("Beta", "server1", 4, 4),
];
const titles = (...args: Parameters<typeof arrange>) =>
	arrange(...args).map(([host, items]) => [host, items.map((d) => d.title)]);

test("groups by host, with documents from the browser first", () => {
	expect(titles(documents, "host", "updated")).toEqual([
		["", ["Alpha"]],
		["laptop", ["Report 2"]],
		["server1", ["Report 10", "Beta"]],
	]);
	expect(titles(documents, "host", "created").at(-1)).toEqual(["server1", ["Beta", "Report 10"]]);
});

test("without grouping, orders all documents together", () => {
	expect(titles(documents, "none", "updated")).toEqual([
		["", ["Report 10", "Alpha", "Report 2", "Beta"]],
	]);
	expect(titles(documents, "none", "created")).toEqual([
		["", ["Beta", "Report 2", "Alpha", "Report 10"]],
	]);
	expect(titles(documents, "none", "name")).toEqual([
		["", ["Alpha", "Beta", "Report 2", "Report 10"]],
	]);
});

test("documents with the same title stay in place when one is updated", () => {
	const same = [make("Same", "a", 1, 9), make("Same", "b", 2, 3)];
	expect(arrange(same, "none", "name")[0]?.[1].map((d) => d.createdAt)).toEqual([2, 1]);
});

test("falls back to the defaults for unknown settings", () => {
	expect([toGrouping(""), toOrder("x")]).toEqual(["host", "updated"]);
	expect([toGrouping("none"), toOrder("name")]).toEqual(["none", "name"]);
});
