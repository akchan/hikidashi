import { loginSteps } from "@hikidashi/core";
import { useId, useRef } from "react";
import type { Connection } from "./api.ts";
import { LOCALE, t } from "./i18n.ts";

/** Set by the build: true in the UI of hikidashi serve, false in the UI of the Worker */
declare const __IS_SERVE__: boolean;

const LANGUAGE = LOCALE === "ja-JP" ? "ja" : "en";

const note =
	"truncate rounded-field border bg-base-100 px-2.5 text-xs leading-7.5 shadow-sm max-w-full";

/** Shown at the top right while updates from the server do not arrive */
export const ConnectionNote = ({ connection }: { connection: Connection }) =>
	connection === "login" ? (
		<LoginNote />
	) : (
		<div
			role="status"
			title={t(
				"サーバーにつながりません。つながりしだい、最新の内容に更新します。",
				"The server cannot be reached. The page will update as soon as it can be.",
			)}
			className={`${note} border-base-300`}
		>
			{t("再接続中", "Reconnecting")}
		</div>
	);

const MARGIN = 8;
/** Opens the instructions right below itself */
function LoginNote() {
	const id = useId();
	const help = useRef<HTMLDivElement>(null);
	return (
		<div role="status" className="min-w-0">
			<button
				type="button"
				popoverTarget={id}
				className={`${note} block cursor-pointer border-error/40 text-error underline`}
				onClick={(event) => {
					const box = event.currentTarget.getBoundingClientRect();
					const { style } = help.current ?? {};
					style?.setProperty("top", `${box.bottom + 6}px`);
					// Keep the left edge on the screen even if the button is far from the right one
					const right = `min(${innerWidth - box.right}px, 100vw - 22rem - ${MARGIN}px)`;
					style?.setProperty("right", `max(${MARGIN}px, ${right})`);
					style?.setProperty("max-height", `${innerHeight - box.bottom - 6 - MARGIN}px`);
				}}
			>
				{t("ログインが必要です", "You need to log in")}
			</button>
			<div
				ref={help}
				id={id}
				popover="auto"
				className="fixed inset-auto m-0 w-88 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-box border border-base-300 bg-base-100 p-4 text-xs leading-relaxed text-base-content shadow-lg"
			>
				<LoginHelp />
			</div>
		</div>
	);
}

/** How to log in again without leaving the page, which may hold edits that are not saved */
export const LoginHelp = () =>
	__IS_SERVE__ ? (
		<>
			<p>
				{t(
					"新しいログイン用の URL を、このブラウザの別のタブで開いてください。ログインすると、この画面をそのまま使えます。",
					"Open a new login URL in another tab of this browser. Once you have logged in, you can go on using this page.",
				)}
			</p>
			<dl>
				{loginSteps(location.port || "80")[LANGUAGE].map(({ when, what, command }) => (
					<div key={when} className="mt-3">
						<dt className="font-semibold">{when}</dt>
						<dd>
							{what}
							{command && (
								<code className="mt-1 block rounded-field bg-base-200 px-2 py-1.5 break-words select-all">
									{command}
								</code>
							)}
						</dd>
					</div>
				))}
			</dl>
		</>
	) : (
		<p>
			<a href="/" target="_blank" rel="noopener" className="link">
				{t("別のタブでこのサイトを開いて", "Open this site in another tab")}
			</a>
			{t(
				"ログインしてください。ログインすると、この画面をそのまま使えます。",
				" and log in. Once you have logged in, you can go on using this page.",
			)}
		</p>
	);
