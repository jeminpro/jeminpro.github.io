// JSON Viewer (/tools/json-viewer): the page's wiring.
//
//   text   the one source of truth (editor.js). The tree and table are drawn
//          from it, and their edits go back into it, so one undo covers all.
//   parse  a moment after each change, in a worker (worker.js → ops.js). The
//          result becomes a Doc (doc.js) for the views; while the text has an
//          error they keep showing the last good version, greyed out.
//   save   each tab keeps its own JSON (store.js).
//
// Screens: work · help. On a phone the work screen
// shows one of Text / Tree / Table; on a wide screen, Text beside Tree or Table.
import { detectIndent, looksLikeJson, print, STR } from "./core.js";
import { Doc, formatPath, OBJ, ARR } from "./doc.js";
import { add, duplicate, expandString, freeKey, rawFor, remove, setNode } from "./edit.js";
import { createEditor } from "./editor.js";
import { loadPrefs, openSession, savePrefs } from "./store.js";
import { TableView } from "./table.js";
import { TreeView } from "./tree.js";
import { closeMenu, copyText, formatBytes, initToasts, showMenu, toast } from "./ui.js";
import { toolShell } from "../tool-shell.js";

const SAMPLE = {
	store: "Corner Books",
	updatedAt: "2026-12-18T09:30:00Z",
	logo: "https://jeminpro.com/favicon.svg",
	theme: { accent: "#d35244", dark: false },
	orderId: 12345678901234567890,
	books: [
		{ id: 1, title: "The Quiet Garden", author: "Mira Patel", price: 12.99, inStock: true, tags: ["nature", "essays"], published: "2019-04-02" },
		{ id: 2, title: "Night Trains", author: "Tom Okafor", price: 9.5, inStock: false, tags: ["travel"], published: "2021-10-15", series: { name: "Journeys", number: 2 } },
		{ id: 3, title: "Small Machines", author: "Lena Brook", price: 15, inStock: true, tags: [], published: "2023-01-20", rating: null },
		{ id: 4, title: "A Year of Bread", author: "Sam Duarte", price: 21.25, inStock: true, tags: ["cooking", "baking"], published: "2022-06-08" },
	],
	settings: '{"currency":"GBP","showPrices":true}',
	lastSync: 1766050200,
};

const PATH_STYLES = [
	["js", "JavaScript"],
	["jsonpath", "JSONPath"],
	["jq", "jq"],
	["pointer", "JSON Pointer"],
];

function isTyping(target) {
	if (!(target instanceof Element)) return false;
	if (target.isContentEditable || target.closest(".cm-editor")) return true;
	const tag = target.tagName;
	return tag === "TEXTAREA" || tag === "SELECT" || (tag === "INPUT" && !["checkbox", "radio", "button"].includes(target.type));
}

// ---------- The worker, or the same work on the page ----------

function startWorker() {
	let seq = 0;
	const pending = new Map();
	let local = null;
	let worker = null;
	try {
		worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
		worker.onmessage = (e) => {
			const p = pending.get(e.data.id);
			pending.delete(e.data.id);
			p?.(e.data);
		};
		worker.onerror = () => {
			worker = null;
			for (const [id, resolve] of pending) {
				pending.delete(id);
				resolve({ failed: "worker" });
			}
		};
	} catch {
		worker = null;
	}
	return async function ask(op, payload) {
		if (worker) {
			const result = await new Promise((resolve) => {
				const id = ++seq;
				pending.set(id, resolve);
				worker.postMessage({ id, op, ...payload });
			});
			if (result.failed !== "worker") return result;
		}
		local ??= await import("./ops.js");
		try {
			return local.run({ op, ...payload });
		} catch (error) {
			return { failed: error?.message ?? String(error) };
		}
	};
}

export async function initJsonViewer(root) {
	const $ = (sel) => root.querySelector(sel);
	const $$ = (sel) => [...root.querySelectorAll(sel)];
	const prefs = { indent: "  ", wrap: false, split: 0.5, full: "", pathStyle: "js", ...loadPrefs() };
	const ask = startWorker();
	const shell = toolShell();
	const phone = window.matchMedia("(max-width: 899px)");
	initToasts($("[data-toasts]"));

	// ---------- State ----------

	let doc = null; // the latest parse of the text
	let good = null; // the latest parse without an error (what the views show)
	let version = 0;
	let parsedVersion = -1;
	let parseTimer = 0;
	let pendingSelect = null; // a path to select after the next parse
	let justLoaded = false;
	let screen = "work";
	let view = "tree"; // the pane shown on a phone
	let side = "tree"; // the pane beside the text on a wide screen
	let stale = { tree: true, table: true };
	let session = null;

	const editorEl = $("[data-editor]");
	const editor = createEditor(editorEl, {
		wrap: prefs.wrap,
		placeholderText: "Paste or type JSON here…",
		keys: [
			{ key: "Shift-Alt-f", run: () => (formatText(), true) },
			{ key: "Shift-Alt-m", run: () => (formatText({ indent: "" }), true) },
			{ key: "Mod-o", run: () => (openFile(), true) },
		],
		onChange,
		onCursor,
		onPasteIntoEmpty: (text) => loadText(text, { into: "editor" }),
	});

	const tree = new TreeView($("[data-tree]"), $("[data-tree-crumbs]"), {
		onSelect: (id, how) => {
			showSelection(id);
			if (current()) {
				editor.reveal(doc.outerStart(id), doc.end(id));
				if (!stale.table) table.reveal(id);
			}
			saveViewSoon();
			if (how === "keyboard") closeMenu();
		},
		onAction: (name, id) => nodeAction(name, id),
		onContext: (id, x, y) => nodeMenu(id, { x, y }),
		onState: saveViewSoon,
	});

	const table = new TableView(
		$("[data-table]"),
		{ crumbs: $("[data-table-crumbs]"), count: $("[data-table-count]"), flatten: $("[data-table-flatten]"), columns: $("[data-table-columns]") },
		{
			onSelect: (id) => {
				if (!current()) return;
				tree.reveal(id);
				showSelection(id);
				editor.reveal(doc.outerStart(id), doc.end(id));
			},
			onState: saveViewSoon,
		},
	);

	/** Whether the views show the text as it is now (so edits and links line up). */
	function current() {
		return good && good === doc && parsedVersion === version;
	}

	// ---------- Screens and panes ----------

	function setScreen(next) {
		screen = next;
		root.dataset.screen = next;
		const help = next === "help";
		$$("[data-help-only]").forEach((el) => (el.hidden = !help));
		$("[data-action='help']")?.setAttribute("aria-pressed", help ? "true" : "false");
		shell.setSubPage(help ? { backLabel: "JSON Viewer", onBack: closeHelp } : null);
		if (next === "work") ensureViews();
	}

	let screenBeforeHelp = "work";
	function openHelp() {
		if (screen === "help") return;
		screenBeforeHelp = screen;
		setScreen("help");
		if (location.hash !== "#help") history.pushState({ jvHelp: true }, "", "#help");
		window.scrollTo(0, 0);
		$("#jv-help-title")?.focus({ preventScroll: true });
	}
	function closeHelp() {
		if (screen !== "help") return;
		if (location.hash === "#help") {
			if (history.state?.jvHelp) history.back();
			else history.replaceState(null, "", location.pathname + location.search);
		}
		setScreen(screenBeforeHelp === "help" ? "work" : screenBeforeHelp);
	}
	window.addEventListener("popstate", () => {
		if (location.hash === "#help") openHelp();
		else if (screen === "help") setScreen(screenBeforeHelp);
	});

	/** Show one panel across the whole width ("text" or "side"), or both (""). Wide screens only. */
	function setFull(next, { save = true } = {}) {
		prefs.full = next === "text" || next === "side" ? next : "";
		if (prefs.full) root.dataset.full = prefs.full;
		else delete root.dataset.full;
		for (const btn of $$(".jv-full-btn")) {
			const on = btn.dataset.action === `full-${prefs.full}`;
			const what = btn.dataset.action === "full-text" ? "Text" : btn.closest("[data-pane]").dataset.pane === "table" ? "Table" : "Tree";
			const key = btn.dataset.action === "full-text" ? "[" : "]";
			const label = on ? `Show both panels (${key})` : `${what} full width (${key})`;
			btn.setAttribute("aria-pressed", on ? "true" : "false");
			btn.setAttribute("aria-label", label);
			btn.title = label;
		}
		ensureViews();
		if (save) savePrefs(prefs);
	}
	const toggleFull = (which) => setFull(prefs.full === which ? "" : which);

	function setView(next, { save = true } = {}) {
		view = next;
		// Asking for the hidden panel brings it back.
		if (save && !phone.matches && ((prefs.full === "text" && next !== "text") || (prefs.full === "side" && next === "text"))) setFull("");
		if (next === "tree" || next === "table") side = next;
		root.dataset.view = view;
		root.dataset.side = side;
		for (const tab of $$("[data-view-tab]")) {
			const v = tab.dataset.viewTab;
			const on = phone.matches ? v === view : v === side;
			tab.setAttribute("aria-selected", on ? "true" : "false");
			tab.tabIndex = on ? 0 : -1;
		}
		ensureViews();
		if (save) saveViewSoon();
	}

	function visible(pane) {
		if (screen !== "work") return false;
		if (phone.matches) return view === pane;
		if (pane === "text") return prefs.full !== "side";
		return side === pane && prefs.full !== "text";
	}

	function ensureViews() {
		if (stale.tree && visible("tree")) {
			stale.tree = false;
			tree.setDoc(good);
		}
		if (stale.table && visible("table")) {
			stale.table = false;
			table.setDoc(good);
			if (current() && tree.selected >= 0) table.reveal(tree.selected);
		}
	}
	phone.addEventListener("change", () => setView(view, { save: false }));

	for (const tab of $$("[data-view-tab]")) {
		tab.addEventListener("click", () => setView(tab.dataset.viewTab));
		tab.addEventListener("keydown", (e) => {
			if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
			const tabs = $$("[data-view-tab]").filter((t) => t.offsetParent !== null);
			const i = tabs.indexOf(tab);
			const next = tabs[(i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
			next.focus();
			next.click();
		});
	}

	// ---------- Splitter ----------

	const split = $("[data-split]");
	const setSplit = (f) => {
		prefs.split = Math.min(0.8, Math.max(0.2, f));
		root.style.setProperty("--jv-split", `${(prefs.split * 100).toFixed(1)}%`);
		split.setAttribute("aria-valuenow", String(Math.round(prefs.split * 100)));
	};
	setSplit(prefs.split);
	split.addEventListener("pointerdown", (e) => {
		e.preventDefault();
		split.setPointerCapture(e.pointerId);
		const box = $("[data-panes]").getBoundingClientRect();
		const move = (ev) => setSplit((ev.clientX - box.left) / box.width);
		const up = () => {
			split.removeEventListener("pointermove", move);
			split.removeEventListener("pointerup", up);
			savePrefs(prefs);
		};
		split.addEventListener("pointermove", move);
		split.addEventListener("pointerup", up);
	});
	split.addEventListener("keydown", (e) => {
		const step = e.key === "ArrowLeft" ? -0.05 : e.key === "ArrowRight" ? 0.05 : 0;
		if (!step) return;
		e.preventDefault();
		setSplit(prefs.split + step);
		savePrefs(prefs);
	});

	// ---------- Parsing ----------

	/** With no text, the tree and table say how to bring some in. */
	function showEmpty() {
		root.classList.toggle("is-empty", editor.length() === 0);
	}


	function onChange() {
		version++;
		showEmpty();
		clearTimeout(parseTimer);
		const len = editor.length();
		parseTimer = setTimeout(parseNow, len < 200000 ? 120 : len < 5000000 ? 350 : 800);
		saveTextSoon();
		root.classList.add("is-parsing");
	}

	async function parseNow() {
		const v = version;
		const text = editor.text();
		const slow = setTimeout(() => setStatus({ busy: true }), 400);
		const r = await ask("parse", { text });
		clearTimeout(slow);
		if (v !== version) return;
		if (r.failed) {
			toast(`Couldn't read the text: ${r.failed}`, { tone: "bad" });
			return;
		}
		parsedVersion = v;
		root.classList.remove("is-parsing");
		applyDoc(new Doc(text, r));
	}

	function applyDoc(next) {
		doc = next;
		const ok = !doc.error;
		if (ok) {
			if (justLoaded) {
				// Something new: start the views afresh.
				tree.defaultOpen(doc);
				table.setState({ path: null, settings: [...table.settings] });
			}
			good = doc;
			stale = { tree: true, table: true };
		} else if (justLoaded) {
			// Newly opened and broken: the last good version was of something else.
			good = null;
			stale = { tree: true, table: true };
		}
		root.classList.toggle("is-stale", !ok && Boolean(good?.valid));

		// Messages in the text.
		const len = doc.text.length;
		const diags = doc.warnings.map((w) => ({ from: w.from, to: w.to, severity: "warning", message: w.message }));
		if (doc.error) {
			const from = Math.min(doc.error.from, len);
			const to = Math.min(Math.max(doc.error.to, from + 1), len);
			diags.unshift({ from: to > from ? from : Math.max(0, from - 1), to: Math.max(to, from), severity: "error", message: doc.error.message });
		}
		editor.diagnostics(diags);
		banner();
		setStatus();

		if (pendingSelect && current()) {
			const id = doc.find(pendingSelect);
			pendingSelect = null;
			if (id >= 0) {
				tree.selectedPath = doc.pathOf(id);
				ensureViews();
				tree.reveal(id);
				showSelection(id);
			}
		}
		ensureViews();
		if (justLoaded) {
			justLoaded = false;
			if (phone.matches) setView(doc.error ? "text" : view === "text" ? "tree" : view);
		}
		// The selection is kept by path: after an edit or undo it may be gone.
		const selId = current() && tree.selectedPath ? doc.find(tree.selectedPath) : -1;
		tree.selected = selId;
		showSelection(selId);
	}

	function banner() {
		const box = $("[data-banner]");
		const msg = $("[data-banner-text]");
		const fix = $("[data-action='fix']");
		const go = $("[data-action='goto-error']");
		const unwrap = $("[data-action='unwrap']");
		box.hidden = true;
		fix.hidden = go.hidden = unwrap.hidden = true;
		if (!doc) return;
		if (doc.error) {
			box.hidden = false;
			box.dataset.tone = "bad";
			msg.textContent = `Line ${doc.error.line}, column ${doc.error.col}: ${doc.error.message}`;
			fix.hidden = go.hidden = false;
		} else if (doc.valid && doc.type(0) === STR && looksLikeJson(doc.str(0))) {
			box.hidden = false;
			box.dataset.tone = "info";
			msg.textContent = "This is JSON written inside a string.";
			unwrap.hidden = false;
		}
	}

	// ---------- Status line ----------

	let saveState = "";
	function setStatus({ busy = false } = {}) {
		const state = $("[data-status-state]");
		const info = $("[data-status-info]");
		const warn = $("[data-status-warn]");
		info.textContent = "";
		warn.hidden = true;
		if (busy) {
			state.dataset.tone = "busy";
			state.textContent = "Reading…";
		} else if (!doc || doc.empty) {
			state.dataset.tone = "";
			state.textContent = "Empty";
		} else if (doc.error) {
			state.dataset.tone = "bad";
			state.textContent = `Error on line ${doc.error.line}`;
		} else {
			state.dataset.tone = "ok";
			state.textContent = "Valid JSON";
		}
		if (doc && !doc.empty) {
			const bytes = (doc.bytes ??= new Blob([doc.text]).size);
			info.textContent = doc.valid ? `${formatBytes(bytes)} · ${doc.n.toLocaleString()} ${doc.n === 1 ? "value" : "values"}` : formatBytes(bytes);
			if (doc.warnings.length) {
				warn.hidden = false;
				warn.textContent = `${doc.warnings.length} ${doc.warnings.length === 1 ? "warning" : "warnings"}`;
			}
		}
		$("[data-status-saved]").textContent = saveState;
	}

	$("[data-status-warn]").addEventListener("click", () => {
		const w = doc?.warnings[0];
		if (!w) return;
		if (phone.matches) setView("text");
		editor.reveal(w.from, w.to, { focus: true });
		toast(w.message, { tone: "warn" });
	});

	// ---------- Saving ----------

	let textTimer = 0;
	let viewTimer = 0;
	let textDirty = false;

	function setSaved(text) {
		saveState = text;
		$("[data-status-saved]").textContent = text;
	}

	function saveTextSoon() {
		if (!session) return;
		textDirty = true;
		clearTimeout(textTimer);
		textTimer = setTimeout(saveText, 800);
	}

	async function saveText() {
		clearTimeout(textTimer);
		if (!session || !textDirty) return;
		textDirty = false;
		if (session.status === "blocked") return;
		try {
			await session.saveText(editor.text());
			setSaved("Saved");
		} catch (error) {
			const full = error?.name === "QuotaExceededError";
			setSaved(full ? "Too big to keep" : "Not saved");
			if (full) toast("This JSON is too big to keep in this browser's storage. It's still here until you close the tab.", { tone: "warn", ms: 7000 });
		}
	}

	function viewState() {
		return { view, side, tree: tree.getState(), table: table.getState() };
	}

	function saveViewSoon() {
		if (!session || session.status === "blocked") return;
		clearTimeout(viewTimer);
		viewTimer = setTimeout(() => session.saveView(viewState()).catch(() => {}), 500);
	}

	function flush() {
		saveText();
		if (session && session.status !== "blocked") {
			clearTimeout(viewTimer);
			session.saveView(viewState()).catch(() => {});
		}
	}
	document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flush());
	window.addEventListener("pagehide", flush);

	// ---------- Loading ----------

	const busy = $("[data-busy]");
	function setBusy(text) {
		busy.hidden = !text;
		$("[data-busy-text]").textContent = text || "";
	}

	async function loadText(text, { name = "", into = "" } = {}) {
		setBusy(text.length > 1000000 ? "Reading…" : "");
		const res = await ask("prepare", { text, indent: prefs.indent });
		setBusy("");
		if (res.failed) {
			toast(`Couldn't read it: ${res.failed}`, { tone: "bad" });
			return;
		}
		justLoaded = true;
		pendingSelect = null;
		setScreen("work");
		editor.replaceAll(res.text);
		if (!phone.matches || into === "editor") setView(phone.matches ? "text" : side);
		const notes = [...res.notes];
		if (name) notes.unshift(`Opened ${name}.`);
		if (notes.length) toast(notes.join(" "), notes.some((n) => n !== "Formatted." && !n.startsWith("Opened")) ? { action: { label: "Undo", run: () => editor.undo() } } : {});
	}

	async function loadFile(file) {
		if (!file) return;
		if (file.size > 200 * 1024 * 1024) {
			toast(`${file.name} is ${formatBytes(file.size)}: too big to open here.`, { tone: "bad" });
			return;
		}
		setBusy(`Reading ${file.name}…`);
		try {
			const text = await file.text();
			await loadText(text, { name: file.name });
		} catch {
			setBusy("");
			toast(`Couldn't read ${file.name}.`, { tone: "bad" });
		}
	}

	const fileInput = $("[data-file]");
	function openFile() {
		fileInput.value = "";
		fileInput.click();
	}
	fileInput.addEventListener("change", () => {
		if (fileInput.files?.length > 1) toast("Opened the first file. JSON Viewer shows one at a time per tab.");
		loadFile(fileInput.files?.[0]);
	});

	async function pasteFromClipboard() {
		try {
			const text = await navigator.clipboard.readText();
			if (!text.trim()) {
				toast("The clipboard is empty.");
				return;
			}
			loadText(text);
		} catch {
			setScreen("work");
			setView("text");
			editor.focus();
			toast("Your browser didn't let the page read the clipboard. Paste into the text instead (Ctrl+V, or press and hold, then Paste).", { ms: 7000 });
		}
	}

	function loadSample() {
		loadText(JSON.stringify(SAMPLE, (k, v) => (k === "orderId" ? "__BIG__" : v), 2).replace('"__BIG__"', "12345678901234567890"), { name: "the sample" });
	}

	function clearAll() {
		if (!editor.length()) return;
		editor.replaceAll("");
		editor.focus();
		toast("Cleared.", { action: { label: "Undo", run: () => editor.undo() } });
	}

	// Open from a web address.
	const urlDialog = $("[data-url-dialog]");
	const urlForm = $("[data-url-form]");
	const urlInput = $("[data-url-input]");
	const urlError = $("[data-url-error]");
	function openUrlDialog() {
		urlError.hidden = true;
		urlDialog.showModal();
		urlInput.select();
	}
	for (const btn of $$("[data-dialog-close]")) btn.addEventListener("click", () => btn.closest("dialog").close());
	urlForm.addEventListener("submit", async (e) => {
		e.preventDefault();
		let url;
		try {
			url = new URL(urlInput.value.trim());
			if (!/^https?:$/.test(url.protocol)) throw new Error();
		} catch {
			urlError.hidden = false;
			urlError.textContent = "Enter a full web address, starting with https://";
			return;
		}
		const submit = urlForm.querySelector("[value='open']");
		submit.disabled = true;
		submit.textContent = "Opening…";
		try {
			const res = await fetch(url, { headers: { Accept: "application/json, text/plain, */*" } });
			if (!res.ok) throw new Error(`The site answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}.`);
			const text = await res.text();
			urlDialog.close();
			loadText(text, { name: url.pathname.split("/").pop() || url.host });
		} catch (error) {
			urlError.hidden = false;
			urlError.textContent =
				error instanceof TypeError
					? "Couldn't load it. The site may not let other pages read it (most APIs don't), or you're offline. Open the address in a new tab, save the file, then open it here."
					: error.message;
		} finally {
			submit.disabled = false;
			submit.textContent = "Open";
		}
	});

	// Drop a file anywhere on the tool.
	const dropZone = $("[data-drop]");
	let dragDepth = 0;
	const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
	root.addEventListener("dragenter", (e) => {
		if (!hasFiles(e)) return;
		dragDepth++;
		dropZone.hidden = false;
	});
	root.addEventListener("dragleave", () => {
		if (--dragDepth <= 0) {
			dragDepth = 0;
			dropZone.hidden = true;
		}
	});
	root.addEventListener("dragover", (e) => {
		if (hasFiles(e)) e.preventDefault();
	});
	root.addEventListener(
		"drop",
		(e) => {
			dragDepth = 0;
			dropZone.hidden = true;
			if (!hasFiles(e)) return;
			e.preventDefault();
			e.stopPropagation();
			if (e.dataTransfer.files.length > 1) toast("Opened the first file. JSON Viewer shows one at a time per tab.");
			loadFile(e.dataTransfer.files[0]);
		},
		true,
	);

	// Ctrl+V with nothing loaded and the focus outside the text.
	document.addEventListener("paste", (e) => {
		if (screen !== "work" || editor.length() || isTyping(e.target)) return;
		const text = e.clipboardData?.getData("text/plain");
		if (!text?.trim()) return;
		e.preventDefault();
		loadText(text);
	});

	// ---------- Text tools ----------

	async function formatText({ indent = prefs.indent, sortKeys = false } = {}) {
		const text = editor.text();
		if (!text.trim()) return;
		const res = await ask("format", { text, indent, sortKeys });
		if (res.error) {
			toast("Fix the error first, then format.", { tone: "bad" });
			if (phone.matches) setView("text");
			return;
		}
		if (res.failed) return toast(res.failed, { tone: "bad" });
		if (res.text === text) {
			toast(sortKeys ? "The keys are already in order." : indent === "" ? "It's already on one line." : "It's already formatted.");
			return;
		}
		pendingSelect = tree.selectedPath;
		editor.replaceAll(res.text);
	}

	async function fixText() {
		const text = editor.text();
		setBusy(text.length > 1000000 ? "Fixing…" : "");
		const res = await ask("repair", { text });
		setBusy("");
		if (res.error || res.failed) {
			toast(`Couldn't fix this automatically. ${res.error ?? res.failed}`, { tone: "bad", ms: 7000 });
			return;
		}
		if (phone.matches) setView("text");
		if (res.changes) {
			editor.applyFix(res.changes);
			const n = res.changes.length;
			toast(`Fixed ${n} ${n === 1 ? "spot" : "spots"}, highlighted in the text.`, { action: { label: "Undo", run: () => editor.undo() } });
		} else {
			editor.replaceAll(res.text);
			toast("Fixed.", { action: { label: "Undo", run: () => editor.undo() } });
		}
	}

	async function unwrapText() {
		const res = await ask("prepare", { text: editor.text(), indent: prefs.indent });
		if (!res.failed) editor.replaceAll(res.text);
	}

	function escapeText() {
		const text = editor.text();
		if (!text) return;
		editor.replaceAll(JSON.stringify(text));
		toast("The whole text is now one JSON string, ready to paste into code.", { action: { label: "Undo", run: () => editor.undo() } });
	}

	function unescapeText() {
		if (!doc?.valid || doc.type(0) !== STR) {
			toast("Unescape works on a text that is a single JSON string, in quotes.");
			return;
		}
		const inner = doc.str(0);
		if (looksLikeJson(inner)) unwrapText();
		else editor.replaceAll(inner);
	}

	const indentSelect = $("[data-indent]");
	indentSelect.value = prefs.indent === "\t" ? "tab" : String(prefs.indent.length);
	indentSelect.addEventListener("change", () => {
		prefs.indent = indentSelect.value === "tab" ? "\t" : " ".repeat(Number(indentSelect.value));
		savePrefs(prefs);
		if (doc?.valid) formatText();
	});

	const wrapBtn = $("[data-action='wrap']");
	wrapBtn.setAttribute("aria-pressed", prefs.wrap ? "true" : "false");
	wrapBtn.addEventListener("click", () => {
		prefs.wrap = !prefs.wrap;
		wrapBtn.setAttribute("aria-pressed", prefs.wrap ? "true" : "false");
		editor.setWrap(prefs.wrap);
		savePrefs(prefs);
	});

	function textMoreMenu(anchor) {
		showMenu(
			[
				{ label: "Sort keys A–Z", run: () => formatText({ indent: detectIndent(editor.text()) === "" ? "" : prefs.indent, sortKeys: true }) },
				{ label: "Fix it", run: fixText, disabled: !doc?.error },
				"-",
				{ label: "Escape: turn it into a string", run: escapeText },
				{ label: "Unescape: read a string's JSON", run: unescapeText },
				"-",
				{ label: "Clear", run: clearAll, danger: true },
			],
			{ anchor, label: "More text tools", host: root },
		);
	}

	// ---------- Selection bar and node actions ----------

	const selBar = $("[data-selbar]");
	const pathOut = $("[data-path]");
	const pathStyle = $("[data-path-style]");
	for (const [value, label] of PATH_STYLES) pathStyle.add(new Option(label, value));
	pathStyle.value = prefs.pathStyle;
	pathStyle.addEventListener("change", () => {
		prefs.pathStyle = pathStyle.value;
		savePrefs(prefs);
		if (tree.selected >= 0 && good) showSelection(tree.selected);
	});

	function showSelection(id) {
		const d = good;
		if (!d?.valid || id < 0 || id >= d.n) {
			selBar.hidden = true;
			return;
		}
		selBar.hidden = false;
		pathOut.textContent = formatPath(d.pathOf(id), prefs.pathStyle);
		pathOut.title = pathOut.textContent;
	}

	function selectedOrNull() {
		return good?.valid && tree.selected >= 0 && tree.selected < good.n ? tree.selected : -1;
	}

	$("[data-action='copy-path']").addEventListener("click", () => nodeAction("copy-path", selectedOrNull()));
	$("[data-action='copy-value']").addEventListener("click", () => nodeAction("copy-value", selectedOrNull()));
	$("[data-action='node-menu']").addEventListener("click", (e) => nodeMenu(selectedOrNull(), { anchor: e.currentTarget }));

	function needsCurrent() {
		if (current()) return true;
		toast(doc?.error ? "Fix the error in the text first: the tree shows the last version that worked." : "One moment: still reading the text.", { tone: "warn" });
		return false;
	}

	function applyEdit(result) {
		if (!result || !result.changes.length) return;
		pendingSelect = result.path;
		editor.change(result.changes);
	}

	async function nodeAction(name, id) {
		const d = good;
		if (!d?.valid || id < 0) return;
		switch (name) {
			case "copy-path": {
				const text = formatPath(d.pathOf(id), prefs.pathStyle);
				toast((await copyText(text)) ? `Copied ${text.length > 60 ? "the path" : text}` : "Couldn't copy.");
				break;
			}
			case "copy-value": {
				const text = d.isContainer(id) ? print(d.text, d.r, id, { indent: prefs.indent }) : d.type(id) === STR ? d.str(id) : d.raw(id);
				toast((await copyText(text)) ? "Copied the value." : "Couldn't copy.");
				break;
			}
			case "focus":
				tree.focusOn(id);
				break;
			case "expand-all":
				tree.openAll(d.isContainer(id) ? id : d.parent(id));
				break;
			case "table": {
				const target = d.isContainer(id) ? id : d.parent(id);
				table.setPath(d.pathOf(Math.max(0, target)));
				setView("table");
				stale.table = false;
				table.reveal(id);
				break;
			}
			case "edit":
				if (needsCurrent()) editDialog(id);
				break;
			case "add":
				if (needsCurrent()) {
					const target = d.isContainer(id) ? id : d.parent(id);
					if (target >= 0) editDialog(target, { adding: true });
				}
				break;
			case "duplicate":
				if (id > 0 && needsCurrent()) applyEdit(duplicate(d, id));
				break;
			case "delete":
				if (id > 0 && needsCurrent()) {
					const label = d.hasKey(id) ? `"${d.key(id)}"` : `item ${d.index(id)}`;
					applyEdit(remove(d, id));
					toast(`Deleted ${label}.`, { action: { label: "Undo", run: () => editor.undo() } });
				}
				break;
			case "expand-string":
				if (needsCurrent()) {
					const result = expandString(d, id);
					if (result) applyEdit(result);
					else toast("That text doesn't hold valid JSON.", { tone: "warn" });
				}
				break;
		}
	}

	function nodeMenu(id, at) {
		const d = good;
		if (!d?.valid || id < 0) return;
		const container = d.isContainer(id);
		const isTop = id === 0;
		const items = [
			{ label: "Edit…", hint: "Enter", run: () => nodeAction("edit", id) },
			{ label: container ? "Add an item…" : "Add an item beside it…", hint: "A", run: () => nodeAction("add", id), disabled: !container && isTop },
			{ label: "Duplicate", hint: "D", run: () => nodeAction("duplicate", id), disabled: isTop },
			{ label: "Delete", hint: "Del", run: () => nodeAction("delete", id), disabled: isTop, danger: true },
			"-",
		];
		if (container) {
			items.push(
				{ label: "Open everything inside", hint: "*", run: () => nodeAction("expand-all", id) },
				{ label: "Show only this", hint: "F", run: () => nodeAction("focus", id) },
				{ label: "View as table", hint: "T", run: () => nodeAction("table", id) },
				"-",
			);
		}
		if (d.type(id) === STR && looksLikeJson(d.str(id))) items.push({ label: "Expand the JSON in this text", run: () => nodeAction("expand-string", id) }, "-");
		items.push({ label: "Copy value", hint: "C", run: () => nodeAction("copy-value", id) }, { label: "Copy path", hint: "P", run: () => nodeAction("copy-path", id) });
		showMenu(items, { ...at, label: "Item actions", host: root });
	}

	// ---------- Edit dialog ----------

	const dialog = $("[data-edit-dialog]");
	const form = $("[data-edit-form]");
	const f = {
		title: $("[data-edit-title]"),
		keyRow: $("[data-edit-key-row]"),
		key: $("[data-edit-key]"),
		type: $("[data-edit-type]"),
		valueRow: $("[data-edit-value-row]"),
		value: $("[data-edit-value]"),
		note: $("[data-edit-note]"),
		error: $("[data-edit-error]"),
	};
	let editing = null;

	function typeName(d, id) {
		switch (d.type(id)) {
			case STR:
				return "string";
			case OBJ:
				return "object";
			case ARR:
				return "array";
			default: {
				const raw = d.raw(id);
				return raw === "true" || raw === "false" || raw === "null" ? raw : "number";
			}
		}
	}

	function syncDialog() {
		const t = f.type.value;
		f.valueRow.hidden = t !== "string" && t !== "number";
		f.value.rows = t === "string" ? 3 : 1;
		f.value.inputMode = t === "number" ? "decimal" : "text";
		const was = editing && !editing.adding ? typeName(good, editing.id) : null;
		const n = editing && !editing.adding && good.isContainer(editing.id) ? good.count(editing.id) : 0;
		f.note.hidden = !(n && was !== t);
		f.note.textContent = `Its ${n.toLocaleString()} ${n === 1 ? "item" : "items"} will be replaced. Ctrl+Z brings them back.`;
		f.error.hidden = true;
	}
	f.type.addEventListener("change", syncDialog);

	function editDialog(id, { adding = false } = {}) {
		const d = good;
		editing = { id, adding };
		const parentIsObj = adding ? d.type(id) === OBJ : d.hasKey(id);
		f.keyRow.hidden = !parentIsObj;
		if (adding) {
			f.title.textContent = d.type(id) === OBJ ? "Add a key" : "Add an item";
			f.key.value = parentIsObj ? freeKey(d, id, "new key") : "";
			f.type.value = "string";
			f.value.value = "";
		} else {
			f.title.textContent = id === 0 ? "Edit the top value" : d.hasKey(id) ? `Edit "${d.key(id)}"` : `Edit item ${d.index(id)}`;
			f.key.value = d.hasKey(id) ? d.key(id) : "";
			const t = typeName(d, id);
			f.type.value = t;
			f.value.value = t === "string" ? d.str(id) : t === "number" ? d.raw(id) : "";
		}
		syncDialog();
		dialog.showModal();
		const first = parentIsObj && adding ? f.key : f.valueRow.hidden ? f.type : f.value;
		first.focus();
		first.select?.();
	}

	f.value.addEventListener("keydown", (e) => {
		// Enter saves; Shift+Enter starts a new line in text.
		if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			form.requestSubmit();
		}
	});

	form.addEventListener("submit", (e) => {
		e.preventDefault();
		if (!editing || !current()) {
			dialog.close();
			needsCurrent();
			return;
		}
		const d = good;
		const { id, adding } = editing;
		const t = f.type.value;
		const showError = (text) => {
			f.error.hidden = false;
			f.error.textContent = text;
		};
		const keepContainer = !adding && d.isContainer(id) && typeName(d, id) === t;
		const raw = keepContainer ? null : rawFor(t, f.value.value);
		if (!keepContainer && raw === null) return showError("That isn't a number JSON can hold, like 42, -3.5 or 1e6.");
		const parent = adding ? id : d.parent(id);
		const wantsKey = !f.keyRow.hidden;
		const key = f.key.value;
		if (wantsKey && parent >= 0) {
			const clash = d.child(parent, key);
			if (clash >= 0 && clash !== id) return showError(`There's already a key "${key}" here.`);
		}
		dialog.close();
		applyEdit(adding ? add(d, id, key, raw) : setNode(d, id, { key: wantsKey ? key : null, raw }));
	});

	// ---------- Cursor in the text → tree and table ----------

	function onCursor(offset) {
		editor.unmark();
		if (!current()) return;
		const id = doc.nodeAt(offset);
		if (id < 0) return;
		if (!stale.tree) tree.reveal(id);
		else tree.selectedPath = doc.pathOf(id);
		tree.selected = id;
		if (!stale.table) table.reveal(id);
		showSelection(id);
	}

	// ---------- Buttons ----------

	const actions = {
		open: openFile,
		paste: pasteFromClipboard,
		sample: loadSample,
		url: openUrlDialog,
		help: () => (screen === "help" ? closeHelp() : openHelp()),
		"close-help": closeHelp,
		"full-text": () => toggleFull("text"),
		"full-side": () => toggleFull("side"),
		format: () => formatText(),
		minify: () => formatText({ indent: "" }),
		fix: fixText,
		unwrap: unwrapText,
		"goto-error": () => {
			if (!doc?.error) return;
			if (phone.matches) setView("text");
			editor.reveal(doc.error.from, doc.error.to, { mark: false, focus: true });
		},
		undo: () => editor.undo(),
		redo: () => editor.redo(),
		"text-more": (btn) => textMoreMenu(btn),
		"bar-more": (btn) =>
			showMenu(
				[
					{ label: "Open a file…", hint: "Ctrl+O", run: openFile },
					{ label: "Paste from clipboard", run: pasteFromClipboard },
					{ label: "Open from a web address…", run: openUrlDialog },
					{ label: "Try the sample", run: loadSample },
					"-",
					{ label: "Clear", run: clearAll, danger: true, disabled: !editor.length() },
				],
				{ anchor: btn, label: "More", host: root },
			),
		"expand-all": () => tree.setLevel(Infinity),
		"collapse-all": () => tree.setLevel(1),
		level: (btn) =>
			showMenu(
				[1, 2, 3, 4, 5].map((n) => ({ label: `Open ${n} ${n === 1 ? "level" : "levels"}`, run: () => tree.setLevel(n) })),
				{ anchor: btn, label: "Open levels", host: root },
			),
	};
	root.addEventListener("click", (e) => {
		const btn = e.target.closest("[data-action]");
		if (!btn || !root.contains(btn)) return;
		const run = actions[btn.dataset.action];
		if (!run) return;
		e.preventDefault();
		run(btn);
	});

	// ---------- Keyboard ----------

	document.addEventListener("keydown", (e) => {
		if (e.defaultPrevented) return;
		if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "o") {
			e.preventDefault();
			openFile();
			return;
		}
		if (dialog.open || urlDialog.open || document.querySelector(".jv-menu")) return;
		// Undo and redo work from the tree and table too: their edits live in the text.
		if ((e.ctrlKey || e.metaKey) && !e.altKey && screen === "work" && !isTyping(e.target)) {
			const k = e.key.toLowerCase();
			if (k === "z" || k === "y") {
				e.preventDefault();
				if (k === "y" || e.shiftKey) editor.redo();
				else editor.undo();
				return;
			}
		}
		if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
		if (document.querySelector("[data-site-search]:not([hidden])")) return;
		if (e.key === "?") {
			e.preventDefault();
			actions.help();
		} else if (e.key === "Escape" && screen === "help") {
			e.preventDefault();
			closeHelp();
		} else if (screen === "work" && !phone.matches && (e.key === "[" || e.key === "]")) {
			e.preventDefault();
			toggleFull(e.key === "[" ? "text" : "side");
		} else if (screen === "work" && ["1", "2", "3"].includes(e.key)) {
			e.preventDefault();
			const v = ["text", "tree", "table"][Number(e.key) - 1];
			setView(v);
			if (v === "text") editor.focus();
			else $(v === "tree" ? "[data-tree]" : "[data-table]").focus();
		}
	});

	// ---------- Start ----------

	setScreen("work");
	setFull(prefs.full, { save: false });
	setView(phone.matches ? "text" : "tree", { save: false });
	session = await openSession().catch(() => null);
	if (!session || session.status === "blocked") {
		setSaved("Not saved: storage is blocked");
		$("[data-storage-line]").textContent = "This browser is blocking storage, so it won't be kept after you close the tab.";
	} else {
		$("[data-storage-line]").textContent = "It's kept in this browser, so it's here next time.";
	}
	if (session?.text) {
		const v = session.view;
		if (v) {
			tree.setState(v.tree);
			table.setState(v.table);
		}
		setScreen("work");
		editor.reset(session.text);
		setView(v?.view ?? "tree", { save: false });
		if (v?.side && !phone.matches) setView(v.side, { save: false });
		if (!v) justLoaded = true;
		textDirty = false;
		setSaved("Saved");
	}
	showEmpty();
	if (location.hash === "#help") openHelp();
	root.classList.remove("is-loading");
	if (!session?.text) {
		setStatus();
		if (screen === "work" && !phone.matches) editor.focus();
	}
}
