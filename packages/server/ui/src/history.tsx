import type { DocumentDetail, VersionSummary } from "@hikidashi/core";
import { useQuery } from "@tanstack/react-query";
import { visibleLines } from "@hikidashi/core/html";
import { Fragment, useMemo, useState, type CSSProperties } from "react";
import { versionQuery, type LoadedVersion } from "./api.ts";
import { hunksOf } from "./diff.ts";
import { count, t } from "./i18n.ts";
import { Author, DiffRows, ErrorNote, Modal, Time } from "./parts.tsx";
import { navigate, routePath } from "./route.ts";

const KINDS = {
	create: t("作成", "Created"),
	push: t("送信", "Pushed"),
	edit: t("書き換え", "Edited"),
	proposal: t("提案を承認", "Approved"),
	undo: t("承認を取り消し", "Undone"),
};

export function History({
	detail,
	shown,
	changes,
	showChanges,
	onShowChanges,
	comparing,
	onClose,
}: {
	detail: DocumentDetail;
	shown: number;
	/** Whether the content shows what the version on the screen changed */
	comparing: boolean;
	/** Number of highlighted changes: those of the last push by an AI, and those made after it */
	changes: number;
	showChanges: boolean;
	onShowChanges: (show: boolean) => void;
	onClose: () => void;
}) {
	const hasPush = detail.versions.some((v) => v.kind === "push" && v.version <= shown);
	return (
		<Modal title={t("履歴", "History")} onClose={onClose} wide>
			{changes > 0 && (
				<label className="mb-2 flex cursor-pointer items-center gap-2 text-[0.8125rem]">
					<input
						type="checkbox"
						className="checkbox checkbox-xs"
						checked={showChanges}
						onChange={(event) => onShowChanges(event.target.checked)}
					/>
					{hasPush
						? t(
								`AIの最後の送信と、その後の変更（${changes}か所）を、本文に色で示す`,
								`Highlight ${count(changes, "change")} from the last push by an AI and after it`,
							)
						: t(
								`承認した提案による変更（${changes}か所）を、本文に色で示す`,
								`Highlight ${count(changes, "change")} from approved proposals`,
							)}
				</label>
			)}
			<ol className="max-h-[60vh] divide-y divide-base-300 overflow-y-auto">
				{detail.versions.map((v) => (
					<VersionItem
						key={v.version}
						detail={detail}
						version={v}
						shown={shown}
						comparing={comparing}
						onClose={onClose}
					/>
				))}
			</ol>
			<div className="modal-action">
				<button type="button" className="btn btn-ghost" onClick={onClose}>
					{t("閉じる", "Close")}
				</button>
			</div>
		</Modal>
	);
}

function VersionItem({
	detail,
	version: v,
	shown,
	comparing,
	onClose,
}: {
	detail: DocumentDetail;
	version: VersionSummary;
	shown: number;
	comparing: boolean;
	onClose: () => void;
}) {
	const { id, latestVersion } = detail.document;
	const [open, setOpen] = useState(false);
	const previous = previousOf(detail, v.version);
	const isShown = v.version === shown;
	const isCompared = isShown && comparing;
	return (
		<li className="py-3">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
				<span className="w-10 shrink-0 text-[0.8125rem] font-semibold tabular-nums">
					{t(`版${v.version}`, `v${v.version}`)}
				</span>
				<span className="w-24 shrink-0">{KINDS[v.kind]}</span>
				<span className="min-w-0 flex-1 basis-28">
					<Author name={v.actor} mine={v.kind !== "push"} />
				</span>
				<span className="text-base-content/60">
					<Time at={v.createdAt} />
				</span>
				{previous !== undefined && (
					<button
						type="button"
						className="btn btn-xs font-normal"
						aria-expanded={open}
						onClick={() => setOpen(!open)}
					>
						{open
							? t("差分を閉じる", "Hide changes")
							: t(`版${previous}との差分`, `Changes from v${previous}`)}
					</button>
				)}
				<button
					type="button"
					className="btn btn-xs font-normal"
					disabled={isShown && previous === undefined}
					onClick={() => {
						const version = v.version === latestVersion ? undefined : v.version;
						navigate(routePath(id, version, previous !== undefined && !isCompared));
						onClose();
					}}
				>
					{!isShown
						? t("この版を見る", "View")
						: previous === undefined
							? t("表示中", "Shown")
							: isCompared
								? t("本文の差分を非表示にする", "Hide in the document")
								: t("本文に差分を表示", "Show in the document")}
				</button>
			</div>
			{open && previous !== undefined && (
				<Differences detail={detail} previous={previous} version={v.version} />
			)}
		</li>
	);
}

/**
 * The version before the given one. Some numbers are missing, because the automatic saves are put
 * together into one version
 */
export const previousOf = (detail: DocumentDetail, version: number): number | undefined =>
	detail.versions
		.map((v) => v.version)
		.filter((v) => v < version)
		.sort((a, b) => b - a)[0];

const isSame = (a: LoadedVersion, b: LoadedVersion): boolean => {
	const key = ({ assets }: LoadedVersion): string =>
		assets
			.map(({ ref, hash }) => `${ref}\n${hash}`)
			.sort()
			.join("\n");
	return a.content === b.content && key(a) === key(b);
};

function Differences({
	detail,
	previous,
	version,
}: {
	detail: DocumentDetail;
	previous: number;
	version: number;
}) {
	const { id, format } = detail.document;
	const before = useQuery(versionQuery(id, previous));
	const after = useQuery(versionQuery(id, version));
	const isHtml = format === "html";
	const hunks = useMemo(() => {
		if (before.data === undefined || after.data === undefined) return undefined;
		// The source of an HTML document is hard to read, so compare its visible text
		const [a, b] = [before.data.content, after.data.content].map((content) =>
			isHtml
				? visibleLines(content)
						.map((line) => `${line}\n`)
						.join("")
				: content,
		);
		return hunksOf(a ?? "", b ?? "");
	}, [before.data, after.data, isHtml]);
	const error = before.error ?? after.error;
	if (error) return <ErrorNote error={error} />;
	if (!hunks) {
		return (
			<span
				className="loading loading-dots loading-xs mt-2 block"
				aria-label={t("読み込み中", "Loading")}
			/>
		);
	}
	if (before.data && after.data && isSame(before.data, after.data)) {
		return (
			<p className="mt-2 text-xs leading-relaxed text-base-content/70">
				{t("前の版と同じ内容です。", "This version is the same as the previous one.")}
			</p>
		);
	}
	if (hunks.length === 0) {
		return (
			<p className="mt-2 text-xs leading-relaxed text-base-content/70">
				{isHtml
					? t(
							"文章の変更はありません（タグ、スタイル、スクリプト、画像だけの変更です）。",
							"The text is the same. Only tags, styles, scripts, or images changed.",
						)
					: t(
							"文章の変更はありません（画像だけの変更です）。",
							"The text is the same. Only images changed.",
						)}
			</p>
		);
	}
	// The highest line numbers are in the last hunk, but not always in its last row
	const numbers = (hunks.at(-1)?.rows ?? []).flatMap((row) => [row.before ?? 0, row.after ?? 0]);
	const digits = String(numbers.reduce((a, b) => Math.max(a, b), 0)).length;
	return (
		<div className="udiff mt-3" style={{ "--digits": digits } as CSSProperties}>
			{hunks.map((hunk, i) => (
				// The computed diff is never reordered, so the index is safe to use as the key
				<Fragment key={i}>
					{/* The lines of the visible text have no numbers in the file, so only separate the hunks */}
					{!isHtml && <div className="udiff-header">{hunk.header}</div>}
					{isHtml && i > 0 && <div className="udiff-header">⋯</div>}
					<DiffRows rows={hunk.rows} isNumbered={!isHtml} />
				</Fragment>
			))}
		</div>
	);
}
