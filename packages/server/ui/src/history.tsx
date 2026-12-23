import type { DocumentDetail, VersionSummary } from "@hikidashi/core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { versionQuery } from "./api.ts";
import { compare } from "./changes.ts";
import { Author, Change, ErrorNote, Modal, Time } from "./parts.tsx";
import { navigate, routePath } from "./route.ts";

const KINDS = { create: "作成", push: "送信", edit: "書き換え", proposal: "提案を承認" };

export function History({
	detail,
	shown,
	changes,
	showChanges,
	onShowChanges,
	onClose,
}: {
	detail: DocumentDetail;
	shown: number;
	/** 本文に色を付けている、前の版からの変更の数 */
	changes: number;
	showChanges: boolean;
	onShowChanges: (show: boolean) => void;
	onClose: () => void;
}) {
	return (
		<Modal title="履歴" onClose={onClose} wide>
			{changes > 0 && (
				<label className="mb-2 flex cursor-pointer items-center gap-2 text-[0.8125rem]">
					<input
						type="checkbox"
						className="checkbox checkbox-xs"
						checked={showChanges}
						onChange={(event) => onShowChanges(event.target.checked)}
					/>
					前の版からの変更（{changes}か所）を、本文に色で示す
				</label>
			)}
			<ol className="max-h-[60vh] divide-y divide-base-300 overflow-y-auto">
				{detail.versions.map((v) => (
					<VersionItem
						key={v.version}
						detail={detail}
						version={v}
						shown={shown}
						onClose={onClose}
					/>
				))}
			</ol>
			<div className="modal-action">
				<button type="button" className="btn btn-ghost" onClick={onClose}>
					閉じる
				</button>
			</div>
		</Modal>
	);
}

function VersionItem({
	detail,
	version: v,
	shown,
	onClose,
}: {
	detail: DocumentDetail;
	version: VersionSummary;
	shown: number;
	onClose: () => void;
}) {
	const { id, latestVersion } = detail.document;
	const [open, setOpen] = useState(false);
	return (
		<li className="py-3">
			<div className="flex items-center gap-3 text-xs">
				<span className="w-10 text-[0.8125rem] font-semibold tabular-nums">版{v.version}</span>
				<span className="w-20 shrink-0">{KINDS[v.kind]}</span>
				<span className="min-w-0 flex-1">
					<Author name={v.actor} mine={v.kind !== "push"} />
				</span>
				<span className="text-base-content/60">
					<Time at={v.createdAt} />
				</span>
				{v.version > 1 && (
					<button
						type="button"
						className="btn btn-xs font-normal"
						aria-expanded={open}
						onClick={() => setOpen(!open)}
					>
						{open ? "差分を閉じる" : `版${v.version - 1}との差分`}
					</button>
				)}
				<button
					type="button"
					className="btn btn-xs font-normal"
					disabled={v.version === shown}
					onClick={() => {
						navigate(routePath(id, v.version === latestVersion ? undefined : v.version));
						onClose();
					}}
				>
					{v.version === shown ? "表示中" : "この版を見る"}
				</button>
			</div>
			{open && <Differences detail={detail} version={v.version} />}
		</li>
	);
}

function Differences({ detail, version }: { detail: DocumentDetail; version: number }) {
	const { id, format } = detail.document;
	const before = useQuery(versionQuery(id, version - 1));
	const after = useQuery(versionQuery(id, version));
	const changes = useQuery({
		queryKey: ["difference", id, version],
		enabled: before.data !== undefined && after.data !== undefined,
		staleTime: Number.POSITIVE_INFINITY,
		queryFn: () => compare(before.data?.content ?? "", after.data?.content ?? "", format),
	});
	const error = before.error ?? after.error ?? changes.error;
	if (error) return <ErrorNote error={error} />;
	if (!changes.data) {
		return <span className="loading loading-dots loading-xs mt-2 block" aria-label="読み込み中" />;
	}
	if (changes.data.length === 0) {
		return (
			<p className="mt-2 text-xs leading-relaxed text-base-content/70">
				文章の変更はありません（タグ、スタイル、スクリプト、画像だけの変更です）。
			</p>
		);
	}
	return (
		<div className="mt-3 flex flex-col gap-2">
			{changes.data.map((c, i) => (
				// 計算した差分は並びが変わらないので、位置を key にしてよい
				<Change key={i} before={c.before} after={c.after} />
			))}
		</div>
	);
}
