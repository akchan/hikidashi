import type { CSSProperties } from "react";
import type { Rgb } from "./frame-agent.ts";

/** The colors of a document, which its row in the list takes on while the document is open */
export type Look = { background: Rgb; ink: Rgb };

const DARK_INK: Rgb = [38, 40, 44];
const LIGHT_INK: Rgb = [226, 227, 230];
/** The lowest contrast at which small text is still easy to read (WCAG AA) */
const READABLE = 4.5;

const toRgb = (hex: string): Rgb => {
	const at = (i: number): number => Number.parseInt(hex.slice(i, i + 2), 16);
	return [at(1), at(3), at(5)];
};
const isDarkRgb = ([r, g, b]: Rgb): boolean => r * 0.299 + g * 0.587 + b * 0.114 < 140;
const inkOn = (background: Rgb): Rgb => (isDarkRgb(background) ? LIGHT_INK : DARK_INK);

/** Chooses the text color to suit the brightness of the background */
export const isDark = (hex: string): boolean => isDarkRgb(toRgb(hex));

/** The look of a Markdown document. The inks are the same as in markdown.css */
export function paperLook(hex: string): Look {
	const background = toRgb(hex);
	return { background, ink: inkOn(background) };
}

function luminance(color: Rgb): number {
	const [r = 0, g = 0, b = 0] = color.map((value) => {
		const c = value / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return r * 0.2126 + g * 0.7152 + b * 0.0722;
}
function contrast(a: Rgb, b: Rgb): number {
	const [x, y] = [luminance(a), luminance(b)];
	return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Replaces the theme colors inside an element with those of the document */
export function lookStyle({ background, ink }: Look): CSSProperties {
	// A document can have its text on a card or an image whose color is not the one of the page
	const text = contrast(background, ink) < READABLE ? inkOn(background) : ink;
	const css = (color: Rgb): string => `rgb(${color.join(" ")})`;
	const style: Record<`--${string}`, string> = {
		"--color-base-100": css(background),
		"--color-base-300": `color-mix(in oklab, ${css(text)} 18%, ${css(background)})`,
		"--color-base-content": css(text),
		// Also used for the focus ring
		"--color-secondary": css(text),
		// The accent colors of the two themes in style.css
		"--color-accent": isDarkRgb(background) ? "oklch(71% 0.155 37)" : "oklch(57% 0.185 33)",
	};
	return style;
}
