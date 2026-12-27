import { applyEdits, followEdits, locateEdit, rebaseEdit } from "./locate.ts";
import type { Edit, Proposal } from "./schema.ts";

type Change = Pick<Proposal, "edit" | "assets">;

/** Tells an AI what to do about a conflict with a pending proposal */
export const CONFLICTS =
	"Conflicts with a pending proposal: if one of them were approved, the other could not be. If only unchanged words in old_text overlap, use a shorter old_text. Otherwise, wait until the user has approved or rejected that proposal, or explain your suggestion with add_comment";

/** Whether an edit can still be applied after another one has been approved */
function survives(content: string, approved: Edit, edit: Edit): boolean {
	const next = applyEdits(content, [approved]);
	return (rebaseEdit(content, [approved], next, edit) ?? followEdits(content, [approved], next)(edit)) !== undefined;
}

/**
 * Whether approving one of the two changes makes the other impossible to approve. Changes that can
 * no longer be approved anyway do not conflict with anything
 */
export function isConflicting(content: string, a: Change, b: Change): boolean {
	const isSameImage = a.assets.some((x) =>
		b.assets.some((y) => x.ref === y.ref && (x.hash !== y.hash || (!a.edit && !b.edit))),
	);
	if (isSameImage) return true;
	if (!a.edit || !b.edit) return false;
	const [one, other] = [locateEdit(content, a.edit), locateEdit(content, b.edit)];
	if ("matches" in one || "matches" in other) return false;
	// Changes that only touch each other can both be approved, so compare the rest only if needed
	if (one.start >= other.end || other.start >= one.end) return false;
	return !survives(content, a.edit, b.edit) || !survives(content, b.edit, a.edit);
}

/** The proposals that conflict with another one in the list, and therefore need a choice */
export function conflictsAmong(content: string, proposals: Proposal[]): Set<string> {
	const found = new Set<string>();
	const usable = proposals.filter((p) => !p.edit || "start" in locateEdit(content, p.edit));
	for (const [i, a] of usable.entries())
		for (const b of usable.slice(i + 1))
			if (isConflicting(content, a, b)) found.add(a.id).add(b.id);
	return found;
}
