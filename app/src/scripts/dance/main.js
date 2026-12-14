// Dance Practice Player: library of saved dances, step set-up and practice.
// Routes: (no hash) = library, #dance=<id>&mode=setup|practise = one dance.

import { createPlayer, UnsupportedVideoError } from "./player.js";
import { createLooper } from "./looper.js";
import { createStepStore, evenSteps, exportSteps, MIN_STEP, parseStepsJson, toSaved } from "./steps.js";
import {
	copyText,
	deleteDance,
	downloadText,
	formatBytes,
	getDance,
	getMedia,
	isStorageAvailable,
	listDances,
	loadPrefs,
	newId,
	requestPersistence,
	saveDance,
	saveMedia,
	savePrefs,
	storageEstimate,
} from "./db.js";
import { createIconFactory, createToaster, renderCuts, renderDanceList, renderPills, renderSegments, renderStepList, stepColor } from "./ui.js";
import { bindKeyboard } from "./keyboard.js";
import { clamp, debounce, formatTime, waitForEvent } from "./util.js";

const SPEEDS = [0.25, 0.5, 0.75, 1];
const SAMPLE_JSON = "/tools/dance-practice/sample-dance.json";
const UNSUPPORTED = "This video format isn't supported by your browser. Try an MP4 (H.264) file.";
const DEFAULT_PREFS = { speed: 1, mirror: true, muted: false };

function sanitizePrefs(prefs) {
	const pick = (value, allowed, fallback) => (allowed.includes(Number(value)) ? Number(value) : fallback);
	return {
		speed: pick(prefs.speed, SPEEDS, 1),
		mirror: prefs.mirror !== false, // on unless the user turned it off
		muted: prefs.muted === true,
	};
}

/** "my_dance-final.mp4" -> "My dance final" */
function prettyName(fileName) {
	const base = fileName.replace(/\.[^.]+$/, "").replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();
	const short = base.length > 60 ? `${base.slice(0, 57).trim()}…` : base;
	return short ? short[0].toUpperCase() + short.slice(1) : "My dance";
}

export function initDancePractice(root) {
	if (!root) return;

	const $ = (selector) => root.querySelector(selector);
	const $$ = (selector) => [...root.querySelectorAll(selector)];

	const dom = {
		fileInput: $("[data-file-input]"),
		jsonInput: $("[data-json-input]"),
		library: $("[data-library]"),
		welcome: $("[data-welcome]"),
		shelf: $("[data-shelf]"),
		danceList: $("[data-dance-list]"),
		sampleExtra: $("[data-sample-extra]"),
		storageLine: $("[data-storage-line]"),
		libraryError: $("[data-library-error]"),
		storageNote: $("[data-storage-note]"),
		loading: $("[data-loading]"),
		danceView: $("[data-dance-view]"),
		danceName: $("[data-dance-name]"),
		danceNameLast: $("[data-dance-name-last]"),
		relink: $("[data-relink]"),
		app: $("[data-app]"),
		videoWrap: $("[data-video-wrap]"),
		video: $("[data-video]"),
		stageStatus: $("[data-stage-status]"),
		playError: $("[data-play-error]"),
		seek: $("[data-seek]"),
		seekProgress: $("[data-seek-progress]"),
		seekSegments: $("[data-seek-segments]"),
		seekPreview: $("[data-seek-preview]"),
		editBar: $(".dp-edit-bar"),
		cuts: $("[data-cuts]"),
		currentTime: $("[data-current-time]"),
		totalTime: $("[data-total-time]"),
		nowStep: $("[data-now-step]"),
		speedNow: $("[data-speed-now]"),
		speedHint: $("[data-speed-hint]"),
		mirrorHint: $("[data-mirror-hint]"),
		muteLabel: $("[data-mute-label]"),
		fullscreenLabel: $("[data-fullscreen-label]"),
		stepList: $("[data-step-list]"),
		undo: $('[data-action="undo"]'),
		redo: $('[data-action="redo"]'),
		trimStart: $('[data-action="trim-start"]'),
		trimEnd: $('[data-action="trim-end"]'),
		join: $('[data-action="join"]'),
		pills: $("[data-pills]"),
		rangeTitle: $("[data-range-title]"),
		loopStatus: $("[data-loop-status]"),
		playAll: $('[data-action="play-all"]'),
		rename: $("[data-rename]"),
		renameBtn: $('[data-action="rename"]'),
		jsonText: $("[data-json-text]"),
		shortcuts: $("[data-shortcuts]"),
		howTo: $("[data-how-to]"),
	};

	const icon = createIconFactory(root);
	const toast = createToaster($("[data-toasts]"));
	const player = createPlayer(dom.video, dom.videoWrap);
	const prefs = sanitizePrefs(loadPrefs(DEFAULT_PREFS));
	const video = dom.video;

	const state = {
		view: "loading",
		dance: null, // the open dance record
		mode: "practise",
		videoReady: false,
		current: 0, // step under focus
		range: { from: 0, to: 0 }, // steps being practised
		undoStack: [],
		redoStack: [],
		memory: new Map(), // dances that couldn't be saved: id -> { dance, blob }
		pendingDeletes: new Map(), // id -> record, until the undo toast expires
		loadToken: 0,
		scrubbing: false,
		editPreview: false, // an edit button is showing its preview on the timeline
		sampleLoading: false,
		libraryCleanup: null,
		dragging: null,
	};

	const store = createStepStore((reason) => {
		if (reason !== "text") renderDance();
		scheduleSave();
	});

	const looper = createLooper(video, {
		play: () => safePlay(),
		onUpdate: () => renderStatus(),
		onFinish: () => renderStatus(),
	});

	// ---------- Small helpers ----------

	const steps = () => store.list;
	const hasVideo = () => state.view === "dance" && state.videoReady;
	const label = (i) => store.label(i);
	const number = (i) => store.number(i);

	function setPref(key, value) {
		prefs[key] = value;
		savePrefs(prefs);
	}

	async function safePlay() {
		dom.playError.hidden = true;
		const ok = await player.play();
		if (!ok && video.paused && hasVideo()) {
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
		const mode = params.get("mode");
		return { id: params.get("dance"), mode: mode === "setup" || mode === "practise" ? mode : null };
	}

	const hashFor = (id, mode) => (id ? `#dance=${encodeURIComponent(id)}${mode ? `&mode=${mode}` : ""}` : "");

	/** Navigate (adds a history entry so the back button returns to the library). */
	function go(id, mode) {
		const hash = hashFor(id, mode);
		if (location.hash === hash || (!hash && !location.hash)) {
			route();
		} else if (hash) {
			location.hash = hash; // fires hashchange -> route()
		} else {
			history.pushState(null, "", location.pathname + location.search);
			route();
		}
	}

	function replaceHash(id, mode) {
		history.replaceState(null, "", hashFor(id, mode) || location.pathname + location.search);
	}

	async function route() {
		const { id, mode } = readHash();
		if (!id) return showLibrary();
		if (state.view === "dance" && state.dance?.id === id) return setMode(mode || state.mode);
		await openDance(id, mode);
	}

	function setView(view) {
		state.view = view;
		root.dataset.view = view;
		dom.loading.hidden = view !== "loading";
		dom.library.hidden = view !== "library";
		dom.danceView.hidden = view !== "dance";
	}

	// ---------- Library ----------

	async function allDances() {
		const saved = await listDances();
		const ids = new Set(saved.map((d) => d.id));
		const memory = [...state.memory.values()].map((m) => m.dance).filter((d) => !ids.has(d.id));
		return [...memory, ...saved].filter((d) => !state.pendingDeletes.has(d.id));
	}

	async function showLibrary() {
		if (state.view === "dance") leaveDance();
		setView("library");
		document.title = "Dance Practice Player";
		await renderLibrary();
	}

	async function renderLibrary() {
		const dances = await allDances();
		state.libraryCleanup?.();
		state.libraryCleanup = renderDanceList(dom.danceList, dances, icon);
		dom.welcome.hidden = dances.length > 0;
		dom.shelf.hidden = dances.length === 0;
		dom.sampleExtra.hidden = dances.some((d) => d.sample);
		const estimate = await storageEstimate();
		dom.storageLine.textContent = estimate?.usage ? `Saved on this device · ${formatBytes(estimate.usage)} used` : "Saved on this device";
	}

	function leaveDance() {
		saveResume();
		saveNow.flush();
		stopPlayback();
		player.exitFocusMode();
		player.unload();
		state.videoReady = false;
		state.dance = null;
		state.loadToken++;
	}

	// ---------- Adding a dance ----------

	async function captureThumb() {
		try {
			const target = Math.min(1.5, (video.duration || 3) / 3);
			video.currentTime = target;
			await waitForEvent(video, "seeked", 3000);
			const w = 240;
			const h = Math.round((w * video.videoHeight) / video.videoWidth) || 135;
			const canvas = document.createElement("canvas");
			canvas.width = w;
			canvas.height = Math.min(h, 430);
			canvas.getContext("2d").drawImage(video, 0, 0, w, h);
			const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.72));
			video.currentTime = 0;
			return blob;
		} catch {
			return null;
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
	async function addDance(file, { name, sample = false, sampleMeta = null } = {}) {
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

		let stepList = null;
		if (sampleMeta) {
			try {
				if (Array.isArray(sampleMeta.steps) && sampleMeta.steps.length) stepList = parseStepsJson(sampleMeta, duration).steps;
			} catch {
				/* fall back to an even split */
			}
			if (!stepList && Number(sampleMeta.splitEvery) > 0) stepList = evenSteps(duration, Number(sampleMeta.splitEvery));
		}

		const now = Date.now();
		const dance = {
			id: newId(),
			name: name || prettyName(file.name),
			fileName: file.name,
			size: file.size,
			type: file.type,
			duration,
			sample,
			thumb: await captureThumb(),
			steps: stepList || [],
			resume: null,
			hasVideo: false,
			createdAt: now,
			openedAt: now,
		};

		dance.hasVideo = await saveMedia(dance.id, file);
		const savedRecord = await saveDance(dance);
		busy();
		if (!dance.hasVideo || !savedRecord) {
			state.memory.set(dance.id, { dance, blob: file });
			toast(
				savedRecord
					? "There isn't room to save this video on your device. Your steps are saved; you'll need to choose the video again next time."
					: "This browser isn't saving, so this dance will be gone when you close the page.",
				{ error: true, timeout: 9000 },
			);
		}
		requestPersistence();
		state.preloaded = { id: dance.id, duration };
		// The sample comes with its steps, so it opens ready to practise; other new dances start in Set up steps.
		go(dance.id, sample ? "practise" : "setup");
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
		if (existing) return go(existing.id, "practise");
		if (state.sampleLoading) return;
		state.sampleLoading = true;
		setSampleLabel("Downloading sample…");
		try {
			const meta = await (await fetch(SAMPLE_JSON, { cache: "no-cache" })).json();
			const blob = await fetchWithProgress(meta.video, (pct) => setSampleLabel(`Downloading sample… ${pct}%`));
			const file = new File([blob], meta.video.split("/").pop() || "sample-dance.mp4", { type: blob.type || "video/mp4" });
			await addDance(file, { name: meta.dance?.name || "Sample dance", sample: true, sampleMeta: meta });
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

	async function openDance(id, mode) {
		const token = ++state.loadToken;
		if (state.view === "dance") leaveDance();
		state.loadToken = token;
		const memory = state.memory.get(id);
		const dance = memory?.dance || (await getDance(id));
		if (token !== state.loadToken) return;
		if (!dance || state.pendingDeletes.has(id)) {
			toast("That dance isn't on this device any more.");
			replaceHash(null);
			return showLibrary();
		}

		state.dance = dance;
		state.videoReady = false;
		state.undoStack = [];
		state.redoStack = [];
		setView("dance");
		document.title = `${dance.name} · Dance Practice Player`;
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
				store.load(dance.steps, dance.duration);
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
		applyPrefsToVideo();
		dom.seek.max = String(duration);
		dom.totalTime.textContent = formatTime(duration);
		store.load(dance.steps, duration);

		const resume = dance.resume || {};
		const count = steps().length;
		const from = clamp(Number(resume.from) || 0, 0, count - 1);
		const to = clamp(Number(resume.to) || from, from, count - 1);
		state.range = { from, to };
		state.current = to;
		fixRangeForSkips();
		// The mode in the link wins (so a refresh stays put); opening a saved dance goes to Practise.
		const startMode = mode || "practise";
		setMode(startMode, { keepPosition: true });
		if (Number(resume.time) > 0) player.seek(Number(resume.time));
		else if (state.mode === "practise") player.seek(steps()[state.range.from].start);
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
		dance.resume = { time: video.currentTime, from: state.range.from, to: state.range.to, mode: state.mode };
		scheduleSave();
	}

	const saveNow = debounce(async () => {
		const dance = state.dance;
		if (!dance) return;
		dance.steps = steps().map(toSaved); // end times only; each start is the previous end
		dance.duration = store.duration || dance.duration;
		const memory = state.memory.get(dance.id);
		if (memory) memory.dance = dance;
		const ok = await saveDance(dance);
		if (!ok && !memory) dom.storageNote.hidden = false;
	}, 500);
	const scheduleSave = () => saveNow();

	// ---------- Preferences ----------

	function applyPrefsToVideo() {
		applySpeed(prefs.speed, false);
		player.setMirror(prefs.mirror);
		player.setMuted(prefs.muted);
		renderToggles();
	}

	function applySpeed(speed, announce = true) {
		setPref("speed", speed);
		const actual = player.setRate(speed);
		renderSpeed(actual);
		if (announce && Math.abs(actual - speed) > 0.01) toast(`Your browser didn't apply ${speed}×`, { error: true });
	}

	function renderSpeed(actual = video.playbackRate) {
		dom.speedNow.textContent = `${+actual.toFixed(2)}×`;
		$$('[data-action="speed"]').forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.speed) === prefs.speed)));
		const mismatch = hasVideo() && Math.abs(actual - prefs.speed) > 0.01;
		dom.speedHint.hidden = !mismatch;
		if (mismatch) {
			dom.speedHint.textContent = `Your browser didn't apply ${prefs.speed}× and is playing at ${+actual.toFixed(2)}×. Some older iPhones can't go below 0.5×.`;
		}
	}

	function renderToggles() {
		$('[data-action="mirror"]').setAttribute("aria-pressed", String(prefs.mirror));
		$('.dp-toggles [data-action="mute"]').setAttribute("aria-pressed", String(video.muted));
		dom.muteLabel.textContent = video.muted ? "Sound off" : "Sound on";
		dom.mirrorHint.hidden = !prefs.mirror;
	}

	function toggleMirror() {
		setPref("mirror", !prefs.mirror);
		player.setMirror(prefs.mirror);
		renderToggles();
	}

	function toggleMute() {
		setPref("muted", !video.muted);
		player.setMuted(prefs.muted);
		renderToggles();
	}

	// ---------- Modes ----------

	function setMode(mode, { keepPosition = false } = {}) {
		if (!state.dance) return;
		const changed = state.mode !== mode;
		state.mode = mode;
		root.dataset.mode = mode;
		$$('[data-action="mode"][data-mode]').forEach((b) => {
			if (b.classList.contains("dp-mode-btn")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
		});
		replaceHash(state.dance.id, mode);
		if (changed && !keepPosition) {
			stopPlayback();
			if (mode === "practise") {
				const i = nearestPractised(store.indexAt(video.currentTime), 1);
				state.range = { from: i, to: i };
				state.current = i;
				player.seek(steps()[i].start);
			}
		}
		renderDance();
		saveResume();
	}

	// ---------- Practise ----------

	/** Closest step that isn't skipped, searching in `direction` first. */
	function nearestPractised(index, direction = 1) {
		const practised = store.practiceIndexes();
		if (!practised.length) return clamp(index, 0, steps().length - 1);
		if (practised.includes(index)) return index;
		const ahead = direction > 0 ? practised.find((i) => i > index) : [...practised].reverse().find((i) => i < index);
		return ahead ?? (direction > 0 ? practised[practised.length - 1] : practised[0]);
	}

	function fixRangeForSkips() {
		const from = nearestPractised(state.range.from, 1);
		const to = Math.max(from, nearestPractised(state.range.to, -1));
		state.range = { from, to };
		state.current = to;
	}

	function rangeTitle() {
		const { from, to } = state.range;
		const practised = store.practiceIndexes();
		if (practised.length > 1 && from === practised[0] && to === practised[practised.length - 1]) return "All steps";
		if (from === to) {
			const step = steps()[from];
			return step?.name ? `Step ${number(from)} · ${step.name}` : label(from);
		}
		return `Steps ${number(from)}–${number(to)}`;
	}

	function rangeTimes() {
		const list = steps();
		return { start: list[state.range.from].start, end: list[state.range.to].end };
	}

	/** Loop the current range forever, until paused. */
	function startRangeLoop() {
		const { start, end } = rangeTimes();
		dom.playError.hidden = true;
		looper.stop();
		player.pause();
		player.seek(start);
		looper.start({ type: "loop", label: rangeTitle(), ranges: [{ start, end }], repeats: () => 0 });
		renderStatus();
	}

	function setRange(from, to) {
		const wasPlaying = !video.paused;
		state.range = { from, to };
		state.current = to;
		renderPractise();
		if (wasPlaying) startRangeLoop();
		else {
			stopPlayback();
			player.seek(steps()[from].start);
			updateTime();
		}
		saveResume();
	}

	function stepBy(delta) {
		if (!hasVideo()) return;
		const practised = store.practiceIndexes();
		if (state.mode === "setup") {
			const here = store.indexAt(video.currentTime + 0.01);
			const target = steps()[here + delta];
			if (!target) return toast(delta > 0 ? "That's the last step" : "That's the first step");
			looper.stop();
			player.seek(target.start);
			updateTime();
			return;
		}
		const anchor = delta > 0 ? state.range.to : state.range.from;
		const pos = practised.indexOf(anchor);
		const next = practised[pos + delta];
		if (next === undefined) return toast(delta > 0 ? "That's the last step" : "That's the first step");
		setRange(next, next);
	}

	/** Loop every practised step, start to finish. */
	function playAllSteps() {
		if (!hasVideo() || state.mode !== "practise") return;
		const practised = store.practiceIndexes();
		if (!practised.length) return;
		setRange(practised[0], practised[practised.length - 1]);
		if (video.paused) startRangeLoop();
	}

	// ---------- Set up ----------

	// In Set up, the step under the playhead is the one the toolbar edits.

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
		if (!hasVideo()) return false;
		if (state.mode !== "setup") setMode("setup", { keepPosition: true });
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
		if (i === 0) return toast("Step 1 always starts at the beginning of the video", { error: true });
		const t = video.currentTime;
		const { max } = store.endLimits(i - 1);
		if (t > max) return toast(`That's too close to the end of ${label(i)}`, { error: true });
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
		if (t < min) return toast(`That's too close to the start of ${label(i)}`, { error: true });
		pushUndo();
		const end = store.setEnd(i, t);
		// The playhead now sits where the next step starts; keep it in this step.
		player.seek(Math.max(steps()[i].start, end - 0.04));
		updateTime();
		renderSetup();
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
				text: `Split ${label(i)} at ${formatTime(t)} into ${secs(t - step.start)} + ${secs(step.end - t)}`,
				regions: [{ from: t, to: step.end }],
				line: t,
			};
		}
		if (action === "trim-start") {
			if (i === 0) return null;
			if (t > store.endLimits(i - 1).max) return { text: `Too close to the end of ${label(i)}`, invalid: true };
			if (t - step.start < 0.01) return { text: `${label(i)} already starts here`, invalid: true };
			return {
				text: `${label(i)} starts at ${formatTime(t)} · ${label(i - 1)} +${secs(t - step.start)}`,
				regions: [{ from: step.start, to: t, color: stepColor(i - 1, list[i - 1]) }],
				line: t,
				fade: i - 1,
			};
		}
		if (action === "trim-end") {
			if (i === list.length - 1) return null;
			if (t < store.endLimits(i).min) return { text: `Too close to the start of ${label(i)}`, invalid: true };
			return {
				text: `${label(i)} ends at ${formatTime(t)} · ${label(i + 1)} +${secs(step.end - t)}`,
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
				text: `${label(i)} joins ${label(kept)} · one ${secs(total)} step`,
				regions: [{ from: step.start, to: step.end, color: stepColor(kept, list[kept]) }],
				fade: i > 0 ? i - 1 : 0,
			};
		}
		return null;
	}

	function showEditPreview(action) {
		const d = store.duration;
		if (!(d > 0) || state.mode !== "setup" || !hasVideo()) return;
		const info = describeEdit(action);
		if (!info) return hideEditPreview();
		const pct = (x) => `${(clamp(x, 0, d) / d) * 100}%`;
		const nodes = (info.regions || []).map((r) => {
			const node = document.createElement("div");
			node.className = `dp-preview-region${r.color ? "" : " is-new"}`;
			node.style.left = pct(r.from);
			node.style.width = `${((clamp(r.to, 0, d) - clamp(r.from, 0, d)) / d) * 100}%`;
			if (r.color) node.style.setProperty("--preview-color", r.color);
			return node;
		});
		if (info.line !== undefined) {
			const line = document.createElement("div");
			line.className = "dp-preview-line";
			line.style.left = pct(info.line);
			nodes.push(line);
		}
		dom.seekPreview.replaceChildren(...nodes);
		// Fade the marker that would move or go away.
		dom.cuts.querySelectorAll(".dp-cut").forEach((cut) => cut.classList.toggle("is-going", Number(cut.dataset.cut) === info.fade));
		state.editPreview = true;
		dom.nowStep.textContent = info.text;
		dom.nowStep.classList.add("is-preview");
		dom.nowStep.classList.toggle("is-invalid", !!info.invalid);
	}

	function hideEditPreview() {
		if (!state.editPreview) return;
		state.editPreview = false;
		dom.seekPreview.replaceChildren();
		dom.cuts.querySelectorAll(".is-going").forEach((cut) => cut.classList.remove("is-going"));
		dom.nowStep.classList.remove("is-preview", "is-invalid");
		updateTime();
	}

	/** Join step i (the current step by default) to the one before it; Step 1 joins the one after. */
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

	// ---------- Generic playback ----------

	function togglePlay() {
		if (!hasVideo()) return;
		if (!video.paused) return player.pause();
		if (state.mode === "practise") {
			const { start, end } = rangeTimes();
			const status = looper.status();
			if (status && Math.abs(status.range.start - start) < 0.01 && Math.abs(status.range.end - end) < 0.01) {
				if (video.currentTime < start - 0.05 || video.currentTime >= end) player.seek(start);
				return void safePlay();
			}
			return startRangeLoop();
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
		if (state.mode === "practise") fixRangeForSkips();
		renderSegments(dom.seekSegments, {
			steps: steps(),
			duration: store.duration,
			current: state.mode === "setup" ? currentIndex() : -1,
			range: state.mode === "practise" ? state.range : null,
		});
		if (state.mode === "setup") renderSetup();
		else renderPractise();
		renderStatus();
	}

	let renderedCurrent = -1;
	function renderSetup() {
		const list = steps();
		const cur = currentIndex();
		renderedCurrent = cur;
		// Highlight the current step's start and end markers (what Trim start / Trim end move).
		renderCuts(dom.cuts, { steps: list, duration: store.duration, selected: [cur - 1, cur], label });
		renderStepList(dom.stepList, { steps: list, selected: cur, label, number }, icon);
		dom.seekSegments.querySelectorAll(".dp-seg").forEach((seg, i) => seg.classList.toggle("is-current", i === cur));
		dom.trimStart.disabled = cur === 0;
		dom.trimEnd.disabled = cur === list.length - 1;
		dom.join.disabled = list.length < 2;
		updateHistoryButtons();
	}

	function renderPractise() {
		const list = steps();
		renderPills(dom.pills, { steps: list, current: state.current, range: state.range, label, number }, icon);
		dom.rangeTitle.textContent = rangeTitle();
		const practised = store.practiceIndexes();
		const allSteps = practised.length > 1 && state.range.from === practised[0] && state.range.to === practised[practised.length - 1];
		dom.playAll.setAttribute("aria-pressed", String(allSteps));
		dom.playAll.hidden = practised.length < 2;
		renderSegments(dom.seekSegments, { steps: list, duration: store.duration, current: -1, range: state.range });
	}

	function renderStatus() {
		const status = looper.status();
		let text = "";
		if (status?.type === "loop") text = `Loop ${status.iteration}`;
		else if (status?.type === "play") text = `Playing ${status.label}`;
		dom.loopStatus.textContent = state.mode === "practise" ? text : "";
		dom.stageStatus.textContent = state.mode === "practise" ? [rangeTitle(), text].filter(Boolean).join(" · ") : status?.label || "";
		const looping = status?.type === "loop";
		$$(".dp-big-play").forEach((b) => b.setAttribute("aria-label", !video.paused ? "Pause" : looping ? "Resume loop" : "Loop this step"));
	}

	function updateTime() {
		const t = video.currentTime;
		const d = store.duration || 0;
		dom.currentTime.textContent = formatTime(t);
		if (!state.scrubbing) dom.seek.value = String(t);
		dom.seek.setAttribute("aria-valuetext", `${formatTime(t, 0)} of ${formatTime(d, 0)}`);
		dom.seekProgress.style.setProperty("--progress", d > 0 ? String(clamp(t / d, 0, 1)) : "0");
		if (!steps().length) return;
		const under = store.indexAt(t);
		if (!state.editPreview) dom.nowStep.textContent = label(under);
		if (state.mode === "setup" && state.view === "dance" && under !== renderedCurrent && !state.dragging) {
			// Don't pull a notes box away while it's being typed in.
			const typing = dom.stepList.contains(document.activeElement) && document.activeElement.matches("textarea, input");
			if (!typing) renderSetup();
		}
	}

	let uiFrame = 0;
	function uiLoop() {
		updateTime();
		uiFrame = video.paused ? 0 : requestAnimationFrame(uiLoop);
	}

	// ---------- Data: export, import, delete ----------

	function exportJson() {
		const text = exportSteps(state.dance, steps());
		const base = state.dance.name.replace(/[^\w\- ]+/g, "").trim() || "dance";
		if (downloadText(`${base}-steps.json`, text)) toast("Exported steps");
		else copyJson();
	}

	async function copyJson() {
		const text = exportSteps(state.dance, steps());
		dom.jsonText.value = text;
		if (await copyText(text)) toast("Copied steps JSON");
		else {
			dom.jsonText.focus();
			dom.jsonText.select();
			toast("Select the JSON in the box and copy it");
		}
	}

	function importText(text) {
		let parsed;
		try {
			parsed = parseStepsJson(text, store.duration);
		} catch (error) {
			return toast(error.message, { error: true });
		}
		pushUndo();
		stopPlayback();
		store.replace(parsed.steps);
		toast(`Imported ${parsed.steps.length} steps`, { actionLabel: "Undo", onAction: undo });
	}

	function deleteWithUndo(id) {
		const name = state.dance?.id === id ? state.dance.name : dom.danceList.querySelector(`[data-id="${CSS.escape(id)}"] .dp-dance-title`)?.firstChild?.textContent || "dance";
		state.pendingDeletes.set(id, true);
		const finish = () => {
			if (!state.pendingDeletes.has(id)) return;
			state.pendingDeletes.delete(id);
			state.memory.delete(id);
			deleteDance(id).then(() => state.view === "library" && renderLibrary());
		};
		toast(`Deleted ${name}`, {
			actionLabel: "Undo",
			onAction: () => {
				state.pendingDeletes.delete(id);
				if (state.view === "library") renderLibrary();
			},
			onExpire: finish,
		});
		if (state.dance?.id === id) go(null);
		else renderLibrary();
	}

	function flushDeletes() {
		for (const id of state.pendingDeletes.keys()) deleteDance(id);
		state.pendingDeletes.clear();
	}

	// ---------- Events: video ----------

	video.addEventListener("play", () => {
		root.classList.add("is-playing");
		$$(".dp-play-toggle:not(.dp-big-play)").forEach((b) => b.setAttribute("aria-label", "Pause"));
		dom.playError.hidden = true;
		if (!uiFrame) uiFrame = requestAnimationFrame(uiLoop);
		renderStatus();
	});
	video.addEventListener("pause", () => {
		root.classList.remove("is-playing");
		$$(".dp-play-toggle:not(.dp-big-play)").forEach((b) => b.setAttribute("aria-label", "Play"));
		updateTime();
		renderStatus();
		saveResume();
	});
	video.addEventListener("seeked", updateTime);
	let lastResumeSave = 0;
	video.addEventListener("timeupdate", () => {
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
	video.addEventListener("click", togglePlay);

	// Seek bar
	dom.seek.addEventListener("pointerdown", () => (state.scrubbing = true));
	const endScrub = () => (state.scrubbing = false);
	dom.seek.addEventListener("pointerup", endScrub);
	dom.seek.addEventListener("pointercancel", endScrub);
	dom.seek.addEventListener("change", endScrub);
	dom.seek.addEventListener("input", () => {
		player.seek(Number(dom.seek.value));
		updateTime();
	});

	// ---------- Events: cut handles (drag, click, keys) ----------

	const timeFromX = (clientX) => {
		const rect = dom.cuts.getBoundingClientRect();
		return clamp((clientX - rect.left) / rect.width, 0, 1) * store.duration;
	};

	dom.cuts.addEventListener("pointerdown", (event) => {
		const handle = event.target.closest(".dp-cut");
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
		const handle = event.target.closest(".dp-cut");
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
		const button = event.target.closest(".dp-tool[data-action]");
		if (button && !button.disabled) showEditPreview(button.dataset.action);
	});
	dom.editBar.addEventListener("pointerout", (event) => {
		const button = event.target.closest(".dp-tool");
		if (button && !button.contains(event.relatedTarget)) hideEditPreview();
	});
	dom.editBar.addEventListener("focusin", (event) => {
		const button = event.target.closest(".dp-tool[data-action]");
		if (button?.matches(":focus-visible")) showEditPreview(button.dataset.action);
	});
	dom.editBar.addEventListener("focusout", hideEditPreview);
	// Clear the preview before the edit runs, so it never shows a stale picture.
	dom.editBar.addEventListener("click", hideEditPreview, true);
	video.addEventListener("play", hideEditPreview);
	video.addEventListener("seeking", hideEditPreview);

	// ---------- Events: step list (set up) ----------

	dom.stepList.addEventListener("input", (event) => {
		const field = event.target.dataset?.field;
		const row = event.target.closest(".dp-step");
		if (!row || !field) return;
		store.update(Number(row.dataset.index), { [field]: event.target.value });
	});
	dom.stepList.addEventListener("change", (event) => {
		if (event.target.dataset?.field) renderDance(); // refresh labels elsewhere
	});
	dom.stepList.addEventListener("click", (event) => {
		const row = event.target.closest(".dp-step");
		if (!row || event.target.closest("button, input, textarea")) return;
		goToStep(Number(row.dataset.index));
	});
	dom.stepList.addEventListener("focusin", (event) => {
		const row = event.target.closest(".dp-step");
		if (!row || !event.target.matches("input[data-field]")) return;
		const i = Number(row.dataset.index);
		if (i !== currentIndex()) goToStep(i);
	});
	dom.stepList.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && event.target.matches("input[data-field]")) {
			event.preventDefault();
			event.target.blur();
		}
	});

	// ---------- Events: files, drag and drop ----------

	dom.fileInput.addEventListener("change", () => {
		const file = dom.fileInput.files?.[0];
		if (!file) return;
		if (state.filePurpose === "relink") relink(file);
		else addDance(file);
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
		addDance(files.find((f) => f.type.startsWith("video/")) || files[0]);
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
			document.title = `${name} · Dance Practice Player`;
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

	const actions = {
		choose: () => chooseFile("add"),
		relink: () => chooseFile("relink"),
		sample: trySample,
		library: () => go(null),
		"open-dance": (button) => go(button.closest(".dp-dance-card").dataset.id),
		"delete-card": (button) => deleteWithUndo(button.closest(".dp-dance-card").dataset.id),
		mode: (button) => setMode(button.dataset.mode),
		"main-play": togglePlay,
		nudge: (button) => nudge(Number(button.dataset.amount)),
		rename: startRename,
		speed: (button) => applySpeed(Number(button.dataset.speed)),
		mirror: toggleMirror,
		mute: toggleMute,
		fullscreen: () => player.toggleFullscreen({ mirrored: prefs.mirror }),
		split: splitStep,
		"trim-start": trimStart,
		"trim-end": trimEnd,
		join: () => joinStep(),
		undo,
		redo,
		"step-play": (button) => {
			playStepOnce(Number(button.closest(".dp-step").dataset.index));
		},
		"step-skip": (button) => {
			const i = Number(button.closest(".dp-step").dataset.index);
			const skip = !steps()[i].skip;
			if (skip && store.practiceIndexes().length <= 1) return toast("Keep at least one step to practise", { error: true });
			store.update(i, { skip });
		},
		pill: (button) => {
			const i = Number(button.dataset.index);
			setRange(i, i);
		},
		"prev-step": () => stepBy(-1),
		"next-step": () => stepBy(1),
		"play-all": playAllSteps,
		export: exportJson,
		import: () => {
			dom.jsonInput.value = "";
			dom.jsonInput.click();
		},
		"copy-json": copyJson,
		"import-text": () => {
			if (!dom.jsonText.value.trim()) return toast("Paste steps JSON in the box first", { error: true });
			importText(dom.jsonText.value);
		},
		"delete-dance": () => state.dance && deleteWithUndo(state.dance.id),
	};

	root.addEventListener("click", (event) => {
		const target = event.target.closest("[data-action]");
		if (!target || !root.contains(target) || target.disabled) return;
		actions[target.dataset.action]?.(target);
	});

	// Full screen label
	const onFullscreenChange = () => {
		dom.fullscreenLabel.textContent = player.isFullscreen() ? "Exit full screen" : "Full screen";
	};
	document.addEventListener("fullscreenchange", onFullscreenChange);
	document.addEventListener("webkitfullscreenchange", onFullscreenChange);

	// Remember where we were
	window.addEventListener("pagehide", () => {
		saveResume();
		saveNow.flush();
		flushDeletes();
	});
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState !== "hidden") return;
		saveResume();
		saveNow.flush();
	});
	window.addEventListener("hashchange", route);
	window.addEventListener("popstate", route);

	bindKeyboard(
		{
			togglePlay,
			nudge,
			frame: frameStep,
			split: () => state.mode === "setup" && splitStep(),
			trimStart: () => state.mode === "setup" && trimStart(),
			trimEnd: () => state.mode === "setup" && trimEnd(),
			join: () => state.mode === "setup" && joinStep(),
			undo: () => state.mode === "setup" && undo(),
			redo: () => state.mode === "setup" && redo(),
			playAll: playAllSteps,
			toggleMirror,
			toggleMute,
			nextStep: () => stepBy(1),
			prevStep: () => stepBy(-1),
			toggleFullscreen: () => player.toggleFullscreen({ mirrored: prefs.mirror }),
			speedPreset: (i) => applySpeed(SPEEDS[i]),
			toggleHelp: () => {
				dom.shortcuts.open = !dom.shortcuts.open;
				if (dom.shortcuts.open) dom.shortcuts.scrollIntoView({ block: "nearest", behavior: "smooth" });
			},
			escape: () => {
				player.exitFocusMode();
				onFullscreenChange();
			},
		},
		hasVideo,
	);

	// ---------- Start ----------

	renderToggles();
	renderSpeed(prefs.speed);
	isStorageAvailable().then((ok) => {
		dom.storageNote.hidden = ok;
		route();
	});
}
