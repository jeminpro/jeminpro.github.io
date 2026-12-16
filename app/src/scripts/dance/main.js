// Dance Rehearsal: a library of saved dances, a setup page for splitting
// a video into steps, and a full-screen practice mode.
// Routes: (no hash) = library, #dance=<n> = a dance's setup page,
// #dance=<n>&practise = practice (added to history, so Back leaves practice),
// #help = how to use. Opening help from a dance keeps the dance loaded underneath.
// The page uses ToolLayout: its bar holds the dance name and actions, and its
// back arrow goes up from a dance to the library (see scripts/tool-shell.js).

import { createPlayer, UnsupportedVideoError } from "./player.js";
import { createLooper } from "./looper.js";
import { createPracticeChrome } from "./practice.js";
import { blankSteps, createStepStore, exportSteps, isBlank, MAX_VERSIONS, MIN_STEP, parseStepsJson, toSaved } from "./steps.js";
import {
	addDance as addDanceRecord,
	copyText,
	deleteDance,
	downloadText,
	formatBytes,
	getDance,
	getMedia,
	isStorageAvailable,
	listDances,
	loadPrefs,
	requestPersistence,
	saveDance,
	saveMedia,
	savePrefs,
	dancesSize,
} from "./db.js";
import { createIconFactory, createToaster, renderChips, renderCuts, renderDanceList, renderSegments, stepColor, thumbRatios } from "./ui.js";
import { bindKeyboard } from "./keyboard.js";
import { toolShell } from "../tool-shell.js";
import { clamp, debounce, formatLength, formatTime, isBlackImage, isBlackPicture, waitForEvent, waitForFrame } from "./util.js";

const SPEEDS = [0.25, 0.5, 0.75, 1];
const SAMPLE_JSON = "/tools/dance-rehearsal/sample-dance.json";
const UNSUPPORTED = "This video format isn't supported by your browser. Try an MP4 (H.264) file.";
/** Two clicks or taps on the setup video this close together (ms) open practice. */
const DOUBLE_TAP_MS = 300;
// Mirror is two settings: practice mirrors by default (you dance facing the
// screen), setup shows the video the right way round unless you turn it on there.
const DEFAULT_PREFS = { speed: 1, mirror: true, setupMirror: false, muted: false };

function sanitizePrefs(prefs) {
	return {
		speed: SPEEDS.includes(Number(prefs.speed)) ? Number(prefs.speed) : 1,
		mirror: prefs.mirror !== false, // on unless the user turned it off
		setupMirror: prefs.setupMirror === true,
		muted: prefs.muted === true,
	};
}

const NAME_WORDS = 4;
const NAME_CHARS = 25;

/**
 * A dance name from a file name: symbols such as _ - . become spaces, then at
 * most 4 words and 25 characters, whichever is shorter.
 * "my_dance-final_v2 (1).mp4" -> "My dance final v2"
 */
export function prettyName(fileName) {
	const words = fileName
		.replace(/\.[^.]+$/, "")
		.replace(/[^\p{L}\p{N}']+/gu, " ")
		.trim()
		.split(" ")
		.filter(Boolean)
		.slice(0, NAME_WORDS);
	let name = "";
	for (const word of words) {
		const next = name ? `${name} ${word}` : word;
		if (next.length > NAME_CHARS) {
			if (!name) name = word.slice(0, NAME_CHARS);
			break;
		}
		name = next;
	}
	return name ? name[0].toUpperCase() + name.slice(1) : "My dance";
}

/** Dance ids are numbers from IndexedDB, or "m1", "m2"… for dances that couldn't be saved. */
const parseId = (raw) => (raw == null || raw === "" ? null : /^\d+$/.test(raw) ? Number(raw) : String(raw));

export function initDanceRehearsal(root) {
	if (!root) return;

	const $ = (selector) => root.querySelector(selector);
	const $$ = (selector) => [...root.querySelectorAll(selector)];

	const dom = {
		fileInput: $("[data-file-input]"),
		jsonInput: $("[data-json-input]"),
		library: $("[data-library]"),
		welcome: $("[data-welcome]"),
		shelf: $("[data-shelf]"),
		addCard: $("[data-add-card]"),
		danceList: $("[data-dance-list]"),
		sampleExtra: $("[data-sample-extra]"),
		storageLine: $("[data-storage-line]"),
		libraryError: $("[data-library-error]"),
		storageNote: $("[data-storage-note]"),
		loading: $("[data-loading]"),
		danceView: $("[data-dance-view]"),
		danceName: $("[data-dance-name]"),
		danceNameLast: $("[data-dance-name-last]"),
		rename: $("[data-rename]"),
		renameBtn: $('[data-action="rename"]'),
		menu: $("[data-menu]"),
		menuBtn: $('[data-action="menu"]'),
		relink: $("[data-relink]"),
		app: $("[data-app]"),
		videoWrap: $("[data-video-wrap]"),
		video: $("[data-video]"),
		playError: $("[data-play-error]"),
		// Setup panel
		editBar: $(".dr-edit-bar"),
		undo: $('[data-action="undo"]'),
		redo: $('[data-action="redo"]'),
		trimStart: $('[data-action="trim-start"]'),
		trimEnd: $('[data-action="trim-end"]'),
		join: $('[data-action="join"]'),
		seek: $("[data-seek]"),
		seekProgress: $("[data-seek-progress]"),
		seekSegments: $("[data-seek-segments]"),
		seekPreview: $("[data-seek-preview]"),
		cuts: $("[data-cuts]"),
		currentTime: $("[data-current-time]"),
		totalTime: $("[data-total-time]"),
		editCaption: $("[data-edit-caption]"),
		setupSpeedPop: $("[data-setup-speed]"),
		chips: $("[data-chips]"),
		strip: $("[data-strip]"),
		stripTime: $("[data-strip-time]"),
		stripSkip: $('[data-action="step-skip"]'),
		stripNote: $('[data-action="step-note"]'),
		note: $("[data-note]"),
		// Practice
		pTitle: $("[data-p-title]"),
		pLoop: $("[data-p-loop]"),
		pNum: $("[data-p-num]"),
		pNote: $("[data-p-note]"),
		pSeek: $("[data-p-seek]"),
		pProgress: $("[data-p-progress]"),
		pSegments: $("[data-p-segments]"),
		pSpeedPop: $("[data-p-speed]"),
		stepPop: $("[data-step-pop]"),
		pChips: $("[data-p-chips]"),
		playAllBtn: $('.dr-pui [data-action="play-all"]'),
		pickAllBtn: $('.dr-pui [data-action="pick-all"]'),
		repeatParts: $$(".dr-pui [data-p-repeat-part]"),
		pMode: $("[data-p-mode]"),
		noteBtn: $('.dr-pui [data-action="note"]'),
		// Versions (the bar button shows once a dance has two)
		versionAnchor: $("[data-version-anchor]"),
		versionBtn: $('[data-action="version-menu"]'),
		versionNow: $("[data-version-now]"),
		versionMenu: $("[data-version-menu]"),
		versionList: $("[data-version-list]"),
		versionDelete: $("[data-version-delete]"),
		// Help and dialogs
		helpView: $("[data-help-view]"),
		deleteDialog: $("[data-delete-dialog]"),
		deleteName: $("[data-delete-name]"),
		newVersionDialog: $("[data-new-version-dialog]"),
		exportDialog: $("[data-export-dialog]"),
	};

	const shell = toolShell();
	const icon = createIconFactory(root);
	const toast = createToaster($("[data-toasts]"));
	const player = createPlayer(dom.video);
	const prefs = sanitizePrefs(loadPrefs(DEFAULT_PREFS));
	const video = dom.video;
	// The page's own title, which also says what the tool does (for search): the library keeps it.
	const libraryTitle = document.title;

	const state = {
		view: "loading",
		dance: null, // the open dance record
		videoReady: false,
		practising: false,
		current: 0, // the step practice loops
		playAll: false, // practice loops every step instead
		showNote: false, // practice shows the step's note
		practiceIndex: -1, // the step practice last showed
		noteOpenFor: -1, // setup: the step whose (empty) note box is open
		undoStack: [],
		redoStack: [],
		memory: new Map(), // dances whose video couldn't be saved: id -> { dance, blob }
		memorySeq: 0,
		loadToken: 0,
		scrubbing: false,
		pScrubbing: false,
		editPreview: false, // an edit button is showing its preview on the timeline
		sampleLoading: false,
		libraryCleanup: null,
		dragging: null,
		filePurpose: "add",
		preloaded: null,
		needsThumb: false, // the open dance has no usable thumbnail yet: take one from the video when it shows a frame
	};

	const store = createStepStore((reason) => {
		if (reason !== "text") renderDance();
		scheduleSave();
	});

	const looper = createLooper(video, {
		play: () => safePlay(),
		onUpdate: () => renderStatus(),
		onFinish: (job) => {
			// A step played once stops on its last frame, so it stays the selected step.
			const range = job?.type === "play" ? job.ranges[0] : null;
			if (range) player.seek(Math.max(range.start, range.end - 0.04));
			renderStatus();
		},
	});

	const chrome = createPracticeChrome(dom.videoWrap, video, {
		onExit: () => exitPractice(),
		onSwipe: (direction) => stepBy(direction),
		onTogglePlay: () => togglePlay(),
	});

	// ---------- Small helpers ----------

	const steps = () => store.list;
	const hasVideo = () => state.view === "dance" && state.videoReady;
	const label = (i) => store.label(i);
	const number = (i) => store.number(i);

	/** A message: in the middle of the screen while practising, a toast otherwise. */
	function notify(message, options) {
		if (state.practising) chrome.osd(message);
		else toast(message, options);
	}

	function setPref(key, value) {
		prefs[key] = value;
		savePrefs(prefs);
	}

	async function safePlay() {
		dom.playError.hidden = true;
		const ok = await player.play();
		if (!ok && video.paused && hasVideo()) {
			if (state.practising) chrome.osd("Tap play to start");
			dom.playError.textContent = "Your browser didn't start the video. Tap play to start it.";
			dom.playError.hidden = false;
		}
		return ok;
	}

	function stopPlayback() {
		looper.stop();
		player.pause();
	}

	// ---------- Routing ----------

	function readHash() {
		const params = new URLSearchParams(location.hash.slice(1));
		return { id: parseId(params.get("dance")), practise: params.has("practise"), help: params.has("help") };
	}

	const hashFor = (id, practise = false) => (id == null ? "" : `#dance=${encodeURIComponent(id)}${practise ? "&practise" : ""}`);

	/**
	 * Navigate (adds a history entry so the back button returns to the library).
	 * A dance opened from the library is marked, so going up can step back instead.
	 */
	function go(id) {
		const hash = hashFor(id);
		if (location.hash === hash || (!hash && !location.hash)) {
			route();
		} else if (hash) {
			history.pushState({ drFromLibrary: state.view === "library" }, "", hash);
			route();
		} else {
			history.pushState(null, "", location.pathname + location.search);
			route();
		}
	}

	/**
	 * The bar's back arrow: up to the library from a dance, or back to where you were from help.
	 * Same as the browser's Back when we came from there.
	 */
	function goUp() {
		const entry = history.state;
		if ((entry?.drFromLibrary || entry?.drHelp) && !readHash().practise) history.back();
		else go(null);
	}

	function openHelp() {
		if (state.view === "help") return;
		history.pushState({ drHelp: true }, "", "#help");
		route();
	}

	function replaceHash(id) {
		const entry = id == null ? null : { drFromLibrary: Boolean(history.state?.drFromLibrary) };
		history.replaceState(entry, "", hashFor(id) || location.pathname + location.search);
	}

	async function route() {
		const { id, practise, help } = readHash();
		if (help) return showHelp();
		if (id == null) return showLibrary();
		if (state.view === "help" && state.dance?.id === id) {
			setView("dance"); // back from help to the dance still loaded underneath
			document.title = `${state.dance.name} · Dance Rehearsal`;
		}
		if (state.view === "dance" && state.dance?.id === id) {
			if (!practise && state.practising) closePractice();
			else if (practise && !state.practising) replaceHash(id); // full screen needs a tap, so stay on setup
			return;
		}
		await openDance(id);
	}

	function setView(view) {
		state.view = view;
		root.dataset.view = view;
		dom.loading.hidden = view !== "loading";
		dom.library.hidden = view !== "library";
		dom.danceView.hidden = view !== "dance";
		dom.helpView.hidden = view !== "help";
		$$("[data-dance-only]").forEach((node) => (node.hidden = view !== "dance"));
		$$("[data-help-only]").forEach((node) => (node.hidden = view !== "help"));
		renderVersionButton();
		$$("[data-action=\"help\"]").forEach((node) => node.setAttribute("aria-pressed", String(view === "help")));
		const backTo = view === "help" && state.dance ? state.dance.name : "your dances";
		shell.setSubPage(view === "library" || view === "loading" ? null : { backLabel: backTo, onBack: goUp, onHome: () => go(null) });
	}

	/** On the help page: how much room your dances take on this device. */
	async function showStorageUse() {
		const size = await dancesSize();
		dom.storageLine.textContent = size?.count ? `Your dances use ${formatBytes(size.bytes)} on this device.` : "";
	}

	function showHelp() {
		if (state.practising) closePractice();
		closeMenus();
		if (!dom.rename.hidden) finishRename(true, { refocus: false });
		if (state.dance) {
			stopPlayback();
			saveResume();
		}
		setView("help");
		document.title = "How to use · Dance Rehearsal";
		window.scrollTo(0, 0);
		showStorageUse();
	}

	// ---------- Library ----------

	async function allDances() {
		const saved = await listDances();
		const ids = new Set(saved.map((d) => d.id));
		const memory = [...state.memory.values()].map((m) => m.dance).filter((d) => !ids.has(d.id));
		return [...memory, ...saved];
	}

	async function showLibrary() {
		if (state.dance) leaveDance();
		setView("library");
		document.title = libraryTitle;
		await renderLibrary();
	}

	async function renderLibrary() {
		const dances = await allDances();
		await Promise.all(dances.map(dropBlackThumb));
		const ratios = await thumbRatios(dances);
		state.libraryCleanup?.();
		state.libraryCleanup = renderDanceList(dom.danceList, dances, icon, ratios, dom.addCard);
		dom.welcome.hidden = dances.length > 0;
		dom.shelf.hidden = dances.length === 0;
		dom.sampleExtra.hidden = dances.some((d) => d.sample);
	}

	/** Close the open dance. save: false when it's being deleted, so nothing writes it back. */
	function leaveDance({ save = true } = {}) {
		if (state.practising) closePractice();
		closeMenus();
		if (save) {
			saveResume();
			saveNow.flush();
		} else {
			saveNow.cancel();
		}
		stopPlayback();
		player.unload();
		state.videoReady = false;
		state.dance = null;
		state.loadToken++;
	}

	// ---------- Adding a dance ----------

	/** The frame on screen as a small JPEG, or null if there's no real picture yet (iOS gives black). */
	async function grabFrame() {
		if (!video.videoWidth || !video.videoHeight || video.readyState < 2 || video.seeking) return null;
		const scale = 480 / Math.max(video.videoWidth, video.videoHeight);
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(video.videoWidth * scale) || 480;
		canvas.height = Math.round(video.videoHeight * scale) || 270;
		try {
			canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
		} catch {
			return null;
		}
		if (isBlackPicture(canvas)) return null;
		return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.72));
	}

	/** A thumbnail from a moment into a just-added video. Null if the browser won't give one yet. */
	async function captureThumb() {
		try {
			video.currentTime = Math.min(1.5, (video.duration || 3) / 3);
			// An earlier seek (the load's first-frame nudge) can land first: wait for this one.
			await waitForEvent(video, "seeked", 3000);
			if (video.seeking) await waitForEvent(video, "seeked", 3000);
			if (video.readyState < 2) await waitForEvent(video, "canplay", 1500);
			await waitForFrame(video);
			return await grabFrame();
		} catch {
			return null;
		} finally {
			video.currentTime = 0;
		}
	}

	/**
	 * A black thumbnail (saved by an earlier version on iPhone) goes, so the card shows
	 * the video icon until a real frame replaces it.
	 */
	async function dropBlackThumb(dance) {
		if (!(await isBlackImage(dance.thumb))) return false;
		dance.thumb = null;
		if (typeof dance.id === "number") await saveDance(dance);
		return true;
	}

	/** Give the open dance a thumbnail from what the video is showing, once it shows a real frame. */
	let thumbBusy = false;
	async function fixThumb() {
		const dance = state.dance;
		if (!dance || !state.needsThumb || !state.videoReady || thumbBusy) return;
		thumbBusy = true;
		try {
			const blob = await grabFrame();
			if (blob && state.dance === dance && state.needsThumb) {
				dance.thumb = blob;
				state.needsThumb = false;
				scheduleSave();
			}
		} finally {
			thumbBusy = false;
		}
	}

	function libraryError(message) {
		dom.libraryError.textContent = message;
		dom.libraryError.hidden = !message;
	}

	/**
	 * Validate a video, save it with its steps, and open it.
	 * @param {File} file
	 * @param {{ name?: string, sample?: boolean, sampleMeta?: object }} options
	 */
	async function addVideo(file, { name, sample = false, sampleMeta = null } = {}) {
		if (!file) return;
		libraryError("");
		if (state.view === "dance") leaveDance();
		const token = ++state.loadToken;
		const busy = toast(`Opening ${file.name}…`, { timeout: 30000 });

		let duration;
		try {
			duration = await player.load(file);
		} catch (error) {
			busy();
			player.unload();
			if (state.view !== "library") await showLibrary();
			libraryError(error instanceof UnsupportedVideoError ? UNSUPPORTED : "This video couldn't be opened. Try another file.");
			return;
		}
		if (token !== state.loadToken) return busy();

		let versions = [{ steps: blankSteps(duration), current: 0 }];
		if (sampleMeta) {
			try {
				versions = parseStepsJson(sampleMeta, duration)
					.versions.slice(0, MAX_VERSIONS)
					.map((list) => ({ steps: list.map(toSaved), current: 0 }));
			} catch {
				/* start with one step */
			}
		}

		const now = Date.now();
		const dance = {
			name: name || prettyName(file.name),
			fileName: file.name,
			size: file.size,
			type: file.type,
			duration,
			sample,
			thumb: await captureThumb(),
			aspect: video.videoWidth && video.videoHeight ? Number((video.videoWidth / video.videoHeight).toFixed(4)) : null,
			versions, // each: { steps, current } — its saved steps and the step practice last looped
			version: 0, // the open version
			resume: null, // { time }: where the playhead was
			hasVideo: false,
			createdAt: now,
			openedAt: now,
		};

		const id = await addDanceRecord(dance);
		busy();
		if (id === null) {
			dance.id = `m${++state.memorySeq}`;
			state.memory.set(dance.id, { dance, blob: file });
			toast("This browser isn't saving, so this dance will be gone when you close the page.", { error: true, timeout: 9000 });
		} else {
			dance.id = id;
			dance.hasVideo = await saveMedia(id, file);
			if (dance.hasVideo) await saveDance(dance);
			else {
				state.memory.set(id, { dance, blob: file });
				toast("There isn't room to save this video on your device. Your steps are saved; you'll need to choose the video again next time.", {
					error: true,
					timeout: 9000,
				});
			}
		}
		requestPersistence();
		state.preloaded = { id: dance.id, duration };
		go(dance.id);
	}

	async function fetchWithProgress(url, onProgress) {
		const response = await fetch(url);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const total = Number(response.headers.get("content-length")) || 0;
		if (!response.body || !total) return response.blob();
		const reader = response.body.getReader();
		const parts = [];
		let received = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			parts.push(value);
			received += value.length;
			onProgress(Math.min(99, Math.round((received / total) * 100)));
		}
		return new Blob(parts, { type: response.headers.get("content-type") || "video/mp4" });
	}

	function setSampleLabel(text) {
		$$("[data-sample-label]").forEach((node) => (node.textContent = text));
	}

	async function trySample() {
		const existing = (await allDances()).find((d) => d.sample);
		if (existing) return go(existing.id);
		if (state.sampleLoading) return;
		state.sampleLoading = true;
		setSampleLabel("Downloading sample…");
		try {
			const meta = await (await fetch(SAMPLE_JSON, { cache: "no-cache" })).json();
			const blob = await fetchWithProgress(meta.video, (pct) => setSampleLabel(`Downloading sample… ${pct}%`));
			const file = new File([blob], meta.video.split("/").pop() || "sample-dance.mp4", { type: blob.type || "video/mp4" });
			await addVideo(file, { name: meta.dance?.name || "Sample dance", sample: true, sampleMeta: meta });
		} catch {
			toast("The sample couldn't be downloaded. Check your connection and try again.", { error: true });
		} finally {
			state.sampleLoading = false;
			setSampleLabel("Try a sample dance");
		}
	}

	function chooseFile(purpose = "add") {
		state.filePurpose = purpose;
		dom.fileInput.value = "";
		dom.fileInput.click();
	}

	// ---------- Opening a dance ----------

	/** The video's shape sizes the setup layout and picks where practice controls go. */
	function applyVideoShape() {
		if (!video.videoWidth || !video.videoHeight) return;
		const ratio = video.videoWidth / video.videoHeight;
		root.style.setProperty("--dr-ar", ratio.toFixed(4));
		root.dataset.shape = ratio < 0.95 ? "portrait" : ratio > 1.05 ? "landscape" : "square";
		// Remember it for the library card's shape (older dances learn it the first time they're opened).
		const dance = state.dance;
		if (dance && Math.abs((dance.aspect || 0) - ratio) > 0.01) {
			dance.aspect = Number(ratio.toFixed(4));
			scheduleSave();
		}
	}

	async function openDance(id) {
		const token = ++state.loadToken;
		// (state.dance is already null when a just-added video is waiting to open.)
		if (state.view === "dance" && state.dance) leaveDance();
		state.loadToken = token;
		const memory = state.memory.get(id);
		const dance = memory?.dance || (await getDance(id));
		if (token !== state.loadToken) return;
		if (!dance) {
			toast("That dance isn't on this device any more.");
			replaceHash(null);
			return showLibrary();
		}
		if (readHash().practise) replaceHash(id); // practice needs a tap to go full screen

		if (!Array.isArray(dance.versions) || !dance.versions.length) dance.versions = [{ steps: [], current: 0 }];
		dance.version = clamp(Math.floor(Number(dance.version)) || 0, 0, dance.versions.length - 1);
		state.dance = dance;
		state.videoReady = false;
		state.undoStack = [];
		state.redoStack = [];
		state.noteOpenFor = -1;
		setView("dance");
		document.title = `${dance.name} · Dance Rehearsal`;
		showDanceName(dance.name);
		dom.rename.value = dance.name;
		dom.rename.hidden = true;
		dom.renameBtn.hidden = false;
		dom.playError.hidden = true;
		dom.relink.hidden = true;
		dom.app.hidden = false;

		let duration = dance.duration;
		const preloaded = state.preloaded?.id === id;
		state.preloaded = null;
		if (!preloaded) {
			const blob = memory?.blob || (await getMedia(id));
			if (token !== state.loadToken) return;
			if (!blob) {
				dom.relink.hidden = false;
				dom.app.hidden = true;
				store.load(activeVersion().steps, dance.duration);
				renderVersionButton();
				return;
			}
			try {
				duration = await player.load(blob);
			} catch {
				dom.playError.textContent = UNSUPPORTED;
				dom.playError.hidden = false;
				return;
			}
			if (token !== state.loadToken) return;
		}

		state.videoReady = true;
		state.needsThumb = !(dance.thumb instanceof Blob);
		if (!state.needsThumb) {
			dropBlackThumb(dance).then((dropped) => {
				if (dropped && state.dance === dance) {
					state.needsThumb = true;
					fixThumb();
				}
			});
		}
		applyVideoShape();
		applyPrefsToVideo();
		dom.seek.max = String(duration);
		dom.pSeek.max = String(duration);
		dom.totalTime.textContent = formatTime(duration);
		store.load(activeVersion().steps, duration);
		state.current = nearestPractised(clamp(Number(activeVersion().current) || 0, 0, steps().length - 1), 1);
		renderVersionButton();

		const resume = dance.resume || {};
		player.seek(Number(resume.time) > 0 ? Number(resume.time) : 0);
		renderDance();
		updateTime();

		dance.openedAt = Date.now();
		scheduleSave();
	}

	async function relink(file) {
		const dance = state.dance;
		if (!dance || !file) return;
		let duration;
		try {
			duration = await player.load(file);
		} catch (error) {
			dom.playError.textContent = error instanceof UnsupportedVideoError ? UNSUPPORTED : "This video couldn't be opened.";
			dom.playError.hidden = false;
			return;
		}
		if (Math.abs(duration - dance.duration) > 1) {
			toast("That video is a different length from this dance's video, so the steps may not line up.", { error: true, timeout: 8000 });
		}
		dance.hasVideo = await saveMedia(dance.id, file);
		if (!dance.hasVideo) state.memory.set(dance.id, { dance, blob: file });
		await saveDance(dance);
		state.preloaded = { id: dance.id, duration };
		state.dance = null;
		state.view = "library";
		route();
	}

	// ---------- Saving ----------

	function saveResume() {
		const dance = state.dance;
		if (!dance || !state.videoReady) return;
		dance.resume = { time: video.currentTime };
		activeVersion().current = state.current;
		scheduleSave();
	}

	/** Copy the step list being edited into the open version of the dance record. */
	function syncVersion() {
		const dance = state.dance;
		if (!dance || !steps().length) return;
		activeVersion().steps = steps().map(toSaved); // end times only; each start is the previous end
	}

	const saveNow = debounce(async () => {
		const dance = state.dance;
		if (!dance) return;
		syncVersion();
		dance.duration = store.duration || dance.duration;
		const memory = state.memory.get(dance.id);
		if (memory) memory.dance = dance;
		if (typeof dance.id !== "number") return; // a dance this browser can't save
		const ok = await saveDance(dance);
		if (!ok && !memory) dom.storageNote.hidden = false;
	}, 500);
	const scheduleSave = () => saveNow();

	// ---------- Preferences: speed, mirror, sound ----------

	function applyPrefsToVideo() {
		applySpeed(prefs.speed, false);
		player.setMirror(prefs.mirror);
		video.classList.toggle("is-setup-mirrored", prefs.setupMirror);
		player.setMuted(prefs.muted);
		renderToggles();
	}

	function applySpeed(speed, announce = true) {
		setPref("speed", speed);
		const actual = player.setRate(speed);
		renderSpeed(actual);
		if (!announce) return;
		if (Math.abs(actual - speed) > 0.01) notify(`Your browser didn't apply ${speed}×. Some older iPhones can't go below 0.5×.`, { error: true });
		else if (state.practising) chrome.osd(`${speed}×`);
	}

	function renderSpeed(actual = video.playbackRate) {
		$$("[data-speed-now]").forEach((node) => (node.textContent = `${+actual.toFixed(2)}×`));
		$$('[data-action="speed"]').forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.speed) === prefs.speed)));
	}

	function renderToggles() {
		// The practice button shows the practice setting, the setup button its own.
		$$('[data-action="mirror"]').forEach((b) => b.setAttribute("aria-pressed", String(b.closest(".dr-pui") ? prefs.mirror : prefs.setupMirror)));
		$$('[data-action="mute"]').forEach((b) => {
			b.setAttribute("aria-pressed", String(video.muted));
			b.setAttribute("aria-label", video.muted ? "Turn sound on (U)" : "Turn sound off (U)");
			b.title = b.getAttribute("aria-label");
		});
	}

	/** Mirror the screen you're on: practice and setup each keep their own setting. */
	function toggleMirror() {
		if (state.practising) {
			setPref("mirror", !prefs.mirror);
			player.setMirror(prefs.mirror);
			chrome.osd(prefs.mirror ? "Mirror on" : "Mirror off");
		} else {
			setPref("setupMirror", !prefs.setupMirror);
			video.classList.toggle("is-setup-mirrored", prefs.setupMirror);
		}
		renderToggles();
	}

	function toggleMute() {
		setPref("muted", !video.muted);
		player.setMuted(prefs.muted);
		renderToggles();
		if (state.practising) chrome.osd(prefs.muted ? "Sound off" : "Sound on");
	}

	// ---------- Menus and popovers on the setup page ----------

	function setupPops() {
		return [
			[dom.menu, dom.menuBtn],
			[dom.versionMenu, dom.versionBtn],
			[dom.setupSpeedPop, $('.dr-panel [data-action="speed-menu"]')],
		];
	}

	function closeMenus() {
		setupPops().forEach(([pop, button]) => {
			pop.hidden = true;
			button?.setAttribute("aria-expanded", "false");
		});
	}

	function toggleSetupPop(pop, button) {
		const open = pop.hidden;
		closeMenus();
		pop.hidden = !open;
		button.setAttribute("aria-expanded", String(open));
		if (open) (pop.querySelector('[aria-pressed="true"]') || pop.querySelector("button"))?.focus({ preventScroll: true });
	}

	// ---------- Versions ----------
	// A dance can have several versions: separate step lists for the same video,
	// numbered 1, 2, 3… by position. The step store holds the open one; it's
	// copied back into dance.versions when saving and before switching.

	const activeVersion = () => state.dance.versions[state.dance.version];
	const versionCount = () => state.dance?.versions?.length || 0;
	const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

	/** Steps practised in version i (the open one is read live from the store). */
	function practisedCount(i) {
		if (i === state.dance.version) return store.practiceIndexes().length;
		return Math.max(1, state.dance.versions[i].steps.filter((s) => !s.skip).length);
	}

	/** The bar's version button: only shown once a dance has two or more versions. */
	function renderVersionButton() {
		const count = state.view === "dance" ? versionCount() : 0;
		dom.versionAnchor.hidden = count < 2;
		if (count < 2) return;
		const n = state.dance.version + 1;
		dom.versionNow.textContent = `V${n}`;
		dom.versionBtn.setAttribute("aria-label", `Version ${n} of ${count}. Change version`);
		dom.versionBtn.title = `Version ${n} of ${count}`;
	}

	function renderVersionList() {
		const dance = state.dance;
		if (!dance) return;
		const items = dance.versions.map((_, i) => {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "dr-pop-item dr-version-item";
			button.dataset.action = "pick-version";
			button.dataset.version = String(i);
			button.setAttribute("aria-pressed", String(i === dance.version));
			const name = document.createElement("span");
			name.className = "dr-version-name";
			name.textContent = `Version ${i + 1}`;
			const meta = document.createElement("span");
			meta.className = "dr-version-meta";
			meta.textContent = plural(practisedCount(i), "step");
			button.append(icon("check"), name, meta);
			return button;
		});
		dom.versionList.replaceChildren(...items);
		dom.versionDelete.textContent = `Delete Version ${dance.version + 1}`;
	}

	/** Show the open version: its steps, the step it was on, and fresh undo. */
	function loadVersion() {
		const dance = state.dance;
		const v = activeVersion();
		stopPlayback();
		state.undoStack = [];
		state.redoStack = [];
		state.noteOpenFor = -1;
		state.playAll = false;
		store.load(v.steps, store.duration || dance.duration);
		state.current = nearestPractised(clamp(Number(v.current) || 0, 0, steps().length - 1), 1);
		renderVersionButton();
		renderDance();
		updateHistoryButtons();
	}

	function switchVersion(i) {
		const dance = state.dance;
		if (!dance || i === dance.version || !dance.versions[i]) return;
		syncVersion();
		activeVersion().current = state.current;
		dance.version = i;
		loadVersion();
		toast(`Version ${i + 1}`, { timeout: 1500 });
	}

	/** A copy of the versions, for an Undo button. */
	function snapshotVersions() {
		syncVersion();
		activeVersion().current = state.current;
		const dance = state.dance;
		return { dance, versions: JSON.parse(JSON.stringify(dance.versions)), version: dance.version };
	}

	function restoreVersions(snapshot) {
		if (state.dance !== snapshot.dance) return; // that dance isn't open any more
		state.dance.versions = snapshot.versions;
		state.dance.version = snapshot.version;
		loadVersion();
		scheduleSave();
	}

	/** Add versions after the others and open the first one added. */
	function addVersions(list, { replace = false } = {}) {
		const dance = state.dance;
		const base = replace ? [] : dance.versions;
		dance.versions = [...base, ...list];
		dance.version = base.length;
		loadVersion();
		scheduleSave();
	}

	function askNewVersion() {
		closeMenus();
		if (!state.dance) return;
		if (versionCount() >= MAX_VERSIONS) return toast(`A dance can have up to ${MAX_VERSIONS} versions. Delete one first.`, { error: true });
		const dialog = dom.newVersionDialog;
		if (typeof dialog?.showModal !== "function") return newVersion("copy");
		const from = state.dance.version + 1;
		dialog.querySelectorAll("[data-version-from]").forEach((node) => (node.textContent = `Version ${from}`));
		ask(dialog, (choice) => (choice === "copy" || choice === "blank") && newVersion(choice));
	}

	function newVersion(kind) {
		const dance = state.dance;
		if (!dance || versionCount() >= MAX_VERSIONS) return;
		syncVersion();
		const fromN = dance.version + 1;
		const n = versionCount() + 1;
		const copy = kind === "copy";
		const list = copy ? activeVersion().steps.map((s) => ({ ...s })) : blankSteps(store.duration || dance.duration);
		addVersions([{ steps: list, current: copy ? state.current : 0 }]);
		toast(copy ? `Made Version ${n}, a copy of Version ${fromN}` : `Made Version ${n}`);
	}

	function deleteVersion() {
		closeMenus();
		const dance = state.dance;
		if (!dance || versionCount() < 2) return;
		const before = snapshotVersions();
		const gone = dance.version;
		dance.versions.splice(gone, 1);
		dance.version = Math.max(0, gone - 1);
		loadVersion();
		scheduleSave();
		toast(`Deleted Version ${gone + 1}`, { actionLabel: "Undo", onAction: () => restoreVersions(before) });
	}

	/**
	 * Open a dialog whose buttons each return a value; call back with the one chosen
	 * ("" or "cancel" when closed without a choice).
	 */
	function ask(dialog, onChoice) {
		dialog.returnValue = "";
		dialog.addEventListener("close", () => onChoice(dialog.returnValue), { once: true });
		dialog.showModal();
	}

	// ---------- Practice ----------

	/** Closest step that isn't skipped, searching in `direction` first. */
	function nearestPractised(index, direction = 1) {
		const practised = store.practiceIndexes();
		if (!practised.length) return clamp(index, 0, steps().length - 1);
		if (practised.includes(index)) return index;
		const ahead = direction > 0 ? practised.find((i) => i > index) : [...practised].reverse().find((i) => i < index);
		return ahead ?? (direction > 0 ? practised[practised.length - 1] : practised[0]);
	}

	/**
	 * The steps being looped. Play all runs from the first to the last practised
	 * step and plays straight through skipped steps in between.
	 */
	function practiceRange() {
		const practised = store.practiceIndexes();
		if (state.playAll && practised.length > 1) return { from: practised[0], to: practised[practised.length - 1] };
		return { from: state.current, to: state.current };
	}

	function loopTimes() {
		const { from, to } = practiceRange();
		const list = steps();
		return { start: list[from].start, end: list[to].end };
	}

	/** Loop the practice range until paused, optionally from time `at` inside it. */
	function startLoop(at) {
		const { start, end } = loopTimes();
		dom.playError.hidden = true;
		looper.stop();
		player.pause();
		looper.start({ type: "loop", label: "", ranges: [{ start, end }], repeats: () => 0 });
		if (at !== undefined && at > start && at < end - 0.05) player.seek(at);
		renderStatus();
	}

	function openPractice() {
		if (!hasVideo() || state.practising) return;
		closeMenus();
		if (!dom.rename.hidden) finishRename(true, { refocus: false });
		hideEditPreview();
		state.practising = true;
		state.playAll = false;
		state.showNote = false;
		state.current = nearestPractised(currentIndex(), 1);
		root.classList.add("is-practising");
		chrome.enter(); // full screen must be asked for inside the tap
		history.pushState({ drPractice: true }, "", hashFor(state.dance.id, true));
		renderPractice();
		startLoop(); // practice opens playing
		saveResume();
	}

	/**
	 * Leave practice at once, then drop its history entry when we added one, so Back
	 * and ✕ end up in the same place. Closing first matters: Esc in full screen can
	 * call this twice (the key, then leaving full screen), and waiting for popstate
	 * let the second call go back a second time while the loop kept playing.
	 */
	function exitPractice() {
		if (!state.practising) return;
		const addedEntry = readHash().practise && history.state?.drPractice;
		closePractice();
		if (addedEntry) history.back(); // popstate -> route(), which finds nothing left to close
		else replaceHash(state.dance?.id);
	}

	function closePractice() {
		if (!state.practising) return;
		state.practising = false;
		root.classList.remove("is-practising");
		stopPlayback();
		chrome.exit();
		renderDance();
		updateTime();
		saveResume();
		$('[data-action="practise"]')?.focus({ preventScroll: true });
	}

	/** Loop step i on its own (leaves Play all). */
	function setCurrent(i, { at } = {}) {
		const wasPlaying = !video.paused;
		state.playAll = false;
		state.current = i;
		renderPractice();
		if (wasPlaying) startLoop(at);
		else {
			looper.stop();
			player.seek(at ?? steps()[i].start);
			updateTime();
		}
		saveResume();
	}

	function stepBy(delta) {
		if (!hasVideo()) return;
		if (!state.practising) {
			// Setup: move the playhead to the start of the next or previous step.
			const here = store.indexAt(video.currentTime + 0.01);
			const target = steps()[here + delta];
			if (!target) return notify(delta > 0 ? "That's the last step" : "That's the first step");
			looper.stop();
			player.seek(target.start);
			updateTime();
			return;
		}
		const practised = store.practiceIndexes();
		const base = state.playAll ? store.indexAt(video.currentTime + 0.01) : state.current;
		const target = delta > 0 ? practised.find((i) => i > base) : [...practised].reverse().find((i) => i < base);
		if (target === undefined) return chrome.osd(delta > 0 ? "That's the last step" : "That's the first step");
		if (state.playAll) {
			// Play all keeps running from the new step.
			player.seek(steps()[target].start);
			updateTime();
		} else {
			setCurrent(target);
		}
		chrome.osd(label(target));
	}

	function togglePlayAll() {
		if (!hasVideo()) return;
		if (!state.practising) return openPractice();
		if (store.practiceIndexes().length < 2) return;
		if (!state.playAll) {
			state.playAll = true;
			renderPractice();
			startLoop(); // a run-through starts from the first step
			chrome.osd("All steps");
		} else {
			const at = video.currentTime;
			const i = nearestPractised(store.indexAt(at + 0.01), 1);
			state.playAll = false;
			state.current = i;
			renderPractice();
			const step = steps()[i];
			const inside = at >= step.start && at < step.end;
			if (!video.paused) startLoop(inside ? at : undefined);
			else {
				looper.stop();
				if (!inside) player.seek(step.start);
			}
			chrome.osd(label(i));
		}
		saveResume();
	}

	function toggleNote() {
		state.showNote = !state.showNote;
		renderPractice();
	}

	/** Dragging the practice timeline into another step loops that step from there. */
	function practiceSeek(time) {
		if (state.playAll) {
			const { start, end } = loopTimes();
			player.seek(clamp(time, start, end - 0.05));
			return updateTime();
		}
		let t = time;
		let i = store.indexAt(t);
		if (steps()[i].skip) {
			i = nearestPractised(i, 1);
			t = steps()[i].start;
		}
		if (i !== state.current) return setCurrent(i, { at: t });
		player.seek(t);
		updateTime();
	}

	// ---------- Setup ----------

	// On the setup page, the step under the playhead is the one the toolbar edits.

	const takeSnapshot = () => store.snapshot();

	function updateHistoryButtons() {
		dom.undo.disabled = state.undoStack.length === 0;
		dom.redo.disabled = state.redoStack.length === 0;
	}

	/** Record a change for undo. Pass the snapshot taken before the change, or take one now. */
	function pushUndo(before = takeSnapshot()) {
		state.undoStack.push(before);
		if (state.undoStack.length > 50) state.undoStack.shift();
		state.redoStack = [];
		updateHistoryButtons();
	}

	function undo() {
		const snapshot = state.undoStack.pop();
		if (!snapshot) return;
		state.redoStack.push(takeSnapshot());
		store.restore(snapshot);
		updateHistoryButtons();
	}

	function redo() {
		const snapshot = state.redoStack.pop();
		if (!snapshot) return;
		state.undoStack.push(takeSnapshot());
		store.restore(snapshot);
		updateHistoryButtons();
	}

	/** The step under the playhead. */
	const currentIndex = () => store.indexAt(video.currentTime);

	/** Put the playhead just inside a step, so it becomes the current step. */
	function goToStep(i) {
		const step = steps()[i];
		if (!step) return;
		looper.stop();
		player.pause();
		player.seek(Math.min(step.start + 0.01, step.end - 0.01));
		updateTime();
		renderSetup();
	}

	function editReady() {
		if (!hasVideo() || state.practising) return false;
		looper.stop();
		player.pause();
		return true;
	}

	/** Split: cut the step under the playhead there; the part after it becomes a new step. */
	function splitStep() {
		if (!editReady()) return;
		const before = takeSnapshot();
		const i = store.split(video.currentTime);
		if (i < 0) return toast("That's too close to the start or end of a step. Move the playhead a little.", { error: true });
		pushUndo(before);
	}

	/** Trim start: the current step now starts at the playhead (the step before gets longer). */
	function trimStart() {
		if (!editReady()) return;
		const i = currentIndex();
		if (i === 0) return toast("The first step always starts at the beginning of the video", { error: true });
		const t = video.currentTime;
		const { max } = store.endLimits(i - 1);
		if (t > max) return toast(`That's too close to the end of ${label(i).toLowerCase()}`, { error: true });
		if (Math.abs(t - steps()[i].start) < 0.01) return; // already starts here
		pushUndo();
		store.setEnd(i - 1, t);
	}

	/** Trim end: the current step now ends at the playhead (the step after gets longer). */
	function trimEnd() {
		if (!editReady()) return;
		const i = currentIndex();
		if (i === steps().length - 1) return toast("The last step always ends with the video", { error: true });
		const t = video.currentTime;
		const { min } = store.endLimits(i);
		if (t < min) return toast(`That's too close to the start of ${label(i).toLowerCase()}`, { error: true });
		pushUndo();
		const end = store.setEnd(i, t);
		// The playhead now sits where the next step starts; keep it in this step.
		player.seek(Math.max(steps()[i].start, end - 0.04));
		updateTime();
		renderSetup();
	}

	/** Join step i (the current step by default) to the one before it; the first step joins the one after. */
	function joinStep(i = currentIndex()) {
		if (!editReady()) return;
		if (steps().length < 2) return toast("There's only one step", { error: true });
		const before = takeSnapshot();
		const kept = store.joinStep(i);
		if (kept < 0) return;
		pushUndo(before);
		// Never leave every step skipped.
		if (!store.practiceIndexes().length) store.update(kept, { skip: false });
		renderSetup();
	}

	function toggleSkip(i = currentIndex()) {
		const step = steps()[i];
		if (!step) return;
		const skip = !step.skip;
		if (skip && store.practiceIndexes().length <= 1) return toast("Keep at least one step to practise", { error: true });
		pushUndo();
		store.update(i, { skip });
	}

	function toggleNoteBox() {
		const i = currentIndex();
		const step = steps()[i];
		if (!step) return;
		if (dom.note.hidden) {
			state.noteOpenFor = i;
			renderStrip(i);
			dom.note.focus({ preventScroll: true });
		} else if (step.notes.trim()) {
			dom.note.focus();
		} else {
			state.noteOpenFor = -1;
			renderStrip(i);
		}
	}

	/** Move step i's end (the next step starts there) and show that frame. */
	function setStepEnd(i, time) {
		const t = store.setEnd(i, time);
		if (t === null) return null;
		player.seek(t);
		updateTime();
		return t;
	}

	/** While dragging a marker, move it and preview the frame without re-rendering. */
	function previewEnd(i, time) {
		const limits = store.endLimits(i);
		if (!limits) return null;
		const t = clamp(time, limits.min, limits.max);
		const handle = dom.cuts.querySelector(`[data-cut="${i}"]`);
		if (handle) handle.style.left = `${(t / store.duration) * 100}%`;
		video.currentTime = t;
		dom.currentTime.textContent = formatTime(t);
		return t;
	}

	function playStepOnce(i) {
		const step = steps()[i];
		if (!step) return;
		looper.stop();
		player.seek(step.start);
		looper.start({ type: "play", label: label(i), ranges: [{ start: step.start, end: step.end }], repeats: () => 1 });
	}

	// ---------- Hover preview of the edit buttons (mouse and keyboard focus) ----------

	/** What an edit button would do right now: a caption, and the parts of the timeline that would change. */
	function describeEdit(action) {
		const list = steps();
		const t = video.currentTime;
		const i = currentIndex();
		const step = list[i];
		if (!step) return null;
		const secs = (x) => `${Math.abs(x).toFixed(1)}s`;
		if (action === "split") {
			if (t - step.start < MIN_STEP || step.end - t < MIN_STEP) return { text: "Too close to the edge of a step to split", invalid: true };
			return {
				text: `Split ${label(i).toLowerCase()} at ${formatTime(t)} into ${secs(t - step.start)} + ${secs(step.end - t)}`,
				regions: [{ from: t, to: step.end }],
				line: t,
			};
		}
		if (action === "trim-start") {
			if (i === 0) return null;
			if (t > store.endLimits(i - 1).max) return { text: `Too close to the end of ${label(i).toLowerCase()}`, invalid: true };
			if (t - step.start < 0.01) return { text: `${label(i)} already starts here`, invalid: true };
			return {
				text: `${label(i)} starts at ${formatTime(t)} · ${label(i - 1).toLowerCase()} +${secs(t - step.start)}`,
				regions: [{ from: step.start, to: t, color: stepColor(i - 1, list[i - 1]) }],
				line: t,
				fade: i - 1,
			};
		}
		if (action === "trim-end") {
			if (i === list.length - 1) return null;
			if (t < store.endLimits(i).min) return { text: `Too close to the start of ${label(i).toLowerCase()}`, invalid: true };
			return {
				text: `${label(i)} ends at ${formatTime(t)} · ${label(i + 1).toLowerCase()} +${secs(step.end - t)}`,
				regions: [{ from: t, to: step.end, color: stepColor(i + 1, list[i + 1]) }],
				line: t,
				fade: i,
			};
		}
		if (action === "join") {
			if (list.length < 2) return null;
			const kept = i > 0 ? i - 1 : 1;
			const total = Math.max(step.end, list[kept].end) - Math.min(step.start, list[kept].start);
			return {
				text: `${label(i)} joins ${label(kept).toLowerCase()} · one ${secs(total)} step`,
				regions: [{ from: step.start, to: step.end, color: stepColor(kept, list[kept]) }],
				fade: i > 0 ? i - 1 : 0,
			};
		}
		return null;
	}

	function showEditPreview(action) {
		const d = store.duration;
		if (!(d > 0) || state.practising || !hasVideo()) return;
		const info = describeEdit(action);
		if (!info) return hideEditPreview();
		const pct = (x) => `${(clamp(x, 0, d) / d) * 100}%`;
		const nodes = (info.regions || []).map((r) => {
			const node = document.createElement("div");
			node.className = `dr-preview-region${r.color ? "" : " is-new"}`;
			node.style.left = pct(r.from);
			node.style.width = `${((clamp(r.to, 0, d) - clamp(r.from, 0, d)) / d) * 100}%`;
			if (r.color) node.style.setProperty("--preview-color", r.color);
			return node;
		});
		if (info.line !== undefined) {
			const line = document.createElement("div");
			line.className = "dr-preview-line";
			line.style.left = pct(info.line);
			nodes.push(line);
		}
		dom.seekPreview.replaceChildren(...nodes);
		// Fade the marker that would move or go away.
		dom.cuts.querySelectorAll(".dr-cut").forEach((cut) => cut.classList.toggle("is-going", Number(cut.dataset.cut) === info.fade));
		state.editPreview = true;
		dom.editCaption.textContent = info.text;
		dom.editCaption.classList.toggle("is-invalid", !!info.invalid);
	}

	function hideEditPreview() {
		if (!state.editPreview) return;
		state.editPreview = false;
		dom.seekPreview.replaceChildren();
		dom.cuts.querySelectorAll(".is-going").forEach((cut) => cut.classList.remove("is-going"));
		dom.editCaption.textContent = "";
		dom.editCaption.classList.remove("is-invalid");
		updateTime();
	}

	// ---------- Generic playback ----------

	function togglePlay() {
		if (!hasVideo()) return;
		if (!video.paused) return player.pause();
		if (state.practising) {
			const { start, end } = loopTimes();
			const status = looper.status();
			if (status && Math.abs(status.range.start - start) < 0.01 && Math.abs(status.range.end - end) < 0.01) {
				if (video.currentTime < start - 0.05 || video.currentTime >= end) player.seek(start);
				return void safePlay();
			}
			return startLoop(video.currentTime);
		}
		if (video.ended) player.seek(0);
		safePlay();
	}

	function nudge(delta) {
		if (!hasVideo()) return;
		player.nudge(delta);
		updateTime();
	}

	function frameStep(direction) {
		if (!hasVideo()) return;
		player.step(direction);
		updateTime();
	}

	// ---------- Rendering ----------

	function renderDance() {
		if (state.view !== "dance") return;
		if (!store.practiceIndexes().includes(state.current)) state.current = nearestPractised(state.current, 1);
		renderSegments(dom.seekSegments, { steps: steps(), duration: store.duration, current: currentIndex(), range: null });
		renderSetup();
		renderPractice();
		renderStatus();
	}

	let renderedCurrent = -1;
	function renderSetup() {
		const list = steps();
		if (!list.length) return;
		const cur = currentIndex();
		renderedCurrent = cur;
		// Highlight the current step's start and end markers (what Trim start / Trim end move).
		renderCuts(dom.cuts, { steps: list, duration: store.duration, selected: [cur - 1, cur], label });
		renderChips(dom.chips, { steps: list, selected: cur, number, label }, icon);
		dom.seekSegments.querySelectorAll(".dr-seg").forEach((seg, i) => seg.classList.toggle("is-current", i === cur));
		dom.trimStart.disabled = cur === 0;
		dom.trimEnd.disabled = cur === list.length - 1;
		dom.join.disabled = list.length < 2;
		renderStrip(cur);
		updateHistoryButtons();
	}

	/** The current step's strip: its name, length, and Play / Skip / Note. */
	function renderStrip(i) {
		const step = steps()[i];
		if (!step) return;
		if (Number(dom.strip.dataset.index) !== i && state.noteOpenFor !== i) state.noteOpenFor = -1;
		dom.strip.dataset.index = String(i);
		dom.strip.style.setProperty("--step-color", stepColor(i, step));
		dom.strip.setAttribute("aria-label", label(i));
		dom.stripTime.textContent = `${formatTime(step.start)} – ${formatTime(step.end)} · ${formatLength(step.end - step.start)}`;
		dom.stripSkip.setAttribute("aria-pressed", String(step.skip));
		dom.stripSkip.title = step.skip ? "Skipped when practising. Tap to practise it again." : "Leave this part out when practising";
		const showNote = state.noteOpenFor === i || Boolean(step.notes.trim());
		dom.note.hidden = !showNote;
		dom.stripNote.setAttribute("aria-expanded", String(showNote));
		if (document.activeElement !== dom.note) dom.note.value = step.notes;
		positionStrip();
	}

	/** Point the step popover at the selected chip, keeping it inside the panel. */
	function positionStrip() {
		const chip = dom.chips.querySelector(".is-selected");
		const container = dom.strip.parentElement;
		if (!chip || !container.clientWidth) return;
		const style = getComputedStyle(container);
		const left = container.getBoundingClientRect().left + parseFloat(style.paddingLeft);
		const width = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
		const chipBox = chip.getBoundingClientRect();
		const center = clamp(chipBox.left + chipBox.width / 2 - left, 0, width);
		const bubble = dom.strip.offsetWidth;
		const x = clamp(center - 28, 0, Math.max(0, width - bubble));
		dom.strip.style.setProperty("--bubble-x", `${Math.round(x)}px`);
		dom.strip.style.setProperty("--arrow-x", `${Math.round(clamp(center - x, 14, bubble - 14))}px`);
	}

	function renderPractice() {
		if (!state.practising) return;
		const practised = store.practiceIndexes();
		if (practised.length < 2) state.playAll = false;
		renderSegments(dom.pSegments, { steps: steps(), duration: store.duration, current: -1, range: practiceRange() });
		// The repeat mode (this step / all steps) only means something with two or more steps.
		dom.repeatParts.forEach((part) => (part.hidden = practised.length < 2));
		dom.playAllBtn.setAttribute("aria-pressed", String(state.playAll));
		dom.playAllBtn.title = state.playAll ? "Repeat all steps (A)" : "Repeat this step (A)";
		dom.pickAllBtn.setAttribute("aria-pressed", String(state.playAll));
		dom.pMode.textContent = state.playAll ? "All steps" : "This step";
		dom.noteBtn.hidden = !store.hasNotes();
		dom.noteBtn.setAttribute("aria-pressed", String(state.showNote));
		renderPracticeNow(true);
	}

	/** The parts of practice that follow the playhead (the step changes during Play all). */
	function renderPracticeNow(force = false) {
		if (!state.practising) return;
		const list = steps();
		const i = state.playAll ? store.indexAt(video.currentTime) : state.current;
		if (!force && i === state.practiceIndex) return;
		state.practiceIndex = i;
		const n = number(i);
		const total = store.practiceIndexes().length;
		const version = versionCount() > 1 ? ` · V${state.dance.version + 1}` : "";
		dom.pTitle.textContent = (state.playAll ? `All steps · ${n ? `step ${n}` : "skipped part"}` : `Step ${n} / ${total}`) + version;
		dom.pNum.textContent = n ? String(n) : "–";
		const note = list[i]?.notes.trim();
		dom.pNote.hidden = !state.showNote;
		dom.pNote.textContent = note || `No note for ${n ? `step ${n}` : "this part"}`;
		dom.pNote.classList.toggle("is-empty", !note);
		if (!dom.stepPop.hidden) renderStepPicker();
	}

	function renderStepPicker() {
		renderChips(
			dom.pChips,
			{ steps: steps(), selected: state.playAll ? -1 : state.current, number, label, practisedOnly: true, action: "pick-step" },
			icon,
		);
	}

	function renderStatus() {
		const status = looper.status();
		dom.pLoop.textContent = state.practising && status?.type === "loop" ? `Loop ${status.iteration}` : "";
	}

	function setSeekUi(input, progress, t, d, scrubbing) {
		if (!scrubbing) input.value = String(t);
		input.setAttribute("aria-valuetext", `${formatTime(t, 0)} of ${formatTime(d, 0)}`);
		progress.style.setProperty("--progress", d > 0 ? String(clamp(t / d, 0, 1)) : "0");
	}

	function updateTime() {
		const t = video.currentTime;
		const d = store.duration || 0;
		dom.currentTime.textContent = formatTime(t);
		setSeekUi(dom.seek, dom.seekProgress, t, d, state.scrubbing);
		setSeekUi(dom.pSeek, dom.pProgress, t, d, state.pScrubbing);
		if (!steps().length || state.view !== "dance") return;
		if (state.practising) return renderPracticeNow();
		const under = store.indexAt(t);
		if (under !== renderedCurrent && !state.dragging && document.activeElement !== dom.note) renderSetup();
	}

	let uiFrame = 0;
	function uiLoop() {
		updateTime();
		uiFrame = video.paused ? 0 : requestAnimationFrame(uiLoop);
	}

	// ---------- Data: export, import, delete ----------

	/** Export the steps. With more than one version, ask whether to export the open one or all of them. */
	function askExport() {
		closeMenus();
		const dance = state.dance;
		if (!dance) return;
		const count = versionCount();
		const dialog = dom.exportDialog;
		if (count < 2 || typeof dialog?.showModal !== "function") return exportJson("one");
		dialog.querySelectorAll("[data-export-one]").forEach((node) => (node.textContent = `Version ${dance.version + 1}`));
		dialog.querySelectorAll("[data-export-all]").forEach((node) => (node.textContent = `All ${count} versions`));
		ask(dialog, (choice) => (choice === "one" || choice === "all") && exportJson(choice));
	}

	/** @param {"one" | "all"} which the open version, or every version */
	async function exportJson(which) {
		const dance = state.dance;
		if (!dance) return;
		syncVersion();
		const count = versionCount();
		const all = which === "all" && count > 1;
		const text = exportSteps(dance, all ? dance.versions.map((v) => v.steps) : [activeVersion().steps]);
		const base = dance.name.replace(/[^\w\- ]+/g, "").trim() || "dance";
		const part = count < 2 ? "" : all ? "-all" : `-v${dance.version + 1}`;
		const done = count < 2 ? "Exported steps" : all ? `Exported ${count} versions` : `Exported Version ${dance.version + 1}`;
		if (downloadText(`${base}${part}-steps.json`, text)) return toast(done);
		if (await copyText(text)) toast("Your browser couldn't download the file, so the steps were copied to the clipboard instead.", { timeout: 7000 });
		else toast("Your browser couldn't export the steps.", { error: true });
	}

	/**
	 * Import a steps file. Its versions are added after the dance's own, never
	 * over them, except a dance's only version when nothing has been done to it yet.
	 */
	function importText(text) {
		const dance = state.dance;
		if (!dance) return;
		let parsed;
		try {
			parsed = parseStepsJson(text, store.duration || dance.duration);
		} catch (error) {
			return toast(error.message, { error: true });
		}
		const before = snapshotVersions();
		const replace = versionCount() === 1 && isBlank(activeVersion().steps);
		const room = MAX_VERSIONS - (replace ? 0 : versionCount());
		if (room <= 0) return toast(`A dance can have up to ${MAX_VERSIONS} versions. Delete one to import more.`, { error: true });
		const list = parsed.versions.slice(0, room).map((v) => ({ steps: v.map(toSaved), current: 0 }));
		addVersions(list, { replace });

		const first = dance.version + 1;
		const last = first + list.length - 1;
		let message;
		if (versionCount() === 1) message = `Imported ${plural(steps().length, "step")}`;
		else if (list.length === 1) message = `Added as Version ${first}`;
		else message = `Added Versions ${first}–${last}`;
		if (list.length < parsed.versions.length) message += ` (${list.length} of ${parsed.versions.length}: a dance can have up to ${MAX_VERSIONS})`;
		toast(message, { actionLabel: "Undo", onAction: () => restoreVersions(before) });

		const length = store.duration || dance.duration;
		if (parsed.duration && Math.abs(parsed.duration - length) > 1) {
			toast("That file was made for a video of a different length, so the steps may not line up.", { error: true, timeout: 8000 });
		}
	}

	/** Ask before deleting a dance; deleting can't be undone. */
	function confirmDelete(id, name) {
		const dialog = dom.deleteDialog;
		if (typeof dialog?.showModal !== "function") {
			if (window.confirm(`Delete ${name}? This removes the video and its steps from this device.`)) removeDance(id, name);
			return;
		}
		closeMenus();
		dom.deleteName.textContent = name;
		dialog.returnValue = "";
		dialog.addEventListener(
			"close",
			() => {
				if (dialog.returnValue === "delete") removeDance(id, name);
			},
			{ once: true },
		);
		dialog.showModal();
	}

	async function removeDance(id, name) {
		// Close the dance first, without saving: leaving it later would save it
		// (its resume point) and bring it back, minus its video.
		const wasOpen = state.dance?.id === id;
		if (wasOpen) leaveDance({ save: false });
		state.memory.delete(id);
		if (typeof id === "number") await deleteDance(id);
		toast(`Deleted ${name}`);
		if (wasOpen) goUp();
		else if (state.view === "library") renderLibrary();
	}

	// ---------- Events: video ----------

	video.addEventListener("loadedmetadata", applyVideoShape);
	video.addEventListener("play", () => {
		root.classList.add("is-playing");
		$$(".dr-play-toggle").forEach((b) => b.setAttribute("aria-label", "Pause (Space)"));
		dom.playError.hidden = true;
		if (!uiFrame) uiFrame = requestAnimationFrame(uiLoop);
		renderStatus();
	});
	video.addEventListener("pause", () => {
		root.classList.remove("is-playing");
		$$(".dr-play-toggle").forEach((b) => b.setAttribute("aria-label", "Play (Space)"));
		updateTime();
		renderStatus();
		saveResume();
	});
	video.addEventListener("seeked", () => {
		updateTime();
		waitForFrame(video).then(fixThumb);
	});
	let lastResumeSave = 0;
	video.addEventListener("timeupdate", () => {
		fixThumb();
		if (video.paused) updateTime();
		else if (Date.now() - lastResumeSave > 3000) {
			lastResumeSave = Date.now();
			saveResume(); // so a refresh comes back close to where you were
		}
	});
	video.addEventListener("ratechange", () => renderSpeed());
	video.addEventListener("volumechange", renderToggles);
	video.addEventListener("error", () => {
		if (!hasVideo()) return;
		stopPlayback();
		dom.playError.textContent = UNSUPPORTED;
		dom.playError.hidden = false;
	});
	// Setup: clicking the video plays and pauses, and a double click or double tap
	// opens practice (which starts playing on its own, so the first click's toggle
	// doesn't matter). Practice handles taps itself (practice.js).
	let lastVideoClick = -Infinity;
	video.addEventListener("click", (event) => {
		if (state.practising) return;
		if (event.timeStamp - lastVideoClick < DOUBLE_TAP_MS) {
			lastVideoClick = -Infinity;
			return openPractice(); // inside the click, so practice can go full screen
		}
		lastVideoClick = event.timeStamp;
		togglePlay();
	});

	// Setup seek bar
	dom.seek.addEventListener("pointerdown", () => (state.scrubbing = true));
	const endScrub = () => (state.scrubbing = false);
	dom.seek.addEventListener("pointerup", endScrub);
	dom.seek.addEventListener("pointercancel", endScrub);
	dom.seek.addEventListener("change", endScrub);
	dom.seek.addEventListener("input", () => {
		player.seek(Number(dom.seek.value));
		updateTime();
	});

	// Practice seek bar
	dom.pSeek.addEventListener("pointerdown", () => {
		state.pScrubbing = true;
		chrome.scrubbing = true;
	});
	const endPracticeScrub = () => {
		if (!state.pScrubbing) return;
		state.pScrubbing = false;
		chrome.scrubbing = false;
	};
	dom.pSeek.addEventListener("pointerup", endPracticeScrub);
	dom.pSeek.addEventListener("pointercancel", endPracticeScrub);
	dom.pSeek.addEventListener("change", endPracticeScrub);
	dom.pSeek.addEventListener("input", () => practiceSeek(Number(dom.pSeek.value)));

	// ---------- Events: cut handles (drag, click, keys) ----------

	const timeFromX = (clientX) => {
		const rect = dom.cuts.getBoundingClientRect();
		return clamp((clientX - rect.left) / rect.width, 0, 1) * store.duration;
	};

	dom.cuts.addEventListener("pointerdown", (event) => {
		const handle = event.target.closest(".dr-cut");
		if (!handle) return;
		event.preventDefault();
		handle.setPointerCapture(event.pointerId);
		state.dragging = { handle, index: Number(handle.dataset.cut), startX: event.clientX, moved: false, time: null };
		looper.stop();
		player.pause();
	});
	dom.cuts.addEventListener("pointermove", (event) => {
		const drag = state.dragging;
		if (!drag) return;
		if (!drag.moved && Math.abs(event.clientX - drag.startX) < 4) return;
		if (!drag.moved) {
			drag.moved = true;
			pushUndo();
		}
		drag.time = previewEnd(drag.index, timeFromX(event.clientX));
	});
	const endDrag = () => {
		const drag = state.dragging;
		if (!drag) return;
		state.dragging = null;
		// A marker is where the step after it starts: tapping it goes to that step.
		if (drag.moved && drag.time !== null) setStepEnd(drag.index, drag.time);
		else goToStep(drag.index + 1);
		dom.cuts.querySelector(`[data-cut="${drag.index}"]`)?.focus({ preventScroll: true });
	};
	dom.cuts.addEventListener("pointerup", endDrag);
	dom.cuts.addEventListener("pointercancel", endDrag);
	dom.cuts.addEventListener("keydown", (event) => {
		const handle = event.target.closest(".dr-cut");
		if (!handle) return;
		const i = Number(handle.dataset.cut);
		if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
			event.preventDefault();
			pushUndo();
			const amount = (event.shiftKey ? 1 : 0.1) * (event.key === "ArrowLeft" ? -1 : 1);
			setStepEnd(i, steps()[i].end + amount);
		} else if (event.key === "Delete" || event.key === "Backspace") {
			event.preventDefault();
			joinStep(i + 1);
		} else if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			goToStep(i + 1);
		}
	});

	// ---------- Events: edit toolbar preview ----------

	dom.editBar.addEventListener("pointerover", (event) => {
		if (event.pointerType !== "mouse") return; // phones have no hover
		const button = event.target.closest(".dr-tool[data-action]");
		if (button && !button.disabled) showEditPreview(button.dataset.action);
	});
	dom.editBar.addEventListener("pointerout", (event) => {
		const button = event.target.closest(".dr-tool");
		if (button && !button.contains(event.relatedTarget)) hideEditPreview();
	});
	dom.editBar.addEventListener("focusin", (event) => {
		const button = event.target.closest(".dr-tool[data-action]");
		if (button?.matches(":focus-visible")) showEditPreview(button.dataset.action);
	});
	dom.editBar.addEventListener("focusout", hideEditPreview);
	// Clear the preview before the edit runs, so it never shows a stale picture.
	dom.editBar.addEventListener("click", hideEditPreview, true);
	video.addEventListener("play", hideEditPreview);
	video.addEventListener("seeking", hideEditPreview);

	// ---------- Events: notes and the step popover (setup) ----------

	dom.chips.addEventListener("scroll", positionStrip, { passive: true });
	window.addEventListener("resize", () => state.view === "dance" && !state.practising && positionStrip());

	dom.note.addEventListener("input", () => {
		const i = Number(dom.strip.dataset.index);
		if (steps()[i]) store.update(i, { notes: dom.note.value });
	});
	// Refresh the note dots on the chips once typing is done.
	dom.note.addEventListener("change", () => renderSetup());
	dom.note.addEventListener("blur", () => renderSetup());

	// ---------- Events: files, drag and drop ----------

	dom.fileInput.addEventListener("change", () => {
		const file = dom.fileInput.files?.[0];
		if (!file) return;
		if (state.filePurpose === "relink") relink(file);
		else addVideo(file);
	});

	const hasFiles = (event) => [...(event.dataTransfer?.types || [])].includes("Files");
	let dragDepth = 0;
	root.addEventListener("dragenter", (event) => {
		if (!hasFiles(event) || state.view !== "library") return;
		dragDepth++;
		root.classList.add("is-dragover");
	});
	root.addEventListener("dragleave", (event) => {
		if (!hasFiles(event)) return;
		dragDepth = Math.max(0, dragDepth - 1);
		if (!dragDepth) root.classList.remove("is-dragover");
	});
	root.addEventListener("dragover", (event) => {
		if (!hasFiles(event) || state.view !== "library") return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
	});
	root.addEventListener("drop", (event) => {
		if (!hasFiles(event)) return;
		event.preventDefault();
		dragDepth = 0;
		root.classList.remove("is-dragover");
		if (state.view !== "library") return;
		const files = [...event.dataTransfer.files];
		addVideo(files.find((f) => f.type.startsWith("video/")) || files[0]);
	});
	window.addEventListener("dragover", (event) => hasFiles(event) && event.preventDefault());
	window.addEventListener("drop", (event) => hasFiles(event) && event.preventDefault());

	dom.jsonInput.addEventListener("change", async () => {
		const file = dom.jsonInput.files?.[0];
		if (!file) return;
		try {
			importText(await file.text());
		} catch {
			toast("That file couldn't be read", { error: true });
		}
	});

	// ---------- Rename ----------

	/**
	 * Show the dance name. The last word goes in a no-wrap span with the pencil,
	 * so the pencil always sits right after the name and never on a line of its own.
	 */
	function showDanceName(name) {
		const cut = name.lastIndexOf(" ") + 1;
		dom.danceName.textContent = name.slice(0, cut);
		dom.danceNameLast.textContent = name.slice(cut);
		dom.renameBtn.title = name;
	}

	// Rename: tap the dance name at the top to edit it in place.
	function startRename() {
		if (!state.dance) return;
		dom.rename.value = state.dance.name;
		dom.renameBtn.hidden = true;
		dom.rename.hidden = false;
		dom.rename.focus();
		dom.rename.select();
	}

	/** Close the name editor; save the new name unless cancelled. */
	function finishRename(save, { refocus = true } = {}) {
		if (dom.rename.hidden) return;
		const name = dom.rename.value.trim().slice(0, 80);
		dom.rename.hidden = true;
		dom.renameBtn.hidden = false;
		if (save && state.dance && name && name !== state.dance.name) {
			state.dance.name = name;
			showDanceName(name);
			document.title = `${name} · Dance Rehearsal`;
			scheduleSave();
			toast("Renamed", { timeout: 1500 });
		}
		if (refocus) dom.renameBtn.focus();
	}

	dom.rename.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			finishRename(true);
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			finishRename(false);
		}
	});
	// Tapping elsewhere saves too.
	dom.rename.addEventListener("blur", () => finishRename(true, { refocus: false }));

	// ---------- Events: buttons ----------

	const cardId = (button) => parseId(button.closest(".dr-dance-card").dataset.id);

	const actions = {
		choose: () => chooseFile("add"),
		relink: () => chooseFile("relink"),
		sample: trySample,
		library: goUp,
		help: () => (state.view === "help" ? goUp() : openHelp()),
		"open-dance": (button) => go(cardId(button)),
		menu: (button) => toggleSetupPop(dom.menu, button),
		practise: openPractice,
		"exit-practice": exitPractice,
		"main-play": togglePlay,
		nudge: (button) => nudge(Number(button.dataset.amount)),
		rename: startRename,
		"speed-menu": (button) => {
			if (state.practising) chrome.togglePop(dom.pSpeedPop, button);
			else toggleSetupPop(dom.setupSpeedPop, button);
		},
		speed: (button) => {
			applySpeed(Number(button.dataset.speed));
			if (state.practising) chrome.closePops();
			else {
				closeMenus();
				$('.dr-panel [data-action="speed-menu"]')?.focus({ preventScroll: true });
			}
		},
		mirror: toggleMirror,
		mute: toggleMute,
		note: toggleNote,
		split: splitStep,
		"trim-start": trimStart,
		"trim-end": trimEnd,
		join: () => joinStep(),
		undo,
		redo,
		// Tapping a step number selects it and plays it once.
		chip: (button) => {
			const i = Number(button.dataset.index);
			playStepOnce(i);
			renderSetup();
		},
		"step-skip": () => toggleSkip(Number(dom.strip.dataset.index)),
		"step-note": toggleNoteBox,
		"step-picker": (button) => {
			renderStepPicker();
			chrome.togglePop(dom.stepPop, button);
		},
		"pick-step": (button) => {
			const i = Number(button.dataset.index);
			chrome.closePops();
			setCurrent(i);
			chrome.osd(label(i));
		},
		// "All steps" at the top of the step list: the same as switching repeat to all.
		"pick-all": () => {
			chrome.closePops();
			if (!state.playAll) togglePlayAll();
		},
		"prev-step": () => stepBy(-1),
		"next-step": () => stepBy(1),
		"play-all": togglePlayAll,
		export: askExport,
		"version-menu": (button) => {
			renderVersionList();
			toggleSetupPop(dom.versionMenu, button);
		},
		"pick-version": (button) => {
			closeMenus();
			switchVersion(Number(button.dataset.version));
			dom.versionBtn.focus({ preventScroll: true });
		},
		"new-version": askNewVersion,
		"delete-version": deleteVersion,
		import: () => {
			closeMenus();
			dom.jsonInput.value = "";
			dom.jsonInput.click();
		},
		"delete-dance": () => state.dance && confirmDelete(state.dance.id, state.dance.name),
	};

	root.addEventListener("click", (event) => {
		const target = event.target.closest("[data-action]");
		// Clicking anywhere outside a setup menu closes it.
		if (!event.target.closest(".dr-menu-anchor")) closeMenus();
		if (!target || !root.contains(target) || target.disabled) return;
		actions[target.dataset.action]?.(target);
	});

	// Any key in practice brings the controls back for a moment.
	document.addEventListener("keydown", (event) => {
		if (state.practising && event.key !== "Escape") chrome.show();
	});

	// Remember where we were
	window.addEventListener("pagehide", () => {
		saveResume();
		saveNow.flush();
	});
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState !== "hidden") return;
		saveResume();
		saveNow.flush();
	});
	window.addEventListener("hashchange", route);
	window.addEventListener("popstate", route);

	const inSetup = () => state.view === "dance" && !state.practising;

	bindKeyboard(
		{
			togglePlay,
			nudge,
			frame: frameStep,
			split: () => inSetup() && splitStep(),
			trimStart: () => inSetup() && trimStart(),
			trimEnd: () => inSetup() && trimEnd(),
			join: () => inSetup() && joinStep(),
			undo: () => inSetup() && undo(),
			redo: () => inSetup() && redo(),
			playAll: togglePlayAll,
			toggleMirror,
			toggleMute,
			nextStep: () => stepBy(1),
			prevStep: () => stepBy(-1),
			arrowStep: (direction) => {
				if (!state.practising) return false;
				stepBy(direction);
			},
			speedPreset: (i) => applySpeed(SPEEDS[i]),
			toggleHelp: () => {
				if (state.practising) return;
				if (state.view === "help") goUp();
				else openHelp();
			},
			escape: () => {
				if (state.practising) {
					const popOpen = [dom.pSpeedPop, dom.stepPop].some((pop) => !pop.hidden);
					if (popOpen) chrome.closePops();
					else exitPractice();
					return;
				}
				if (state.view === "help") return goUp();
				closeMenus();
			},
		},
		() => state.view === "dance" && hasVideo(),
	);

	// ---------- Start ----------

	renderToggles();
	renderSpeed(prefs.speed);
	isStorageAvailable().then((ok) => {
		dom.storageNote.hidden = ok;
		route();
	});
}
