/**
 * ⌘B toggles the left panel, but makes the text bold while a range is selected in a Markdown
 * document. Sent to the focused element so that the editor can take the key first
 */
export const BOLD_KEY = "hikidashi:bold-key";

/** Returns whether the editor took the key */
export const offerBoldKey = (target: EventTarget | null): boolean =>
	target !== null &&
	!target.dispatchEvent(new Event(BOLD_KEY, { bubbles: true, cancelable: true }));
