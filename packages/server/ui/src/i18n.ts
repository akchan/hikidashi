// The UI is in Japanese or English, whichever the browser's language settings list first. Both
// texts are written side by side where they are used, so that they cannot drift apart
import { UNTITLED, type ErrorCode } from "@hikidashi/core";

const preferred = (typeof navigator === "undefined" ? undefined : navigator.languages)?.find((l) =>
	/^(ja|en)\b/i.test(l),
);
const isJapanese = /^ja/i.test(preferred ?? "");

/** Language of the page, and of the dates in it */
export const LOCALE = isJapanese ? "ja-JP" : (preferred ?? "en-US");

/** Returns the text in the language of the UI */
export const t = (ja: string, en: string): string => (isJapanese ? ja : en);

const isMac = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
/** Name of the key to hold for shortcuts, and a shortcut such as ⌘S or Ctrl+S */
export const MOD_KEY = isMac ? "⌘" : "Ctrl";
export const shortcut = (key: string): string => (isMac ? `⌘${key}` : `Ctrl+${key}`);

/** 1 change, 2 changes */
export const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** A document created in the browser has no title until something is written */
export const titleOf = ({ title }: { title: string }): string => title || t("無題", UNTITLED);

/** Kinds of elements that can be commented on. Comments store the English name */
const ELEMENTS: Record<string, string> = {
	Table: "表",
	Image: "画像",
	Code: "コード",
	Video: "動画",
	Formula: "数式",
	Figure: "図",
};
/** Shows the name of a figure or table, such as "Table: Sales", in the language of the UI */
export function elementName(label: string): string {
	const [, kind = label, text = ""] = /^([^:：]*)(?:: |：)(.*)$/s.exec(label) ?? [];
	// Older comments store the Japanese name
	const found = Object.entries(ELEMENTS).find((names) => names.includes(kind));
	if (!found) return label;
	const name = t(found[1], found[0]);
	return text === "" ? name : `${name}${t("：", ": ")}${text}`;
}

/** Errors the server reports, by code. The server's own messages are in English */
const ERRORS: Record<ErrorCode, string> = {
	no_document: "文書がありません",
	no_version: "この版はありません",
	no_comment: "コメントがありません",
	no_proposal: "提案がありません",
	no_file: "画像がありません",
	missing_files: "送られていない画像があります",
	same_text: "変更前と変更後が同じです",
	already_decided: "この提案はもう決まっています",
	proposal_conflict: "未処理の提案と重なっています",
	target_not_found: "変更の対象が本文に見つかりません",
	target_ambiguous: "変更の対象が本文に何か所もあり、1つに決まりません",
	content_changed: "変更の対象が見つかりません。本文が先に変わった可能性があります",
	cannot_undo: "この箇所は承認のあとに変わったので、元に戻せません。本文を直接書き換えてください",
	too_large: "1件の上限（7.5MB）を超えています",
	invalid_input: "入力が正しくありません",
	browser_only: "この操作は、ブラウザでログインした本人だけができます",
	other_site: "別のサイトからの操作は受け付けません",
	server_error: "サーバーでエラーが起きました",
	not_logged_in: "ログインしていません。ページを読み込み直してください",
	login_unavailable: "ログイン状態を確認できませんでした。しばらくしてから、もう一度試してください",
};
/** Error message to show for a response from the server */
export const serverError = (code: string, message: string): string =>
	t(code in ERRORS ? ERRORS[code as ErrorCode] : message, message);
