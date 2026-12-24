import type { Anchor, DocumentDetail } from "@hikidashi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
	documentQuery,
	proposalFilesQuery,
	send,
	uploadBlob,
	useAction,
	versionQuery,
} from "./api.ts";
import { changesOf, type Change } from "./changes.ts";
import {
	editImage,
	editText,
	newImage,
	putDraft,
	replacedImage,
	toEdits,
	type Draft,
	type ImageFile,
} from "./drafts.ts";
import type { Box, FrameItem, FrameMode, ImageTarget } from "./frame-agent.ts";
import { CommentButton, CommentPanel, type Listed } from "./comment-panel.tsx";
import { History } from "./history.tsx";
import { useHold } from "./hold.ts";
import type { MarkdownHandle, MarkdownItem } from "./markdown/editor.tsx";
import { Notes, type Note, type NoteContext } from "./notes.tsx";
import { ErrorNote, Modal } from "./parts.tsx";
import { colorOf, ME, PeopleContext, peopleOf } from "./people.ts";
import { isStale, renderVersion, patchesOf, type Patch, type RenderedVersion } from "./render.ts";
import { navigate, routePath } from "./route.ts";
import { closeComments, openComments, useSide } from "./stored.ts";
import {
	DraftBar,
	FoldButton,
	Message,
	ModePicker,
	PaperButton,
	PickButton,
	Tools,
	usePaper,
	type WorkMode,
} from "./tools.tsx";
import { Frame, type FrameEvents, type FrameHandle } from "./viewer.tsx";

const MarkdownEditor = lazy(() => import("./markdown/editor.tsx"));

type Props = {
	version: number | undefined;
	/** 保存していない書き換えがある文書は、別の文書を見ている間も残しておく */
	visible: boolean;
	onDirty: (dirty: boolean) => void;
};

export function DocumentView({ id, ...props }: Props & { id: string }) {
	const { data, error } = useQuery(documentQuery(id));
	const title = data?.document.title;
	const { visible } = props;
	useEffect(() => {
		if (!visible) return undefined;
		document.title = title ? `hikidashi - ${title}` : "hikidashi";
		return () => {
			document.title = "hikidashi";
		};
	}, [title, visible]);
	if (error) {
		return (
			<main className="grid flex-1 place-items-center p-8" hidden={!visible}>
				<p role="alert">{error.message}</p>
			</main>
		);
	}
	return data ? <Review detail={data} {...props} /> : <Loading />;
}

const Loading = () => (
	<div className="grid flex-1 place-items-center">
		<span className="loading loading-dots text-base-content/40" aria-label="読み込み中" />
	</div>
);

function Review({ detail, version, visible, onDirty }: Props & { detail: DocumentDetail }) {
	const { document: doc } = detail;
	const { id, format, latestVersion } = doc;
	const isHtml = format === "html";
	const queryClient = useQueryClient();
	const frame = useRef<FrameHandle>(null);
	const editor = useRef<MarkdownHandle>(null);
	const saveButton = useRef<HTMLButtonElement>(null);
	const scroll = useRef(0);
	// HTML は資料の中の操作やリンクを使えるように、閲覧から始める
	const [work, setWork] = useState<WorkMode>(isHtml ? "view" : "edit");
	const isSuggesting = work === "suggest";
	const [picking, setPicking] = useState(false);
	/** 右上のボタンを畳んで、裏に隠れた本文を見えるようにしているか */
	const [isFolded, setFolded] = useState(false);
	const mode: FrameMode = picking ? "pick" : work === "view" ? "read" : "edit";
	const [paper, setPaper] = usePaper();
	const [active, setActive] = useState<string>();
	const [placement, setPlacement] = useState<{
		boxes: Record<string, Box>;
		contentRight: number;
		/** 変更の内容が、本文を見ても分からない提案 */
		unseen: string[];
	}>({
		boxes: {},
		contentRight: 0,
		unseen: [],
	});
	const [showHistory, setShowHistory] = useState(false);
	const isPanelOpen = useSide() === "comments";
	const [showChanges, setShowChanges] = useState(true);
	const [newAnchor, setNewAnchor] = useState<Anchor>();
	const [notice, setNotice] = useState<string>();
	/** HTML の書き換えと、差し替えか追加をした画像。Markdown の文章はエディタが持つ */
	const [drafts, setDrafts] = useState<Draft[]>([]);
	/** 描画を待たずに続けて届く書き換えを、取りこぼさないために持つ */
	const currentDrafts = useRef(drafts);
	const [textDrafts, setTextDrafts] = useState(0);
	/** HTML では書き換えの位置を保つため、保存していない間は表示する版を動かさない */
	const [pinned, setPinned] = useState<number>();
	const [redraw, setRedraw] = useState(0);
	/** 枠に読み込ませた HTML と、枠の中の今の状態。提案モードでは、読み直さずに一部だけを入れ替える */
	const [frameHtml, setFrameHtml] = useState<string>();
	const framePage = useRef<RenderedVersion>(undefined);
	/** 提案として記録し終え、枠の中を描き直す必要のある要素 */
	const recorded = useRef(new Set<number>());
	const [imageTarget, setImageTarget] = useState<number>();

	const shown = version ?? pinned ?? latestVersion;
	const readOnly = version !== undefined && version !== latestVersion;
	const people = useMemo(() => peopleOf(detail), [detail]);
	const pending = useMemo(
		() => (readOnly ? [] : detail.proposals.filter((p) => p.status === "pending")),
		[detail.proposals, readOnly],
	);
	const draftCount = isHtml
		? drafts.length
		: textDrafts + drafts.filter((d) => d.before !== "").length;
	const hasDrafts = draftCount > 0;

	const { data: loaded, error: loadError } = useQuery({
		...versionQuery(id, shown),
		// 読み込む間は前の表示を残し、画面がちらつかないようにする
		placeholderData: (previous) => previous,
	});
	const assets = useMemo(() => detail.proposals.flatMap((p) => p.assets), [detail.proposals]);
	const files = useQuery({
		...proposalFilesQuery(assets),
		placeholderData: (previous) => previous,
	});
	const page = useMemo(
		() => (isHtml && loaded && files.data ? renderVersion(loaded, pending, files.data) : undefined),
		[isHtml, loaded, files.data, pending],
	);
	useEffect(() => {
		const old = framePage.current;
		if (!page || page === old) return;
		// 書いている途中の要素は入れ替えず、書き終わってからまとめて反映する
		const isBusy = ({ hk }: Patch): boolean => {
			const block = page.blocks[hk];
			return drafts.some(
				({ range }) => block && range && block.start <= range.start && range.end <= block.end,
			);
		};
		const canPatch = isSuggesting || drafts.length > 0;
		if (old && canPatch && (old.html !== page.html || recorded.current.size > 0)) {
			const patches = patchesOf(old.html, page.html, recorded.current);
			if (patches?.some(isBusy)) return;
			if (patches) {
				frame.current?.post({ type: "hikidashi:patch", patches });
				recorded.current.clear();
				framePage.current = page;
				return;
			}
			// 読み直すと書き換えが失われるので、保存するまで待つ
			if (drafts.length > 0) return;
		}
		recorded.current.clear();
		framePage.current = page;
		if (old?.html !== page.html) {
			setFrameHtml(page.html);
			setRedraw((n) => n + 1);
		}
	}, [page, drafts, isSuggesting]);
	const stale = useMemo(
		() => new Set(pending.filter((p) => loaded && isStale(loaded.content, p)).map((p) => p.id)),
		[pending, loaded],
	);

	const { data: changes = NO_CHANGES } = useQuery({
		queryKey: ["changes", id, shown],
		staleTime: Number.POSITIVE_INFINITY,
		queryFn: () =>
			changesOf(
				detail,
				shown,
				async (v) => (await queryClient.fetchQuery(versionQuery(id, v))).content,
			),
	});
	const visibleChanges = showChanges ? changes : NO_CHANGES;

	const notes = useMemo((): Note[] => {
		const list: Note[] = [
			...detail.comments
				.filter((c) => c.resolvedAt === null)
				.map((comment): Note => ({ kind: "comment", id: comment.id, comment })),
			...pending.map((proposal): Note => ({ kind: "proposal", id: proposal.id, proposal })),
			...visibleChanges.map((change): Note => ({ kind: "change", id: change.id, change })),
		];
		if (newAnchor) list.push({ kind: "new", id: "new", anchor: newAnchor });
		return list;
	}, [detail.comments, pending, newAnchor, visibleChanges]);
	const closed = useMemo(() => closedNotes(detail), [detail]);

	const items = useMemo(
		() =>
			notes.flatMap((note): FrameItem[] => {
				if (note.kind === "new") return [{ id: note.id, color: ME, anchor: note.anchor }];
				if (note.kind === "change") {
					const { author, mine, anchor } = note.change;
					return [{ id: note.id, color: colorOf(people, author, mine), anchor, quiet: true }];
				}
				if (note.kind === "comment") {
					const { author, mine, anchor } = note.comment;
					return anchor ? [{ id: note.id, color: colorOf(people, author, mine), anchor }] : [];
				}
				const { proposal: p } = note;
				const base = { id: p.id, color: colorOf(people, p.author, p.mine) };
				const image = page?.images.findIndex((i) => p.assets.some((a) => a.ref === i.ref)) ?? -1;
				if (p.edit === null) return image < 0 ? [] : [{ ...base, image }];
				if (page?.marked.has(p.id)) return [base];
				// 本文に重ねられない提案は、対象の文章に印を付ける
				const quote = page?.quotes.get(p.id);
				return quote ? [{ ...base, anchor: { quote, prefix: "", suffix: "" } }] : [];
			}),
		[notes, page, people],
	);
	const markdownItems = useMemo(
		() =>
			notes.flatMap((note): MarkdownItem[] => {
				const { id: key } = note;
				if (note.kind === "new")
					return [{ id: key, color: ME, kind: "comment", anchor: note.anchor }];
				if (note.kind === "change") {
					const { author, mine, anchor, before } = note.change;
					return [
						{ id: key, color: colorOf(people, author, mine), kind: "change", anchor, before },
					];
				}
				if (note.kind === "comment") {
					const { author, mine, anchor } = note.comment;
					const color = colorOf(people, author, mine);
					return anchor ? [{ id: key, color, kind: "comment", anchor }] : [];
				}
				const { author, mine, edit, assets: images } = note.proposal;
				const base = { id: key, color: colorOf(people, author, mine) };
				if (edit) return [{ ...base, kind: "proposal", edit }];
				return images[0] ? [{ ...base, kind: "comment", image: images[0].ref }] : [];
			}),
		[notes, people],
	);
	const markdownImages = useMemo(() => {
		const added = new Map(assets.map((a) => [a.ref, files.data?.get(a.hash)?.url]));
		return (ref: string): string | undefined =>
			drafts.find((d) => d.image?.asset.ref === ref)?.image?.url ??
			loaded?.files.get(ref)?.url ??
			added.get(ref);
	}, [assets, files.data, drafts, loaded]);

	// 自分の提案は、本文の変更の印だけで示す。本文に示せないときは、取り消せるように一覧に出す
	const isTodo = (n: Note): boolean =>
		n.kind === "comment" ||
		(n.kind === "proposal" && !(n.proposal.mine && n.id in placement.boxes));
	/** 本文に場所のないもの。文書全体へのコメントと、対象が見つからないもの */
	const unplaced = notes.filter((n) => isTodo(n) && !(n.id in placement.boxes));
	const placed = notes
		.filter((n) => isTodo(n) && n.id in placement.boxes)
		.sort((a, b) => (placement.boxes[a.id]?.top ?? 0) - (placement.boxes[b.id]?.top ?? 0));

	const listed = [...placed, ...unplaced].map((note): Listed => {
		const quote = quoteOf(note);
		return { note, quote, lost: quote !== undefined && !(note.id in placement.boxes) };
	});

	// 見ている間に届いた AI のコメントや提案は、読んだものとして扱う
	const read = useAction(() => send("POST", `/api/documents/${id}/read`));
	const { mutate: markRead } = read;
	const [isForeground, setForeground] = useState(document.visibilityState === "visible");
	useEffect(() => {
		const update = (): void => setForeground(document.visibilityState === "visible");
		document.addEventListener("visibilitychange", update);
		return () => document.removeEventListener("visibilitychange", update);
	}, []);
	useEffect(() => {
		if (doc.unread > 0 && isForeground && visible) markRead();
	}, [doc.unread, isForeground, visible, markRead]);

	useEffect(() => {
		onDirty(hasDrafts);
		if (!hasDrafts) return undefined;
		const warn = (event: BeforeUnloadEvent): void => event.preventDefault();
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [hasDrafts, onDirty]);
	useEffect(() => {
		if (!notice) return undefined;
		const timer = setTimeout(() => setNotice(undefined), 5000);
		return () => clearTimeout(timer);
	}, [notice]);

	const change = (next: Draft[]): void => {
		currentDrafts.current = next;
		setDrafts(next);
		if (isHtml) setPinned(next.length > 0 ? shown : undefined);
	};
	/** 保存するか、提案として記録する。hks を渡すと、その要素の書き換えだけを対象にする */
	const save = useAction(async (hks: number[] | undefined) => {
		if (!loaded) return;
		await frame.current?.flush();
		const batch = editor.current?.beginSave();
		const taken = currentDrafts.current.filter(
			(d) => !hks || d.hk === undefined || hks.includes(d.hk),
		);
		try {
			const text = batch?.edits.map((e) => e.after).join("\n") ?? "";
			// 貼り付けたあとで消した画像は送らない
			const used = taken.filter((d) => isHtml || d.before !== "" || text.includes(d.after));
			for (const { image } of used) if (image) await uploadBlob(image.asset.hash, image.data);
			const body = toEdits(
				loaded.content,
				isHtml ? used : used.map((d) => ({ ...d, range: undefined })),
			);
			if (batch) body.edits.push(...batch.edits);
			if (body.edits.length + body.assets.length > 0)
				await send("POST", `/api/documents/${id}/${isSuggesting ? "suggestions" : "edits"}`, body);
			for (const { hk } of isSuggesting ? taken : [])
				if (hk !== undefined) recorded.current.add(hk);
			// 記録した提案が見えるようになってから、書き換えを取り除く
			if (isSuggesting) await queryClient.refetchQueries(documentQuery(id));
			if (isSuggesting) batch?.suggested();
			else batch?.saved();
		} catch (error) {
			batch?.failed();
			frame.current?.post({ type: "hikidashi:unlock" });
			throw error;
		}
		if (!isSuggesting) await queryClient.refetchQueries(documentQuery(id));
		change(currentDrafts.current.filter((d) => !taken.includes(d)));
		if (isSuggesting && isHtml && taken.some((d) => d.image)) redrawFrame();
	});
	const { isPending: isSaving, mutate: startSave } = save;
	const saveHold = useHold();
	const trySave = (): void => {
		if (hasDrafts && !isSaving) startSave(undefined);
	};
	/** 記録している間に、続けて書き終わった要素 */
	const [settled, setSettled] = useState<number[]>([]);
	/** 書きかけの提案を記録し終えたら切り替えるモード */
	const [nextWork, setNextWork] = useState<WorkMode>();
	const hasFailed = save.error !== null;
	useEffect(() => {
		if (isSaving) return;
		if (nextWork && (!hasDrafts || hasFailed)) {
			setNextWork(undefined);
			if (!hasDrafts) setWork(nextWork);
			return;
		}
		// 失敗したあとは、自動では繰り返さない
		if (!isSuggesting || hasFailed) return;
		if (hasDrafts && (nextWork || !visible)) startSave(undefined);
		else if (settled.length > 0) startSave(settled);
		if (settled.length > 0) setSettled([]);
	}, [settled, nextWork, hasDrafts, hasFailed, isSaving, isSuggesting, visible, startSave]);
	const changeMode = (next: WorkMode): void => {
		setPicking(false);
		if (next === work) return;
		if (next === "suggest" && hasDrafts) {
			setNotice(
				"保存していない書き換えがあります。保存するか捨ててから、提案に切り替えてください。",
			);
			return;
		}
		// 書きかけの提案は、記録してから切り替える
		if (isSuggesting) setNextWork(next);
		else setWork(next);
	};

	useEffect(() => {
		if (!visible) return undefined;
		const onKey = (event: KeyboardEvent): void => {
			if (!(event.metaKey || event.ctrlKey) || event.key !== "s" || event.defaultPrevented) return;
			event.preventDefault();
			if (hasDrafts && !isSaving) startSave(undefined);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [visible, hasDrafts, isSaving, startSave]);

	const redrawFrame = (): void => {
		framePage.current = undefined;
		recorded.current.clear();
		setFrameHtml(page?.html);
		setRedraw((n) => n + 1);
	};
	const discard = (): void => {
		change([]);
		save.reset();
		editor.current?.discard();
		redrawFrame();
	};
	const uneditable = (): void =>
		setNotice(
			"この文字はスクリプトが作ったものなので、直接は書き換えられません。コメントで AI に伝えてください。",
		);
	const addImage = async (target: ImageTarget, file: ImageFile): Promise<void> => {
		const current = framePage.current;
		if (!loaded || !current) return;
		const draft = await editImage(current, target, file);
		if (!draft?.image) return uneditable();
		change(putDraft(currentDrafts.current, draft));
		frame.current?.post({ type: "hikidashi:image", target, url: draft.image.url });
		if (isSuggesting) setSettled((old) => [...old, -1]);
	};
	const addMarkdownImage = async (
		file: ImageFile,
		replaced: string | undefined,
	): Promise<string | undefined> => {
		if (replaced !== undefined) {
			const draft = await replacedImage(replaced, file);
			change(putDraft(currentDrafts.current, draft));
			return undefined;
		}
		const { image, markup } = await newImage("markdown", file);
		const draft = { key: `new:${image.asset.ref}`, before: "", after: markup, image };
		change(putDraft(currentDrafts.current, draft));
		return markup;
	};
	const activate = (next: string): void => {
		setActive(next);
		frame.current?.post({ type: "hikidashi:reveal", id: next });
		editor.current?.reveal(next);
	};
	const step = (by: 1 | -1): void => {
		const at = placed.findIndex((n) => n.id === active);
		const next = at === -1 ? (by === 1 ? 0 : placed.length - 1) : at + by;
		const note = placed.at(next % placed.length);
		if (note) activate(note.id);
	};
	const closeNote = (): void => {
		setActive(undefined);
		setNewAnchor(undefined);
	};
	const startComment = (anchor: Anchor): void => {
		setNewAnchor(anchor);
		setActive("new");
		setPicking(false);
	};
	// 書きかけのコメントは、本文をクリックしただけでは閉じない
	const select = (next: string | undefined): void => {
		// 文章を直そうとして押したときに、続きの文がコメントで隠れないようにする
		const isEditing = !isHtml && work !== "view" && !isPanelOpen;
		if (isEditing && detail.comments.some((c) => c.id === next)) return;
		if (next !== undefined) setActive(next);
		else if (active !== "new") setActive(undefined);
	};
	const locate = (
		boxes: Record<string, Box>,
		contentRight: number,
		unseen: string[] = [],
	): void => {
		const next = { boxes, contentRight, unseen };
		setPlacement((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
	};

	const events: FrameEvents = {
		onComment: startComment,
		onLocated: locate,
		onSelect: select,
		onScroll: (y) => {
			scroll.current = y;
		},
		// 書き換えのモードにしていない間は、資料のスクリプトが送ってきても無視する
		onEdit: (message) => {
			const current = framePage.current;
			if (mode !== "edit" || !loaded || !current) return;
			const next = editText(currentDrafts.current, loaded.content, current, message);
			if (next) change(next);
			else {
				uneditable();
				const { hk, index } = message;
				frame.current?.post({ type: "hikidashi:revert", hk, index });
			}
		},
		// 資料のスクリプトも送れるので、保存まではせず、ボタンを選ぶだけにする
		onSaveKey: () => {
			if (mode !== "edit" || isSuggesting) return;
			setFolded(false);
			requestAnimationFrame(() => {
				// 資料に向けて打っている途中の Enter や空白で、保存してしまわないようにする
				saveHold.hold();
				saveButton.current?.focus();
			});
		},
		onSettled: (hks) => isSuggesting && !hasFailed && setSettled((old) => [...old, ...hks]),
		onEditImage: (image) => mode === "edit" && setImageTarget(image),
		onDrop: (target, file) => {
			if (mode === "edit") void addImage(target, file);
		},
		onUneditable: () => mode === "edit" && uneditable(),
	};

	const failure = loadError ?? files.error;
	const context: NoteContext = {
		documentId: id,
		version: loaded,
		proposalFiles: files.data,
		stale,
		readOnly,
		isInText: ({ id: key, edit }) =>
			// HTML の資料はスクリプトや CSS で本文の印を変えられるので、必ずカードにも出す
			!isHtml && edit !== null && key in placement.boxes && !placement.unseen.includes(key),
		onClose: closeNote,
	};
	const overlay = (
		<Notes
			// 一覧を開いている間は、同じものを二重に出さない
			notes={isPanelOpen ? notes.filter((n) => !isTodo(n)) : notes}
			boxes={placement.boxes}
			contentRight={placement.contentRight}
			active={active}
			onActivate={setActive}
			context={context}
		/>
	);

	return (
		<PeopleContext value={people}>
			<main className={`relative min-w-0 flex-1 ${visible ? "flex" : "hidden"}`}>
				<div className="relative flex min-w-0 flex-1 flex-col">
					{failure ? (
						<div className="p-6">
							<ErrorNote error={failure} />
						</div>
					) : isHtml && page && frameHtml !== undefined ? (
						<Frame
							key={redraw}
							ref={frame}
							html={frameHtml}
							title={doc.title}
							// 保存している間に書いたものは残せないので、終わるまで待ってもらう
							mode={isSaving && !isSuggesting ? "read" : mode}
							suggesting={isSuggesting}
							items={items}
							active={active}
							scrollTo={scroll.current}
							events={events}
						>
							{overlay}
						</Frame>
					) : !isHtml && loaded && files.data ? (
						<Suspense fallback={<Loading />}>
							<MarkdownEditor
								ref={editor}
								content={loaded.content}
								readOnly={readOnly || work === "view"}
								canComment={!readOnly}
								suggesting={isSuggesting}
								onSettled={() => !hasFailed && trySave()}
								items={markdownItems}
								active={active}
								images={markdownImages}
								background={paper}
								onLocated={locate}
								onSelect={select}
								onComment={startComment}
								onDrafts={(hunks) => setTextDrafts(hunks.length)}
								onNotice={setNotice}
								onSave={trySave}
								onImage={addMarkdownImage}
							>
								{overlay}
							</MarkdownEditor>
						</Suspense>
					) : (
						<Loading />
					)}
					<div className="pointer-events-none absolute top-[17px] right-5 z-20 flex flex-col items-end gap-2 *:pointer-events-auto">
						<div className="flex gap-2">
							{!isFolded && (
								<Tools
									version={shown}
									latest={latestVersion}
									onLatest={readOnly ? () => navigate(routePath(id)) : undefined}
									onHistory={() => setShowHistory(true)}
								>
									<ModePicker mode={work} onChange={changeMode} />
									{isHtml ? (
										<PickButton active={picking} onClick={() => setPicking(!picking)} />
									) : (
										<PaperButton color={paper} onChange={setPaper} />
									)}
								</Tools>
							)}
							{!isFolded && !isPanelOpen && (
								<CommentButton
									count={listed.length}
									open={false}
									onClick={openComments}
									onStep={placed.length > 0 ? step : undefined}
								/>
							)}
							<FoldButton
								folded={isFolded}
								drafts={isSuggesting ? 0 : draftCount}
								onChange={setFolded}
							/>
						</div>
						{/* 提案モードでは自動で記録するので、記録に失敗したときだけ出す */}
						{hasDrafts && (save.error || (!isSuggesting && !isFolded)) && (
							<DraftBar
								count={draftCount}
								suggesting={isSuggesting}
								drafts={drafts.filter((d) => isHtml || d.before !== "")}
								outdated={shown !== latestVersion}
								saving={isSaving}
								error={save.error}
								saveRef={saveButton}
								held={saveHold.held}
								onSave={() => !saveHold.isHeld() && trySave()}
								onOtherKey={() => saveHold.isHeld() && saveHold.hold()}
								onDiscard={discard}
							/>
						)}
						{notice && <Message live>{notice}</Message>}
						{!notice && picking && !isFolded && (
							<Message>コメントを付ける図、表、画像などをクリックします。</Message>
						)}
					</div>
				</div>
				{isPanelOpen && (
					<CommentPanel
						open={listed}
						closed={closed}
						active={active}
						onSelect={activate}
						onStep={placed.length > 0 ? step : undefined}
						onClose={closeComments}
						context={context}
					/>
				)}
			</main>
			{showHistory && (
				<History
					detail={detail}
					shown={shown}
					changes={changes.length}
					showChanges={showChanges}
					onShowChanges={setShowChanges}
					onClose={() => setShowHistory(false)}
				/>
			)}
			{imageTarget !== undefined && (
				<ImagePicker
					onClose={() => setImageTarget(undefined)}
					onPick={async (file) => {
						setImageTarget(undefined);
						const data = await file.arrayBuffer();
						await addImage({ image: imageTarget }, { name: file.name, mime: file.type, data });
					}}
				/>
			)}
		</PeopleContext>
	);
}

const NO_CHANGES: Change[] = [];

/** 対象の文章か図の名前。文書全体へのコメントなら undefined */
function quoteOf(note: Note): string | undefined {
	if (note.kind === "comment") {
		const { anchor } = note.comment;
		return anchor ? (anchor.element?.label ?? anchor.quote) : undefined;
	}
	if (note.kind !== "proposal") return undefined;
	const { edit, assets } = note.proposal;
	return edit
		? edit.before.replace(/<[^>]*>/g, "").trim() || "文章の追加"
		: (assets[0]?.ref ?? "画像");
}

function closedNotes(detail: DocumentDetail): Note[] {
	const list: Array<{ at: number; note: Note }> = [];
	for (const comment of detail.comments) {
		if (comment.resolvedAt === null) continue;
		list.push({ at: comment.resolvedAt, note: { kind: "comment", id: comment.id, comment } });
	}
	for (const proposal of detail.proposals) {
		if (proposal.decidedAt === null || proposal.mine) continue;
		list.push({ at: proposal.decidedAt, note: { kind: "proposal", id: proposal.id, proposal } });
	}
	return list.sort((a, b) => b.at - a.at).map((x) => x.note);
}

function ImagePicker({
	onClose,
	onPick,
}: {
	onClose: () => void;
	onPick: (file: File) => Promise<void>;
}) {
	return (
		<Modal title="画像を差し替える" onClose={onClose}>
			<input
				type="file"
				accept="image/*"
				aria-label="新しい画像"
				className="file-input w-full"
				onChange={(event) => {
					const file = event.target.files?.[0];
					if (file) void onPick(file);
				}}
			/>
			<div className="modal-action">
				<button type="button" className="btn btn-ghost" onClick={onClose}>
					やめる
				</button>
			</div>
		</Modal>
	);
}
