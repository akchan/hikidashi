/** One way to get a login URL, and when it applies */
export type LoginStep = { when: string; what: string; command?: string };

/**
 * How to get a login URL for hikidashi serve. Shown both on the page for browsers that are not
 * logged in and in the UI, where a login can end while a document is open
 */
export function loginSteps(port: string): Record<"ja" | "en", LoginStep[]> {
	const command = `npx @akchan/hikidashi serve --port ${port}`;
	return {
		ja: [
			{
				when: "ターミナルで hikidashi serve を動かしている場合",
				what: "そのターミナルで Enter キーを押すと、新しい URL が表示されます。",
			},
			{
				when: "AI に起動してもらった場合",
				what: "AI に「hikidashi serve を再起動して、ログイン用の URL を教えて」と頼んでください。",
			},
			{
				when: "どちらもできない場合",
				what: "動いている serve を終了してから、次のコマンドを実行すると URL が表示されます。文書は残ります。",
				command,
			},
		],
		en: [
			{
				when: "If hikidashi serve is running in a terminal",
				what: "Press Enter in that terminal to get a new URL.",
			},
			{
				when: "If an AI started it for you",
				what: "Ask the AI: “Restart hikidashi serve and give me the login URL.”",
			},
			{
				when: "If you can do neither",
				what: "Stop the running serve, then run this command to get a URL. Your documents are kept.",
				command,
			},
		],
	};
}
