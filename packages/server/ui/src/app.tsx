import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { documentsQuery, useServerEvents, type Connection } from "./api.ts";
import { offerBoldKey } from "./bold-key.ts";
import { ConnectionNote } from "./connection.tsx";
import { DocumentView, type Dirty } from "./document-view.tsx";
import { t } from "./i18n.ts";
import type { Look } from "./look.ts";
import { useRoute } from "./route.ts";
import { Sidebar } from "./sidebar.tsx";
import { toggleSidebar } from "./stored.ts";

export function App() {
	const route = useRoute();
	const connection = useServerEvents();
	const { data, error, isPending } = useQuery(documentsQuery);
	const documents = data?.documents ?? [];
	const [dirty, setDirty] = useState<ReadonlyMap<string, Dirty>>(new Map());
	const markDirty = useCallback((id: string, state: Dirty | undefined): void => {
		setDirty((old) => {
			if (old.get(id) === state) return old;
			const next = new Map(old);
			if (state) next.set(id, state);
			else next.delete(id);
			return next;
		});
	}, []);
	const forget = useCallback((id: string): void => markDirty(id, undefined), [markDirty]);
	/** Kept for every document opened so far, so that reopening one shows its colors at once */
	const [looks, setLooks] = useState<ReadonlyMap<string, Look>>(new Map());
	const keepLook = useCallback(
		(id: string, look: Look): void => setLooks((old) => new Map(old).set(id, look)),
		[],
	);
	const failed = new Set([...dirty].flatMap(([id, state]) => (state === "failed" ? [id] : [])));
	useEffect(() => {
		const isMac = navigator.platform.startsWith("Mac");
		const onKey = (event: KeyboardEvent): void => {
			if (!(isMac ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return;
			if (event.key.toLowerCase() !== "b") return;
			event.preventDefault();
			if (!offerBoldKey(event.target)) toggleSidebar();
		};
		// Capture the key early so that it works even in places that stop key events from propagating,
		// such as table cells
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, []);
	useEffect(() => {
		// The browser closes an open menu on a click outside it, but not on a click in the frame of an
		// HTML document. Such a click moves the focus to the frame
		const onBlur = (): void => {
			if (!(document.activeElement instanceof HTMLIFrameElement)) return;
			for (const menu of document.querySelectorAll<HTMLElement>('[popover="auto"]:popover-open'))
				menu.hidePopover();
		};
		window.addEventListener("blur", onBlur);
		return () => window.removeEventListener("blur", onBlur);
	}, []);
	const isLatest = route.version === undefined;
	// Documents with unsaved edits stay mounted and are only hidden from view
	const open = [...new Set([...dirty.keys(), ...(route.id && isLatest ? [route.id] : [])])];
	return (
		<div className="group/app flex h-dvh overflow-hidden bg-base-100 text-base-content">
			<Sidebar
				documents={documents}
				current={route.id}
				look={route.id === undefined ? undefined : looks.get(route.id)}
				failed={failed}
				onRemoved={forget}
			/>
			{open.map((id) => (
				<OpenDocument
					key={id}
					id={id}
					visible={id === route.id && isLatest}
					comparing={id === route.id && isLatest && route.changes}
					connection={connection}
					onDirty={markDirty}
					onLook={keepLook}
				/>
			))}
			{route.id && !isLatest && (
				<DocumentView
					key={`${route.id}:${route.version}`}
					id={route.id}
					version={route.version}
					visible
					comparing={route.changes}
					connection={connection}
					onDirty={ignore}
					onLook={keepLook}
				/>
			)}
			{!route.id && (
				<main className="relative grid flex-1 place-items-center p-8">
					{connection !== "online" && (
						<div className="absolute top-[17px] right-5">
							<ConnectionNote connection={connection} />
						</div>
					)}
					{error && <p role="alert">{error.message}</p>}
					{!isPending && !error && <Welcome empty={documents.length === 0} />}
				</main>
			)}
		</div>
	);
}

const ignore = (): void => undefined;

function OpenDocument({
	id,
	visible,
	comparing,
	connection,
	onDirty,
	onLook,
}: {
	id: string;
	visible: boolean;
	comparing: boolean;
	connection: Connection;
	onDirty: (id: string, dirty: Dirty | undefined) => void;
	onLook: (id: string, look: Look) => void;
}) {
	const report = useCallback((dirty: Dirty | undefined) => onDirty(id, dirty), [id, onDirty]);
	return (
		<DocumentView
			id={id}
			version={undefined}
			visible={visible}
			comparing={comparing}
			connection={connection}
			onDirty={report}
			onLook={onLook}
		/>
	);
}

const Welcome = ({ empty }: { empty: boolean }) =>
	empty ? (
		<div className="max-w-md">
			<p className="font-bold">{t("まだ文書がありません", "No documents yet")}</p>
			<p className="mt-2 text-sm leading-relaxed text-base-content/70">
				{t(
					"左の一覧の＋で書き始めるか、サーバーで次のコマンドを実行すると、文書が左の一覧に加わります。",
					"Start writing with + on the left, or run this command on your server. Documents appear in the list on the left.",
				)}
			</p>
			<pre className="mt-4 rounded-box bg-base-200 px-4 py-3 text-sm">
				hikidashi push report.html
			</pre>
		</div>
	) : (
		<p className="text-sm text-base-content/70">
			{t("左の一覧から文書を選んでください。", "Select a document from the list on the left.")}
		</p>
	);
