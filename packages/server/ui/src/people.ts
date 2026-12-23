import type { DocumentDetail } from "@hikidashi/core";
import { createContext, use, type CSSProperties } from "react";

/** 編集者の色。先頭は自分で、AI には文書に現れた順に割り当てる */
export const COLORS = [
	"214 69 38", // 朱
	"58 108 190", // 藍
	"30 135 90", // 緑
	"140 78 180", // 紫
	"176 118 18", // 黄土
	"14 138 152", // 青緑
	"205 62 130", // 紅
];
export const ME = 0;

export type People = Map<string, number>;

export function peopleOf(detail: DocumentDetail): People {
	const seen = [
		...detail.versions
			.filter((v) => v.kind === "push")
			.map((v) => ({ at: v.createdAt, name: v.actor })),
		...[...detail.comments, ...detail.comments.flatMap((c) => c.replies), ...detail.proposals]
			.filter((x) => !x.mine)
			.map((x) => ({ at: x.createdAt, name: x.author })),
	].sort((a, b) => a.at - b.at);
	const names = [...new Set(seen.map((s) => s.name))];
	return new Map(names.map((name, i) => [name, 1 + (i % (COLORS.length - 1))]));
}

export const colorOf = (people: People, name: string, mine: boolean): number =>
	mine ? ME : (people.get(name) ?? 1);

/** 子孫が rgb(var(--who)) で、その人の色を使えるようにする */
export const whoStyle = (color: number): CSSProperties =>
	({ "--who": COLORS[color] }) as CSSProperties;

export const PeopleContext = createContext<People>(new Map());
export const useColor = (name: string, mine: boolean): number =>
	colorOf(use(PeopleContext), name, mine);
