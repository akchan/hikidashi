import type { DocumentDetail } from "@hikidashi/core";
import { createContext, use, type CSSProperties } from "react";

/** Author colors. The first is for the user, and the names of AIs decide which of the rest they get */
export const COLORS = [
	"214 69 38", // Vermilion
	"58 108 190", // Indigo
	"30 135 90", // Green
	"140 78 180", // Purple
	"176 118 18", // Ocher
	"14 138 152", // Teal
	"205 62 130", // Crimson
];
export const ME = 0;

export type People = Map<string, number>;

const agentOf = (name: string): string => name.split("@")[0] ?? name;
/** The same AI has the same color in every document, no matter which server it runs on */
const colorFor = (name: string): number =>
	Array.from(agentOf(name)).reduce(
		// With 68, the usual AIs have different colors
		(sum, char) => (sum * 68 + (char.codePointAt(0) ?? 0)) % 65_521,
		7,
	) %
	(COLORS.length - 1);

/** Two letters for a stamp. The usual AIs begin with the same letter */
export function initialsOf(name: string): string {
	const agent = agentOf(name);
	if (/^codex/i.test(agent)) return "Cx";
	const [first = "", second = ""] = agent;
	return /^[a-z0-9]{2}/i.test(agent) ? first.toUpperCase() + second.toLowerCase() : first;
}

/** If two AIs in the document would get the same color, the later one gets the next free color */
export function peopleOf(detail: DocumentDetail): People {
	const seen = [
		...detail.versions
			.filter((v) => v.kind === "push")
			.map((v) => ({ at: v.createdAt, name: v.actor })),
		...[...detail.comments, ...detail.comments.flatMap((c) => c.replies), ...detail.proposals]
			.filter((x) => !x.mine)
			.map((x) => ({ at: x.createdAt, name: x.author })),
	].sort((a, b) => a.at - b.at);
	const names = new Set(seen.map((s) => agentOf(s.name)));
	const people: People = new Map();
	const count = COLORS.length - 1;
	for (const name of names) {
		const taken = new Set(people.values());
		const wanted = colorFor(name);
		const free = Array.from({ length: count }, (_, i) => 1 + ((wanted + i) % count)).find(
			(color) => !taken.has(color),
		);
		people.set(name, free ?? 1 + wanted);
	}
	return people;
}

export const colorOf = (people: People, name: string, mine: boolean): number =>
	mine ? ME : (people.get(agentOf(name)) ?? 1 + colorFor(name));

/** Lets descendants use the person's color through rgb(var(--who)) */
export const whoStyle = (color: number): CSSProperties =>
	({ "--who": COLORS[color] }) as CSSProperties;

export const PeopleContext = createContext<People>(new Map());
export const useColor = (name: string, mine: boolean): number =>
	colorOf(use(PeopleContext), name, mine);
