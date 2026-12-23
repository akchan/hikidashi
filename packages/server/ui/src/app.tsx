import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { documentsQuery, useServerEvents } from "./api.ts";
import { DocumentView } from "./document-view.tsx";
import { useRoute } from "./route.ts";
import { Sidebar } from "./sidebar.tsx";
import { toggleSidebar } from "./stored.ts";

export function App() {
	const route = useRoute();
	const connected = useServerEvents();
	const { data, error, isPending } = useQuery(documentsQuery);
	const documents = data?.documents ?? [];
	const [dirty, setDirty] = useState<ReadonlySet<string>>(new Set());
	const markDirty = useCallback((id: string, isDirty: boolean): void => {
		setDirty((old) => {
			if (old.has(id) === isDirty) return old;
			const next = new Set(old);
			if (isDirty) next.add(id);
			else next.delete(id);
			return next;
		});
	}, []);
	useEffect(() => {
		const isMac = navigator.platform.startsWith("Mac");
		const onKey = (event: KeyboardEvent): void => {
			if (!(isMac ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return;
			if (event.key.toLowerCase() !== "b") return;
			event.preventDefault();
			toggleSidebar();
		};
		// 表のセルなど、キーの操作を外に伝えない場所でも使えるように、先に受け取る
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, []);
	const isLatest = route.version === undefined;
	// 保存していない書き換えがある文書は、画面から隠すだけにして残す
	const open = [...new Set([...dirty, ...(route.id && isLatest ? [route.id] : [])])];
	return (
		<div className="flex h-dvh overflow-hidden bg-base-100 text-base-content">
			<Sidebar documents={documents} current={route.id} connected={connected} dirty={dirty} />
			{open.map((id) => (
				<OpenDocument key={id} id={id} visible={id === route.id && isLatest} onDirty={markDirty} />
			))}
			{route.id && !isLatest && (
				<DocumentView
					key={`${route.id}:${route.version}`}
					id={route.id}
					version={route.version}
					visible
					onDirty={ignore}
				/>
			)}
			{!route.id && (
				<main className="grid flex-1 place-items-center p-8">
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
	onDirty,
}: {
	id: string;
	visible: boolean;
	onDirty: (id: string, dirty: boolean) => void;
}) {
	const report = useCallback((dirty: boolean) => onDirty(id, dirty), [id, onDirty]);
	return <DocumentView id={id} version={undefined} visible={visible} onDirty={report} />;
}

const Welcome = ({ empty }: { empty: boolean }) =>
	empty ? (
		<div className="max-w-md">
			<p className="font-bold">まだ文書がありません</p>
			<p className="mt-2 text-sm leading-relaxed text-base-content/70">
				左下の「新しいドキュメント」で書き始めるか、サーバーで次のコマンドを実行すると、文書が左の一覧に加わります。
			</p>
			<pre className="mt-4 rounded-box bg-base-200 px-4 py-3 text-sm">
				hikidashi push report.html
			</pre>
		</div>
	) : (
		<p className="text-sm text-base-content/70">左の一覧から文書を選んでください。</p>
	);
