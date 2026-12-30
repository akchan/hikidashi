import {
	followChanges,
	MAX_ITEM_BYTES,
	type Anchor,
	type DocumentDetail,
	type SaveEdits,
} from "@hikidashi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	ApiError,
	documentQuery,
	proposalFilesQuery,
	send,
	uploadBlob,
	useAction,
	versionQuery,
	type LoadedVersion,
	type Connection,
} from "./api.ts";
import { ConnectionNote, LoginHelp } from "./connection.tsx";
import { changesIn, changesOf, type Change } from "./changes.ts";
import {
	blockIn,
	editImage,
	editsSince,
	editText,
	keep,
	placeable,
	newImage,
	proposalsIn,
	putDraft,
	replacedImage,
	toEdits,
	unsavedOf,
	type Draft,
	type ImageFile,
	type Kept,
} from "./drafts.ts";
import type { Box, Caret, FrameItem, FrameMode, ImageTarget } from "./frame-agent.ts";
import { CommentButton, CommentPanel, type Listed } from "./comment-panel.tsx";
import { Connectors } from "./connectors.tsx";
import { History, previousOf } from "./history.tsx";
import { count, elementName, t, titleOf } from "./i18n.ts";
import { paperLook, type Look } from "./look.ts";
import type { MarkdownHandle, MarkdownItem } from "./markdown/editor.tsx";
import { Notes, type Note, type NoteContext, type SelectedRange } from "./notes.tsx";
import { ErrorNote, Modal } from "./parts.tsx";
import { colorOf, ME, PeopleContext, peopleOf } from "./people.ts";
import { isStale, renderVersion, patchesOf, type Patch, type RenderedVersion } from "./render.ts";
import { navigate, routePath } from "./route.ts";
import { closeComments, openComments, useSide, useStored } from "./stored.ts";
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
import { Frame, type FrameEvents, type FrameHandle, type Placement } from "./viewer.tsx";

const MarkdownEditor = lazy(() => import("./markdown/editor.tsx"));

type Props = {
	version: number | undefined;
	/** A document with unsaved edits is kept while another document is being viewed */
	visible: boolean;
	/** Whether to show in the content what the version changed */
	comparing: boolean;
	connection: Connection;
	onDirty: (dirty: Dirty | undefined) => void;
	/** Called with the colors of the document while it is visible */
	onLook: (id: string, look: Look) => void;
};
/** Edits are saved automatically, so they stay unsaved only for a moment, or if saving fails */
export type Dirty = "unsaved" | "failed";

/** Save when the user has stopped typing for this long, or has been typing for this long */
const IDLE = 2000;
const LONGEST = 10_000;
/** How often to try again while the server cannot be reached */
const RETRY = 5000;
type Attempt = {
	body: SaveEdits;
	onDone: (result: unknown) => Promise<void>;
	/** The server did not carry it out */
	onRefused: () => void;
};
/** Whether the same request could succeed later */
const isTemporary = (error: unknown): boolean =>
	error instanceof ApiError && (error.status === 0 || error.status >= 500);

export function DocumentView({ id, ...props }: Props & { id: string }) {
	const { data, error } = useQuery(documentQuery(id));
	const title = data && titleOf(data.document);
	const { visible, onDirty } = props;
	const [isDirty, setDirty] = useState(false);
	const markDirty = useCallback(
		(dirty: Dirty | undefined): void => {
			setDirty(dirty !== undefined);
			onDirty(dirty);
		},
		[onDirty],
	);
	useEffect(() => {
		if (!visible) return undefined;
		document.title = title ? `hikidashi - ${title}` : "hikidashi";
		return () => {
			document.title = "hikidashi";
		};
	}, [title, visible]);
	const isGone = error instanceof ApiError && error.status === 404;
	const needsLogin = error instanceof ApiError && error.status === 401;
	// Keep the content on screen if only reloading failed, so that unsaved edits are not lost
	if (error && (!data || (isGone && !isDirty))) {
		return (
			<main className="grid flex-1 place-items-center p-8" hidden={!visible}>
				<div className="max-w-md text-sm">
					<p role="alert" className="mb-2 text-base">
						{error.message}
					</p>
					{needsLogin && <LoginHelp />}
				</div>
			</main>
		);
	}
	const problem = isGone
		? t(
				"この文書はほかの場所で削除されたので、保存できません。残したい文章は、コピーして別の場所に貼り付けてください。",
				"This document was deleted somewhere else, so it cannot be saved. Copy any text you want to keep and paste it elsewhere.",
			)
		: // The note at the top right already says so
			needsLogin
			? undefined
			: error?.message;
	return data ? (
		<Review detail={data} {...props} onDirty={markDirty} problem={problem} />
	) : (
		<Loading />
	);
}

const Loading = () => (
	<div className="grid flex-1 place-items-center">
		<span
			className="loading loading-dots text-base-content/40"
			aria-label={t("読み込み中", "Loading")}
		/>
	</div>
);

/** Returns the last value that was available */
function useLast<T>(value: T | undefined): T | undefined {
	const [last, setLast] = useState(value);
	if (value !== undefined && value !== last) setLast(value);
	return value ?? last;
}

function Review({
	detail,
	version,
	visible,
	comparing,
	connection,
	onDirty,
	onLook,
	problem,
}: Props & {
	detail: DocumentDetail;
	/** Why the latest state could not be loaded */
	problem: string | undefined;
}) {
	const { document: doc } = detail;
	const { id, format, latestVersion } = doc;
	const isHtml = format === "html";
	const queryClient = useQueryClient();
	const frame = useRef<FrameHandle>(null);
	const editor = useRef<MarkdownHandle>(null);
	const scroll = useRef(0);
	// Start HTML documents in view mode so that their own controls and links can be used
	const [work, setWork] = useState<WorkMode>(isHtml ? "view" : "edit");
	const isSuggesting = work === "suggest";
	const [picking, setPicking] = useState(false);
	/** Whether the buttons at the top right are folded to reveal the content behind them */
	const [folded, storeFolded] = useStored("hikidashi:folded");
	const isFolded = folded === "true";
	const setFolded = (value: boolean): void => storeFolded(String(value));
	const mode: FrameMode = picking ? "pick" : work === "view" ? "read" : "edit";
	const [paper, setPaper] = usePaper();
	const [frameLook, setFrameLook] = useState<Look>();
	const look = useMemo(() => (isHtml ? frameLook : paperLook(paper)), [isHtml, frameLook, paper]);
	useEffect(() => {
		if (visible && look) onLook(id, look);
	}, [visible, look, id, onLook]);
	const [active, setActive] = useState<string>();
	const [placement, setPlacement] = useState<Placement>({ boxes: {}, contentRight: 0 });
	const [showHistory, setShowHistory] = useState(false);
	const isPanelOpen = useSide() === "comments";
	/**
	 * Whether to highlight changes that are already in the content. Off at first, so that only what
	 * needs a decision stands out
	 */
	const [showChanges, setShowChanges] = useState(false);
	const [newAnchor, setNewAnchor] = useState<Anchor>();
	const batches = useRef(0);
	/** Proposals opened together from the selected range */
	const [batch, setBatch] = useState<{ id: string; ids: string[]; range: SelectedRange }>();
	const [notice, setNotice] = useState<string>();
	/** Whether a new version changed the text that the user was editing. Shown until it is closed */
	const [hasOverlap, setOverlap] = useState(false);
	/** What was just approved, rejected, or marked as done, and how to undo it */
	const [done, setDone] = useState<{ message: string; undo: () => Promise<unknown> }>();
	const undo = useAction((run: () => Promise<unknown>) => run());
	/**
	 * HTML edits, and images that were replaced or added. The editor holds the text of Markdown
	 * documents
	 */
	const [drafts, setDrafts] = useState<Draft[]>([]);
	/** Kept so that edits arriving in quick succession, before the next render, are not lost */
	const currentDrafts = useRef(drafts);
	const [textDrafts, setTextDrafts] = useState(0);
	/** Whether a table cell holds typed text that textDrafts does not count yet */
	const [isTyping, setTyping] = useState(false);
	/**
	 * For HTML, keep showing the same version while the user edits it, so that saving does not
	 * interrupt the typing. drafts has every edit to it, including those that have been saved
	 */
	const [newestKept, setNewestKept] = useState<Kept>();
	const currentKept = useRef(newestKept);
	const setKept = (next: Kept | undefined): void => {
		currentKept.current = next;
		setNewestKept(next);
	};
	const [redraw, setRedraw] = useState(0);
	/** Counts the times that the frame finished what a reload had to wait for */
	const [idles, setIdles] = useState(0);
	/**
	 * The HTML loaded into the frame, and the current state inside it. In suggestion mode, only parts
	 * are replaced, without reloading
	 */
	const [frameHtml, setFrameHtml] = useState<string>();
	const framePage = useRef<RenderedVersion>(undefined);
	/** The version that framePage was made from */
	const frameVersion = useRef<LoadedVersion>(undefined);
	/** Elements that have been recorded as proposals and need to be redrawn in the frame */
	const recorded = useRef(new Set<number>());
	/** Number of patches sent to the frame since it was loaded */
	const patchCount = useRef(0);
	/** Waiting for the frame to send the unsaved edits again after a patch */
	const [isPatching, setPatching] = useState(false);
	/** Where to put the caret back after reloading the content while the user was typing */
	const caret = useRef<Caret>(undefined);
	const [imageTarget, setImageTarget] = useState<number>();

	const shown = version ?? latestVersion;
	const readOnly = version !== undefined && version !== latestVersion;
	const isLatest = version === undefined;
	const people = useMemo(() => peopleOf(detail), [detail]);
	const pending = useMemo(
		() => (readOnly ? [] : detail.proposals.filter((p) => p.status === "pending")),
		[detail.proposals, readOnly],
	);
	const unsaved = useMemo(
		() => (isHtml ? unsavedOf(newestKept?.saved ?? [], drafts) : drafts),
		[isHtml, newestKept, drafts],
	);
	const draftCount = isHtml
		? unsaved.length
		: Math.max(textDrafts, isTyping ? 1 : 0) + drafts.filter((d) => d.before !== "").length;
	/** Whether a save may or may not have reached the server */
	const [isUnanswered, setUnanswered] = useState(false);
	const hasDrafts = draftCount > 0 || isUnanswered;
	/** Waiting for recorded proposals to be drawn. What was typed since then is sent after that */
	const [isRedrawing, setRedrawing] = useState(false);
	/** Whether the frame still shows images that have been recorded as proposals */
	const hasOldImages = useRef(false);
	const isUnsettled = hasDrafts || isPatching || isRedrawing;

	const shownVersion = useQuery({
		...versionQuery(id, shown),
		// Keep the previous display while loading so that the screen does not flicker
		placeholderData: (previous) => previous,
	});
	// If loading a new version fails, the query has no data, so keep the previous one
	const loaded = useLast(shownVersion.data);
	const assets = useMemo(() => detail.proposals.flatMap((p) => p.assets), [detail.proposals]);
	const proposed = useQuery({
		...proposalFilesQuery(assets),
		placeholderData: (previous) => previous,
	});
	const files = useLast(proposed.data);
	/** The kept version, and the proposals in it, unless the latest version has to be shown */
	const kept = useMemo(() => {
		// The positions of the proposals are for the version that the UI knows
		const now = newestKept && latestVersion < newestKept.version ? newestKept.previous : newestKept;
		if (!isHtml || !loaded || !now) return undefined;
		// Suggestion mode shows the latest version once everything has been recorded
		if (isSuggesting)
			return drafts.length > 0 && now.saved.length === 0
				? { shown: now.shown, proposals: pending }
				: undefined;
		if (work !== "edit" || loaded.version > now.version) return undefined;
		if (now.isOutdated && loaded.version === now.version) return undefined;
		const proposals = proposalsIn(now, pending);
		return proposals && { shown: now.shown, proposals };
	}, [isHtml, isSuggesting, work, loaded, newestKept, latestVersion, pending, drafts.length]);
	const source = kept?.shown ?? loaded;
	const inSource = kept?.proposals ?? pending;
	/** While an older version stays on screen, it still contains the approvals undone after it */
	const drawn = useMemo(() => {
		const from = source?.version ?? latestVersion;
		const undone = new Set(
			detail.versions
				.filter((v) => v.version > from)
				.flatMap((v) => v.edits.map((e) => e.undoes))
				.flatMap((u) => (u && u.version <= from ? [u.proposal] : [])),
		);
		return inSource.filter((p) => !undone.has(p.id));
	}, [detail.versions, inSource, source, latestVersion]);
	const page = useMemo(
		() => (isHtml && source && files ? renderVersion(source, drawn, files) : undefined),
		[isHtml, source, files, drawn],
	);
	const stale = useMemo(
		() => new Set(pending.filter((p) => loaded && isStale(loaded.content, p)).map((p) => p.id)),
		[pending, loaded],
	);
	/** Proposals the user has already been told about */
	const [knownStale, setKnownStale] = useState<ReadonlySet<string>>(new Set());
	// While a new version is loading, the proposals already have positions in it, but the content does
	// not match them yet
	const isCurrent = loaded?.version === latestVersion;
	const newStale = isCurrent ? [...stale].filter((key) => !knownStale.has(key)).length : 0;

	const loadContent = async (v: number): Promise<string> =>
		(await queryClient.fetchQuery(versionQuery(id, v))).content;
	const { data: changes = NO_CHANGES } = useQuery({
		queryKey: ["changes", id, shown],
		staleTime: Number.POSITIVE_INFINITY,
		// Do not remove the highlights for a moment after every save
		placeholderData: (previous) => previous,
		queryFn: () => changesOf(detail, shown, loadContent),
	});
	const compared = previousOf(detail, shown);
	const isComparing = comparing && compared !== undefined;
	const comparison = useQuery({
		queryKey: ["comparison", id, compared, shown],
		enabled: isComparing,
		staleTime: Number.POSITIVE_INFINITY,
		placeholderData: (previous) => previous,
		queryFn: () =>
			compared === undefined ? NO_CHANGES : changesIn(detail, compared, shown, loadContent),
	});
	const stopComparing = (): void => navigate(routePath(id, version));
	/** Without a push, all of the text is the user's, so only what the AIs changed is highlighted */
	const hasPush = detail.versions.some((v) => v.kind === "push" && v.version <= shown);
	const visibleChanges = isComparing
		? (comparison.data ?? NO_CHANGES)
		: showChanges
			? changes
			: NO_CHANGES;

	const notes = useMemo((): Note[] => {
		const list: Note[] = [
			...detail.comments
				.filter((c) => c.resolvedAt === null)
				.map((comment): Note => ({ kind: "comment", id: comment.id, comment })),
			...pending.map((proposal): Note => ({ kind: "proposal", id: proposal.id, proposal })),
			...visibleChanges.map((change): Note => ({ kind: "change", id: change.id, change })),
		];
		if (newAnchor) list.push({ kind: "new", id: "new", anchor: newAnchor });
		const proposals = pending.filter((p) => batch?.ids.includes(p.id));
		if (batch && proposals.length > 0)
			list.push({ kind: "batch", id: batch.id, proposals, range: batch.range });
		return list;
	}, [detail.comments, pending, newAnchor, visibleChanges, batch]);
	const pendingIds = useMemo(() => new Set(pending.map((p) => p.id)), [pending]);
	const closed = useMemo(() => closedNotes(detail), [detail]);

	const items = useMemo(
		() =>
			notes.flatMap((note): FrameItem[] => {
				if (note.kind === "new")
					return [{ id: note.id, color: ME, anchor: note.anchor, isComment: true }];
				if (note.kind === "batch") return [];
				if (note.kind === "change") {
					const { author, mine, anchor } = note.change;
					return [{ id: note.id, color: colorOf(people, author, mine), anchor }];
				}
				if (note.kind === "comment") {
					const { author, mine, anchor } = note.comment;
					const color = colorOf(people, author, mine);
					return [{ id: note.id, color, ...(anchor ? { anchor } : {}), isComment: true }];
				}
				const { proposal: p } = note;
				const base = { id: p.id, color: colorOf(people, p.author, p.mine) };
				const image = page?.images.findIndex((i) => p.assets.some((a) => a.ref === i.ref)) ?? -1;
				if (p.edit === null) return image < 0 ? [] : [{ ...base, image }];
				if (page?.marked.has(p.id)) return [base];
				// If a proposal cannot be shown over the content, mark its target text instead
				const { quote, element } = page?.places.get(p.id) ?? {};
				if (!quote && element === undefined) return [];
				return [
					{
						...base,
						...(quote ? { anchor: { quote, prefix: "", suffix: "" } } : {}),
						...(element === undefined ? {} : { element }),
					},
				];
			}),
		[notes, page, people],
	);
	const markdownItems = useMemo(
		() =>
			notes.flatMap((note): MarkdownItem[] => {
				const { id: key } = note;
				if (note.kind === "new")
					return [{ id: key, color: ME, kind: "comment", anchor: note.anchor }];
				if (note.kind === "batch") return [];
				if (note.kind === "change") {
					const { author, mine, anchor, before, revert } = note.change;
					const color = colorOf(people, author, mine);
					return [
						{ id: key, color, kind: "change", anchor, before, ...(revert ? { edit: revert } : {}) },
					];
				}
				if (note.kind === "comment") {
					const { author, mine, anchor } = note.comment;
					const color = colorOf(people, author, mine);
					return [{ id: key, color, kind: "comment", ...(anchor ? { anchor } : {}) }];
				}
				const { author, mine, edit, assets: images } = note.proposal;
				const base = { id: key, color: colorOf(people, author, mine) };
				if (edit) return [{ ...base, kind: "proposal", edit }];
				return images[0] ? [{ ...base, kind: "image", image: images[0].ref }] : [];
			}),
		[notes, people],
	);
	const markdownImages = useMemo(() => {
		const added = new Map(assets.map((a) => [a.ref, files?.get(a.hash)?.url]));
		return (ref: string): string | undefined =>
			drafts.find((d) => d.image?.asset.ref === ref)?.image?.url ??
			loaded?.files.get(ref)?.url ??
			added.get(ref) ??
			(/^data:image\//i.test(ref) ? ref : undefined);
	}, [assets, files, drafts, loaded]);

	const isTodo = (n: Note): boolean => n.kind === "comment" || n.kind === "proposal";
	/** Items whose target cannot be found in the content */
	const unplaced = notes.filter((n) => isTodo(n) && !(n.id in placement.boxes));
	const placed = notes
		.filter((n) => isTodo(n) && n.id in placement.boxes)
		// A title that stays at the top of the screen has no fixed place among the other items
		.sort(
			(a, b) =>
				Number(isOnWhole(b)) - Number(isOnWhole(a)) ||
				(placement.boxes[a.id]?.top ?? 0) - (placement.boxes[b.id]?.top ?? 0),
		);

	/** Items without a place can be shown only in the list */
	const steps = isPanelOpen ? [...placed, ...unplaced] : placed;
	const listed = [...placed, ...unplaced].map((note): Listed => {
		const quote = quoteOf(note);
		const isLost =
			note.kind === "proposal"
				? stale.has(note.id)
				: quote !== undefined && !(note.id in placement.boxes);
		return { note, quote, lost: isLost };
	});

	// Treat comments and proposals from an AI that arrive while the document is open as read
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
		if (!notice) return undefined;
		const timer = setTimeout(() => setNotice(undefined), 5000);
		return () => clearTimeout(timer);
	}, [notice]);
	useEffect(() => {
		if (!done) return undefined;
		const timer = setTimeout(() => setDone(undefined), 8000);
		return () => clearTimeout(timer);
	}, [done]);

	const change = (next: Draft[]): void => {
		currentDrafts.current = next;
		setDrafts(next);
		if (!isHtml) return;
		const { current: now } = currentKept;
		const { current: from } = frameVersion;
		if (!isSuggesting) {
			if (unsavedOf(now?.saved ?? [], next).length > 0) saveSoon();
		} else if (next.length === 0) setKept(undefined);
		else if (!now && from) setKept(keep(from));
	};
	/**
	 * Saves the edits or records them as proposals. If hks is given, only the edits to those elements
	 * are included
	 */
	const isBusy = useRef(false);
	/** Kept while trying again, so that the message does not flicker */
	const [saveError, setSaveError] = useState<Error>();
	if (saveError && !hasDrafts) setSaveError(undefined);
	/** The newest version that the UI knew when it started the save that failed */
	const failedVersion = useRef<number>(undefined);
	const save = useAction(async (hks: number[] | undefined) => {
		// A second call can arrive before isPending is updated, and would save the same edits twice
		if (!loaded || isBusy.current) return;
		isBusy.current = true;
		stopTimer();
		try {
			if (attempt.current)
				await sendAttempt().catch((error: unknown) => {
					// If the server refused it, make a new request from the current state
					if (attempt.current) throw error;
				});
			// The user may have started to compose text with an IME in the meantime
			if (editor.current?.isComposing()) {
				saveSoon();
				return;
			}
			await (isHtml && !isSuggesting ? saveHtml(loaded) : saveDrafts(loaded, hks));
			setSaveError(undefined);
		} catch (error) {
			setSaveError(error instanceof Error ? error : new Error(String(error)));
			failedVersion.current = loaded.version;
			throw error;
		} finally {
			isBusy.current = false;
		}
	});
	/**
	 * A save that is being sent, or whose response did not arrive. The server may have carried it
	 * out, so the same one has to be sent again before anything else changes
	 */
	const attempt = useRef<Attempt>(undefined);
	/**
	 * Requests to record proposals whose response did not arrive. The user can go on changing the text
	 * of a proposal that is not recorded, so the next request takes their place instead
	 */
	const unanswered = useRef<string[]>([]);
	useEffect(() => {
		// The user undid the edits. If the server did record them, they are on the screen as proposals
		if (!hasDrafts) unanswered.current = [];
	}, [hasDrafts]);
	const sendAttempt = async (next: Attempt | undefined = attempt.current): Promise<void> => {
		if (!next) return;
		attempt.current = next;
		let result: unknown;
		try {
			result = await send("POST", `/api/documents/${id}/edits`, next.body);
		} catch (error) {
			frame.current?.post({ type: "hikidashi:unlock" });
			setUnanswered(isTemporary(error));
			if (isTemporary(error)) throw error;
			attempt.current = undefined;
			next.onRefused();
			throw error;
		}
		attempt.current = undefined;
		setUnanswered(false);
		await next.onDone(result);
	};
	/** Saves the edits to an HTML document. The frame keeps showing the same version */
	const saveHtml = async (newest: Pick<LoadedVersion, "version" | "content">): Promise<void> => {
		await frame.current?.flush([]);
		const from = frameVersion.current;
		if (!from) return;
		const { previous: _, ...before } = currentKept.current ?? keep(from);
		const all = currentDrafts.current;
		// If there is a newer version that is not on the screen yet, find the same places in it
		const isBehind = newest.version >= before.version && newest.content !== before.content;
		const follow = isBehind ? followChanges(before.content, newest.content) : undefined;
		const some = follow ? placeable(before, all, (edit) => follow(edit) !== undefined) : all;
		const hasSome = unsavedOf(before.saved, some).length > 0;
		const saved = hasSome ? some : all;
		const { edits, assets, content } = editsSince(before, saved);
		if (edits.length + assets.length === 0) return;
		for (const { image } of unsavedOf(before.saved, saved))
			if (image) await uploadBlob(image.asset.hash, image.data);
		let next: typeof newest | undefined;
		await sendAttempt({
			body: {
				request: crypto.randomUUID(),
				edits: edits.map((edit) => ({ ...(follow?.(edit) ?? edit), lost: true })),
				assets,
			},
			onRefused: () => undefined,
			onDone: async (result) => {
				const { version: number } = savedSchema.parse(result);
				const mergedContent = await contentOf(result);
				if (mergedContent !== undefined) next = { version: number, content: mergedContent };
				const isOutdated = mergedContent !== content;
				setKept({ ...before, saved, version: number, content, isOutdated, previous: before });
				await queryClient.refetchQueries(documentQuery(id));
			},
		});
		// Trying to save the others tells the user why they cannot be saved
		if (saved !== all && next) return saveHtml(next);
		if (unsavedOf(saved, currentDrafts.current).length > 0) saveSoon();
	};
	const saveDrafts = async (from: LoadedVersion, hks: number[] | undefined): Promise<void> => {
		await frame.current?.flush([...recorded.current]);
		const batch = editor.current?.beginSave();
		const taken = currentDrafts.current.filter(
			(d) => !hks || d.hk === undefined || hks.includes(d.hk),
		);
		const onRefused = (): void => batch?.failed();
		const onDone = async (result: unknown): Promise<void> => {
			let next: string | undefined;
			if (!isSuggesting) next = await contentOf(result);
			for (const { hk } of isSuggesting ? taken : [])
				if (hk !== undefined) recorded.current.add(hk);
			// Remove the edits only after the recorded proposals have become visible
			if (isSuggesting && recorded.current.size > 0) setRedrawing(true);
			if (isSuggesting) await queryClient.refetchQueries(documentQuery(id));
			if (isSuggesting) batch?.suggested();
			else batch?.saved(next, savedSchema.safeParse(result).data?.version);
			if (!isSuggesting) await queryClient.refetchQueries(documentQuery(id));
			// The frame still has what was typed in the recorded elements in the meantime, and sends it
			// again once it has received the patch
			const isRecorded = ({ hk }: Draft): boolean => hk !== undefined && recorded.current.has(hk);
			change(currentDrafts.current.filter((d) => !taken.includes(d) && !isRecorded(d)));
			if (isSuggesting && isHtml && taken.some((d) => d.image)) hasOldImages.current = true;
		};
		try {
			const text = batch?.edits.map((e) => e.after).join("\n") ?? "";
			// Do not send images that were pasted and then deleted
			const used = taken.filter((d) => isHtml || d.before !== "" || text.includes(d.after));
			for (const { image } of used) if (image) await uploadBlob(image.asset.hash, image.data);
			// The frame can still show an older version, and the edits have positions in that one
			const base = (isHtml && frameVersion.current) || from;
			const found = toEdits(
				base.content,
				isHtml ? used : used.map((d) => ({ ...d, range: undefined })),
			);
			const isBehind = base.content !== from.content;
			const follow = isBehind ? followChanges(base.content, from.content) : undefined;
			const edits = [
				...found.edits.map((edit) => (follow ? (follow(edit) ?? { ...edit, lost: true }) : edit)),
				...(batch?.edits ?? []),
			];
			const { assets } = found;
			if (edits.length + assets.length === 0) return await onDone(undefined);
			const request = crypto.randomUUID();
			if (!isSuggesting) {
				const body = { request, edits: edits.map((edit) => ({ ...edit, lost: true })), assets };
				return await sendAttempt({ body, onRefused, onDone });
			}
			const replaces = unanswered.current;
			const body: SaveEdits = {
				request,
				edits,
				assets,
				...(replaces.length > 0 ? { replaces } : {}),
			};
			unanswered.current = [...replaces, request].slice(-50);
			const result = await send("POST", `/api/documents/${id}/suggestions`, body);
			unanswered.current = [];
			await onDone(result);
		} catch (error) {
			// The same edits can be sent again after a lost response, so go on with them
			if (!attempt.current) onRefused();
			frame.current?.post({ type: "hikidashi:unlock" });
			throw error;
		}
	};
	/** Loads the version created by saving. The edits are already saved, so a failure is not an error */
	const contentOf = async (result: unknown): Promise<string | undefined> => {
		const saved = savedSchema.safeParse(result);
		if (!saved.success) return undefined;
		const query = versionQuery(id, saved.data.version);
		return queryClient.fetchQuery(query).then(
			(found) => found.content,
			() => undefined,
		);
	};
	const { isPending: isSaving, mutate: startSave } = save;
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	/** When the user started typing what is not saved yet */
	const typingSince = useRef<number>(undefined);
	const stopTimer = (): void => {
		clearTimeout(timer.current);
		typingSince.current = undefined;
	};
	useEffect(() => () => clearTimeout(timer.current), []);
	/** Saves in edit mode once the user pauses, or after a while if the user does not */
	const saveSoon = (): void => {
		const now = performance.now();
		typingSince.current ??= now;
		const wait = Math.min(IDLE, Math.max(0, typingSince.current + LONGEST - now));
		clearTimeout(timer.current);
		timer.current = setTimeout(() => autoSave.current(), wait);
	};
	/** Whether the user asked to save again during a save */
	const saveAgain = useRef(false);
	const trySave = (): void => {
		if (isSaving || isBusy.current) {
			saveAgain.current = true;
			return;
		}
		// An edit in HTML can arrive just before the save key, before the next render
		const isWaiting = isHtml
			? unsavedOf(currentKept.current?.saved ?? [], currentDrafts.current).length > 0
			: currentDrafts.current.length > 0;
		if (hasDrafts || isWaiting || attempt.current) startSave(undefined);
	};
	/** Saves without being asked. In suggestion mode, edits are recorded when the user leaves them */
	const saveNow = (): void => {
		if (isSuggesting) return;
		if (!editor.current?.isComposing()) return trySave();
		clearTimeout(timer.current);
		timer.current = setTimeout(() => autoSave.current(), 500);
	};
	const autoSave = useRef(saveNow);
	useEffect(() => {
		autoSave.current = saveNow;
	});
	/** Elements the user finished editing while a recording was in progress */
	const [settled, setSettled] = useState<number[]>([]);
	/** The mode to switch to once the unfinished proposals have been recorded */
	const [nextWork, setNextWork] = useState<WorkMode>();
	const hasFailed = saveError !== undefined;
	useEffect(() => {
		if (isSaving || isBusy.current || isPatching) return;
		const isAsked = saveAgain.current;
		saveAgain.current = false;
		if (nextWork && (!isUnsettled || hasFailed)) {
			setNextWork(undefined);
			if (!hasDrafts) setWork(nextWork);
			else if (!isSuggesting)
				setNotice(
					t(
						"保存できていない書き換えがあるので、切り替えませんでした。",
						"The mode was not changed, because some edits could not be saved.",
					),
				);
			else
				setNotice(
					t(
						"記録できなかった提案があります。もう一度記録するか破棄してから、切り替えてください。",
						"Some proposals could not be recorded. Try again or discard them before you switch modes.",
					),
				);
			return;
		}
		// What was typed during a save that failed may be possible to save. Other than that, do not retry
		// automatically after a failure
		if (isAsked && hasDrafts && !(hasFailed && isSuggesting)) {
			if (isSuggesting && !editor.current?.isComposing()) startSave(undefined);
			else autoSave.current();
			return;
		}
		if (hasFailed) return;
		if (hasDrafts && (nextWork || !visible)) startSave(undefined);
		else if (settled.length > 0) startSave(settled);
		if (settled.length > 0) setSettled([]);
	}, [
		settled,
		nextWork,
		hasDrafts,
		isPatching,
		isUnsettled,
		hasFailed,
		isSaving,
		isSuggesting,
		visible,
		startSave,
	]);
	const changeMode = (next: WorkMode): void => {
		setPicking(false);
		if (next === work) {
			setNextWork(undefined);
			return;
		}
		// Save the edits, or record the unfinished proposals, before switching
		if (isSuggesting || isUnsettled) setNextWork(next);
		else setWork(next);
	};

	useEffect(() => {
		onDirty(isUnsettled ? (hasFailed ? "failed" : "unsaved") : undefined);
	}, [isUnsettled, hasFailed, onDirty]);
	useEffect(() => {
		if (!hasDrafts) return undefined;
		const run = (): void => autoSave.current();
		const warn = (event: BeforeUnloadEvent): void => {
			event.preventDefault();
			run();
		};
		// The user moved to another tab or app
		document.addEventListener("visibilitychange", run);
		window.addEventListener("blur", run);
		window.addEventListener("beforeunload", warn);
		return () => {
			document.removeEventListener("visibilitychange", run);
			window.removeEventListener("blur", run);
			window.removeEventListener("beforeunload", warn);
		};
	}, [hasDrafts]);
	const canRetry = isTemporary(saveError);
	useEffect(() => {
		if (!canRetry || isSaving) return undefined;
		const next = setTimeout(() => autoSave.current(), RETRY);
		return () => clearTimeout(next);
	}, [canRetry, isSaving]);
	// Try again when the connection is back, or when the new version that was in the way is known
	const loadedVersion = loaded?.version;
	const failed = useRef(false);
	useEffect(() => {
		failed.current = hasFailed;
	}, [hasFailed]);
	useEffect(() => {
		if (connection === "online" && failed.current) autoSave.current();
	}, [connection, loadedVersion]);
	useEffect(() => {
		// The new version may also have arrived while the save was failing
		if (hasFailed && !isSaving && failedVersion.current !== loadedVersion) autoSave.current();
	}, [hasFailed, isSaving, loadedVersion]);

	useEffect(() => {
		if (!visible) return undefined;
		const onKey = (event: KeyboardEvent): void => {
			if (!(event.metaKey || event.ctrlKey) || event.key !== "s" || event.defaultPrevented) return;
			event.preventDefault();
			if (isSaving || isBusy.current) saveAgain.current = true;
			else if (hasDrafts) startSave(undefined);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [visible, hasDrafts, isSaving, startSave]);

	useEffect(() => {
		const old = framePage.current;
		if (!page || !source || page === old) return undefined;
		// The proposals already have positions in a version that is still loading
		const known = Math.max(loadedVersion ?? 0, newestKept?.version ?? 0);
		if (isLatest && latestVersion > known) return undefined;
		const isNew = frameVersion.current !== source;
		const saved = isNew || newestKept ? (newestKept?.saved ?? []) : [];
		const isIn = (list: Draft[], { hk }: Patch): boolean => {
			const block = framePage.current?.blocks[hk];
			const images = framePage.current?.images ?? [];
			return list.some(
				({ range, image }) =>
					(block &&
						image &&
						!range &&
						images.some(
							(i) => i.ref === image.asset.ref && block.start <= i.start && i.end <= block.end,
						)) ||
					(block && range && block.start <= range.start && range.end <= block.end),
			);
		};
		const show = (isPosted = false): void => {
			recorded.current.clear();
			if (!isPosted) setRedrawing(false);
			framePage.current = page;
			frameVersion.current = source;
			if (!isNew) return;
			setKept(undefined);
			// The frame sends what is not saved yet again, with positions in the new version
			change([]);
		};
		/** The kept version lacks the saved edits, so do not draw it again. Shows the latest instead */
		const showSaved = (): boolean => {
			if (isNew || !newestKept || newestKept.saved.length === 0) return false;
			if (!newestKept.isOutdated) setKept({ ...newestKept, isOutdated: true });
			return true;
		};
		const reload = (): void => {
			show();
			patchCount.current = 0;
			hasOldImages.current = false;
			setPatching(false);
			setFrameHtml(page.html);
			setRedraw((n) => n + 1);
		};
		const canPatch = work !== "view" || (isNew && saved.length > 0);
		if (old && canPatch && frame.current?.isLoaded()) {
			// While saving, the edits refer to the version on the screen
			// isSaving lags behind a save that has just started
			if (isNew && (isSaving || isBusy.current || attempt.current)) return undefined;
			const always = new Set(recorded.current);
			if (isNew) for (const { hk } of saved) if (hk !== undefined) always.add(hk);
			const patches =
				old.html === page.html && always.size === 0 ? [] : patchesOf(old.html, page.html, always);
			// An image has no text that the frame could keep
			const isStuck = isNew && unsaved.some((d) => d.image);
			if (patches && !isStuck) {
				if (!isNew) {
					// Do not replace elements that are still being edited. Apply the patches together once
					// editing is finished
					if (patches.some((p) => isIn(unsaved, p))) return undefined;
					if (newestKept && patches.some((p) => isIn(saved, p))) {
						// The proposals split the text that was edited, so show the latest version instead
						setKept({ ...newestKept, isOutdated: true });
						return undefined;
					}
				} else if (!isSuggesting && loaded) {
					const before = newestKept ?? (frameVersion.current && keep(frameVersion.current));
					const follow = before && followChanges(before.content, loaded.content);
					if (before && follow && before.content !== loaded.content) {
						const { edits } = editsSince(before, drafts);
						if (edits.some((edit) => !follow(edit))) setOverlap(true);
					}
				}
				if (patches.length > 0 || isNew) {
					const texts = saved.flatMap(({ hk, typed }) =>
						isNew && hk !== undefined && typed ? [{ hk, ...typed }] : [],
					);
					frame.current.post({ type: "hikidashi:patch", patches, saved: texts });
					patchCount.current++;
					if (isNew) setPatching(true);
				}
				show(patches.length > 0 || isNew);
				return undefined;
			}
			// Reloading would lose the edits, so wait until they are saved
			if (unsaved.length > 0) return undefined;
			if (showSaved()) return undefined;
			if (work !== "view") {
				let isStopped = false;
				void frame.current.flush().then(({ caret: at, isBusy: isWriting }) => {
					const { current: now } = currentKept;
					if (
						isWriting ||
						isStopped ||
						unsavedOf(now?.saved ?? [], currentDrafts.current).length > 0
					)
						return;
					const block = at && old.blocks[at.hk];
					const from = now ?? (frameVersion.current && keep(frameVersion.current));
					const hk = block && from && blockIn(from, block, source, page.blocks);
					caret.current = at && hk !== undefined ? { ...at, hk } : undefined;
					reload();
				});
				return () => {
					isStopped = true;
				};
			}
		}
		if (old?.html === page.html) show();
		else if (!showSaved()) reload();
		return undefined;
		// The functions only use the current state
		// oxlint-disable-next-line react-hooks/exhaustive-deps
	}, [
		page,
		source,
		drafts,
		unsaved,
		newestKept,
		isSuggesting,
		work,
		isSaving,
		isUnanswered,
		hasFailed,
		loaded,
		latestVersion,
		idles,
	]);

	/** Gives up edits that cannot be saved, to show the version that is in the way */
	const showLatest = (): void => {
		framePage.current = undefined;
		setKept(undefined);
		change([]);
	};
	const redrawFrame = (): void => {
		framePage.current = undefined;
		recorded.current.clear();
		patchCount.current = 0;
		hasOldImages.current = false;
		setPatching(false);
		setRedrawing(false);
		setFrameHtml(page?.html);
		setRedraw((n) => n + 1);
	};
	useEffect(() => {
		// Redrawing would remove what is not recorded yet
		if (!hasOldImages.current || isUnsettled || isSaving) return undefined;
		let isStopped = false;
		void frame.current?.flush().then(({ isBusy: isWriting }) => {
			if (!isStopped && !isWriting && currentDrafts.current.length === 0) redrawFrame();
		});
		return () => {
			isStopped = true;
		};
		// The functions only use the current state
		// oxlint-disable-next-line react-hooks/exhaustive-deps
	}, [isUnsettled, isSaving, page, idles]);
	const discard = (): void => {
		attempt.current?.onRefused();
		attempt.current = undefined;
		setUnanswered(false);
		change([]);
		setSaveError(undefined);
		editor.current?.discard();
		redrawFrame();
	};
	/** The version whose content the Markdown editor holds */
	const merging = useRef(loaded?.version);
	useEffect(() => {
		merging.current = loaded?.version;
	}, [loaded]);
	const merged = (places: number): void => {
		const [from, to] = [merging.current ?? latestVersion, loaded?.version ?? latestVersion];
		// The user already knows about the other kinds of versions, such as an approved proposal
		if (!detail.versions.some((v) => v.kind === "push" && v.version > from && v.version <= to))
			return;
		setNotice(
			t(
				`新しい版を取り込みました（${places}か所）。書きかけの文章は残っています。`,
				`Merged a new version (${count(places, "place")}). Your unsaved edits were kept.`,
			),
		);
	};
	const uneditable = (): void =>
		setNotice(
			t(
				"この文字はスクリプトが作ったものなので、直接は書き換えられません。コメントで AI に伝えてください。",
				"A script created this text, so it cannot be edited here. Tell the AI in a comment instead.",
			),
		);
	/** An image that the server refuses would keep the other edits from being saved as well */
	const isTooLarge = (file: ImageFile): boolean => {
		if (file.data.byteLength <= MAX_ITEM_BYTES) return false;
		setNotice(
			t(
				"7.5MBを超える画像は入れられません。小さくしてから、もう一度試してください。",
				"Images over 7.5 MB cannot be added. Make the image smaller and try again.",
			),
		);
		return true;
	};
	const addImage = async (target: ImageTarget, file: ImageFile): Promise<void> => {
		const current = framePage.current;
		if (!loaded || !current) return;
		if (isTooLarge(file)) return;
		const draft = await editImage(current, target, file);
		if (!draft?.image) return uneditable();
		if (draft.range && currentDrafts.current.some((d) => d.key === draft.key)) {
			setNotice(
				t("同じ画像が、すでにここに入っています。", "The same image has already been added here."),
			);
			return;
		}
		change(putDraft(currentDrafts.current, draft));
		frame.current?.post({ type: "hikidashi:image", target, url: draft.image.url });
		trySave();
	};
	const addMarkdownImage = async (
		file: ImageFile,
		replaced: string | undefined,
	): Promise<string | undefined> => {
		if (isTooLarge(file)) return undefined;
		if (replaced !== undefined) {
			const draft = await replacedImage(replaced, file);
			change(putDraft(currentDrafts.current, draft));
			saveSoon();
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
		const at = steps.findIndex((n) => n.id === active);
		const next = at === -1 ? (by === 1 ? 0 : steps.length - 1) : at + by;
		const note = steps.at(next % steps.length);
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
	const openBatch = (ids: string[], box: Box): void => {
		const [nearest] = ids
			.flatMap((key) => {
				const at = placement.boxes[key];
				return at ? [{ id: key, top: at.top, distance: Math.abs(at.bottom - box.bottom) }] : [];
			})
			.sort((a, b) => a.distance - b.distance);
		// A new ID keeps an error of the previous card from being shown in this one
		const next = `batch-${++batches.current}`;
		setBatch({ id: next, ids, range: { box, nearest } });
		setActive(next);
	};
	// Clicking the content does not close a comment that is still being written
	const select = (next: string | undefined): void => {
		// When the user clicks text to edit it, keep a comment from covering the text that follows
		const isEditing = !isHtml && work !== "view" && !isPanelOpen;
		if (isEditing && detail.comments.some((c) => c.id === next)) return;
		if (next !== undefined) setActive(next);
		else if (active !== "new") setActive(undefined);
	};
	const locate = (next: Placement): void => {
		setPlacement((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
	};

	const events: FrameEvents = {
		onComment: startComment,
		onBatch: openBatch,
		onLocated: locate,
		onColors: setFrameLook,
		onSelect: select,
		onScroll: (y) => {
			scroll.current = y;
		},
		// Ignore edits sent by the document's scripts unless the user is in an editing mode
		onEdit: (message) => {
			const [current, from] = [framePage.current, frameVersion.current];
			if (work === "view" || !from || !current) return;
			// The frame sends these again after the patch, with the positions that it changes
			if (message.patches !== patchCount.current || recorded.current.has(message.hk)) return;
			const next = editText(currentDrafts.current, from.content, current, message);
			if (next) change(next);
			else {
				uneditable();
				const { hk, index } = message;
				frame.current?.post({ type: "hikidashi:revert", hk, index });
			}
		},
		onSaveKey: (patches) => {
			if (mode !== "edit") return;
			// The edits made before a patch are on their way again, so save them when they arrive
			if (patches === patchCount.current) trySave();
			else saveAgain.current = true;
		},
		onSettled: (hks) => {
			if (!isSuggesting) saveNow();
			else if (!hasFailed) setSettled((old) => [...old, ...hks]);
			// The user may want to correct the text that could not be recorded
			else frame.current?.post({ type: "hikidashi:unlock" });
		},
		onEditImage: (image) => mode === "edit" && setImageTarget(image),
		onDrop: (target, file) => {
			if (mode === "edit") void addImage(target, file);
		},
		onIdle: () => setIdles((n) => n + 1),
		onUneditable: () => mode === "edit" && uneditable(),
		onPatched: (patches) => {
			if (patches !== patchCount.current) return;
			setPatching(false);
			if (recorded.current.size === 0) setRedrawing(false);
		},
		onDropped: () =>
			setNotice(
				t(
					"提案を記録している間に入力した文字は、入れる場所がなくなったため、残せませんでした。",
					"The text you typed while the proposal was being recorded could not be kept, because its place in the document is gone.",
				),
			),
	};

	/** Whether another version changed the text that the user edited in HTML */
	const isConflicting =
		isHtml && !isSuggesting && saveError instanceof ApiError && saveError.status === 409;
	// Another tab may have saved again, which replaces the version. The new number is on its way
	const isReplaced =
		isLatest && shownVersion.error instanceof ApiError && shownVersion.error.status === 404;
	const failure = (isReplaced && loaded ? null : shownVersion.error) ?? proposed.error;
	const hasContent = loaded !== undefined && files !== undefined;
	const trouble = problem ?? (hasContent ? failure?.message : undefined);
	const context: NoteContext = {
		documentId: id,
		version: loaded,
		proposalFiles: files,
		stale,
		readOnly,
		isHtml,
		isInText: ({ id: key, edit }) =>
			// Scripts and CSS in an HTML document can alter the marks in the content, so always show the
			// change in the card as well
			!isHtml && edit !== null && key in placement.boxes && !placement.unseen?.includes(key),
		onClose: closeNote,
		onDone: (message, run) => setDone({ message, undo: run }),
	};
	const overlay = (
		<Notes
			// While the list is open, do not show the same items twice
			notes={isPanelOpen ? notes.filter((n) => !isTodo(n)) : notes}
			placement={placement}
			active={active}
			onActivate={setActive}
			context={context}
		/>
	);

	return (
		<PeopleContext value={people}>
			<main className={`relative min-w-0 flex-1 ${visible ? "flex" : "hidden"}`}>
				<div className="relative flex min-w-0 flex-1 flex-col">
					{failure && !hasContent ? (
						<div className="p-6">
							<ErrorNote error={failure} />
						</div>
					) : isHtml && page && frameHtml !== undefined ? (
						<Frame
							key={redraw}
							ref={frame}
							html={frameHtml}
							title={titleOf(doc)}
							mode={mode}
							suggesting={isSuggesting}
							showEdits={showChanges || isComparing || isSuggesting}
							items={items}
							proposals={pendingIds}
							active={active}
							scrollTo={scroll.current}
							caret={caret}
							events={events}
						>
							{overlay}
						</Frame>
					) : !isHtml && loaded && files ? (
						<Suspense fallback={<Loading />}>
							<MarkdownEditor
								ref={editor}
								content={loaded.content}
								version={loaded.version}
								showEdits={isSuggesting || isComparing || (showChanges && hasPush)}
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
								onBatch={openBatch}
								onDrafts={(hunks) => {
									setTextDrafts(hunks.length);
									if (hunks.length > 0) saveSoon();
								}}
								onTyping={(isTyped) => {
									setTyping(isTyped);
									if (isTyped) saveSoon();
								}}
								onNotice={setNotice}
								onOverlap={() => setOverlap(true)}
								onMerged={merged}
								onSave={trySave}
								onImage={addMarkdownImage}
							>
								{overlay}
							</MarkdownEditor>
						</Suspense>
					) : (
						<Loading />
					)}
					<div className="pointer-events-none absolute top-[17px] right-5 left-14 z-20 flex flex-col items-end gap-2 *:pointer-events-auto">
						<div
							data-tools
							className="pointer-events-none! flex max-w-full flex-wrap justify-end gap-2 *:pointer-events-auto"
						>
							{/* On a narrow screen the open list covers this, and shows its own */}
							{connection !== "online" && (
								<div className={`max-w-full ${isPanelOpen ? "narrow:hidden" : ""}`}>
									<ConnectionNote connection={connection} />
								</div>
							)}
							{!isFolded && (
								<Tools
									version={shown}
									latest={latestVersion}
									onLatest={readOnly ? () => navigate(routePath(id)) : undefined}
									onHistory={() => setShowHistory(true)}
									onHideChanges={isComparing ? stopComparing : undefined}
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
									onStep={steps.length > 0 ? step : undefined}
								/>
							)}
							<FoldButton folded={isFolded} onChange={setFolded} />
						</div>
						{/* Edits are saved or recorded automatically, so show this only on failure */}
						{hasDrafts && saveError && (
							<DraftBar
								count={draftCount}
								suggesting={isSuggesting}
								drafts={unsaved.filter((d) => isHtml || d.before !== "")}
								outdated={source !== undefined && source.version < latestVersion}
								saving={isSaving}
								error={saveError}
								onSave={trySave}
								onDiscard={isSuggesting ? discard : undefined}
								onShowLatest={isConflicting ? showLatest : undefined}
							/>
						)}
						{/* A failed save already shows the same reason */}
						{trouble && trouble !== saveError?.message && <Message live>{trouble}</Message>}
						{newStale > 0 && (
							<Message live>
								{t(
									`本文が変わったので、承認できなくなった提案が${newStale}件あります。`,
									`The document changed, so ${count(newStale, "proposal")} can no longer be approved.`,
								)}
								<button
									type="button"
									className="link mt-1 block"
									onClick={() => {
										setKnownStale(new Set(stale));
										openComments();
									}}
								>
									{t("一覧で見る", "Show in the list")}
								</button>
							</Message>
						)}
						{hasOverlap && (
							<Message live>
								{t(
									"書き換えている箇所に、新しい版の変更が重なりました。両方を残したので、見直してください。",
									"A new version changed the text you were editing. Both texts were kept, so please review them.",
								)}
								<button type="button" className="link mt-1 block" onClick={() => setOverlap(false)}>
									{t("閉じる", "Close")}
								</button>
							</Message>
						)}
						{isComparing && comparison.data?.length === 0 && (
							<Message live>
								{t(
									`版${shown}では、文章は変わっていません。`,
									`Version ${shown} did not change the text.`,
								)}
							</Message>
						)}
						{notice && <Message live>{notice}</Message>}
						{done && (
							<Message live>
								<span className="flex items-center justify-between gap-2">
									{done.message}
									<button
										type="button"
										className="link shrink-0"
										disabled={undo.isPending}
										onClick={() => {
											setDone(undefined);
											undo.mutate(done.undo, { onError: (error) => setNotice(error.message) });
										}}
									>
										{t("元に戻す", "Undo")}
									</button>
								</span>
							</Message>
						)}
						{!notice && picking && !isFolded && (
							<Message>
								{t(
									"コメントを付ける図、表、画像などをクリックします。",
									"Click the figure, table, or image you want to comment on.",
								)}
							</Message>
						)}
					</div>
				</div>
				{isPanelOpen && (
					<CommentPanel
						connection={connection}
						open={listed}
						closed={closed}
						active={active}
						onSelect={activate}
						onStep={steps.length > 0 ? step : undefined}
						onClose={closeComments}
						context={context}
					/>
				)}
				{isPanelOpen && <Connectors listed={listed} placement={placement} active={active} />}
			</main>
			{showHistory && (
				<History
					detail={detail}
					shown={shown}
					changes={changes.length}
					comparing={isComparing}
					showChanges={showChanges && !isComparing}
					onShowChanges={(show) => {
						setShowChanges(show);
						if (isComparing) stopComparing();
					}}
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
const savedSchema = z.object({ version: z.number() });

const isOnWhole = (note: Note): boolean => note.kind === "comment" && note.comment.anchor === null;

/** The target text or the name of the figure. undefined for a comment on the whole document */
function quoteOf(note: Note): string | undefined {
	if (note.kind === "comment") {
		const { anchor } = note.comment;
		if (!anchor) return undefined;
		return anchor.element ? elementName(anchor.element.label) : anchor.quote;
	}
	if (note.kind !== "proposal") return undefined;
	const { edit, assets } = note.proposal;
	return edit
		? edit.before.replace(/<[^>]*>/g, "").trim() ||
				(edit.before === "" ? t("文章の追加", "Added text") : t("空白やタグ", "Spaces or tags"))
		: (assets[0]?.ref ?? t("画像", "Image"));
}

function closedNotes(detail: DocumentDetail): Note[] {
	const list: Array<{ at: number; note: Note }> = [];
	for (const comment of detail.comments) {
		if (comment.resolvedAt === null) continue;
		list.push({ at: comment.resolvedAt, note: { kind: "comment", id: comment.id, comment } });
	}
	for (const proposal of detail.proposals) {
		if (proposal.decidedAt === null) continue;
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
		<Modal title={t("画像を差し替える", "Replace image")} onClose={onClose}>
			<input
				type="file"
				accept="image/*"
				aria-label={t("新しい画像", "New image")}
				className="file-input w-full"
				onChange={(event) => {
					const file = event.target.files?.[0];
					if (file) void onPick(file);
				}}
			/>
			<div className="modal-action">
				<button type="button" className="btn btn-ghost" onClick={onClose}>
					{t("やめる", "Cancel")}
				</button>
			</div>
		</Modal>
	);
}
