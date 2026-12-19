// Keeping each tab's JSON between visits.
//
//   IndexedDB "texts" : { id, text, changedAt }, one per tab; changedAt only
//                       moves when the text changes, and finds the latest.
//   IndexedDB "views" : { id, view }, the tab's view (cheap to save often).
//   sessionStorage    : this tab's id. It survives a reload of the tab, but a
//                       new tab gets a new one.
//   Web Locks         : each open tab holds a lock named after its id, so a
//                       tab can tell which ids belong to tabs still open.
//   localStorage      : small settings shared by every tab (indent, wrap…).
//
// A new tab starts from a copy of the most recently changed JSON, then keeps
// its own. Saved JSONs of closed tabs are deleted, except the latest. Every
// call is wrapped, so the tool still works when storage is blocked.

const DB_NAME = "jeminpro-json-viewer";
const DB_VERSION = 1;
const TEXTS = "texts";
const VIEWS = "views";
const TAB_KEY = "jsonViewer.tab";
const PREFS_KEY = "jsonViewer.prefs";
const LOCK_PREFIX = "jeminpro-json-viewer:";

let dbPromise = null;

function openDb() {
	if (dbPromise) return dbPromise;
	dbPromise = new Promise((resolve, reject) => {
		try {
			if (typeof indexedDB === "undefined" || !indexedDB) throw new Error("IndexedDB unavailable");
			const request = indexedDB.open(DB_NAME, DB_VERSION);
			request.onupgradeneeded = () => {
				const db = request.result;
				const texts = db.createObjectStore(TEXTS, { keyPath: "id" });
				texts.createIndex("changedAt", "changedAt");
				db.createObjectStore(VIEWS, { keyPath: "id" });
			};
			request.onsuccess = () => {
				const db = request.result;
				db.onversionchange = () => db.close();
				resolve(db);
			};
			request.onerror = () => reject(request.error);
			request.onblocked = () => reject(new Error("IndexedDB blocked"));
		} catch (error) {
			reject(error);
		}
	});
	dbPromise.catch(() => {});
	return dbPromise;
}

function done(request) {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function store(name, mode) {
	const db = await openDb();
	return db.transaction(name, mode).objectStore(name);
}

async function get(name, id) {
	return done((await store(name, "readonly")).get(id));
}

async function put(name, value) {
	const db = await openDb();
	const tx = db.transaction(name, "readwrite");
	tx.objectStore(name).put(value);
	await new Promise((resolve, reject) => {
		tx.oncomplete = resolve;
		tx.onerror = () => reject(tx.error);
		tx.onabort = () => reject(tx.error ?? new Error("Save aborted"));
	});
}

async function latestText() {
	const index = (await store(TEXTS, "readonly")).index("changedAt");
	return new Promise((resolve, reject) => {
		const request = index.openCursor(null, "prev");
		request.onsuccess = () => resolve(request.result?.value ?? null);
		request.onerror = () => reject(request.error);
	});
}

function newId() {
	return typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Hold this tab's lock while the page is open. False when another open tab already holds it. */
function holdLock(id) {
	if (!navigator.locks?.request) return Promise.resolve(true);
	return new Promise((resolve) => {
		navigator.locks
			.request(LOCK_PREFIX + id, { ifAvailable: true }, (lock) => {
				resolve(Boolean(lock));
				// Held until the tab closes.
				return lock ? new Promise(() => {}) : undefined;
			})
			.catch(() => resolve(true));
	});
}

/** The id of the latest JSON, without reading the JSON itself (it can be tens of MB). */
async function latestId() {
	const index = (await store(TEXTS, "readonly")).index("changedAt");
	return new Promise((resolve, reject) => {
		const request = index.openKeyCursor(null, "prev");
		request.onsuccess = () => resolve(request.result?.primaryKey ?? null);
		request.onerror = () => reject(request.error);
	});
}

async function openTabIds() {
	if (!navigator.locks?.query) return null;
	const { held = [] } = await navigator.locks.query();
	return new Set(held.map((lock) => lock.name).filter((name) => name?.startsWith(LOCK_PREFIX)).map((name) => name.slice(LOCK_PREFIX.length)));
}

/** Delete what closed tabs saved, except the latest JSON. Without Web Locks, keep the 10 newest. */
async function tidy(myId) {
	const open = await openTabIds();
	const latest = await latestId();
	const keep = (id) => id === myId || id === latest || open?.has(id);
	const textStore = await store(TEXTS, "readonly");
	const index = textStore.index("changedAt");
	const ids = await new Promise((resolve, reject) => {
		const found = [];
		const request = index.openKeyCursor(null, "prev");
		request.onsuccess = () => {
			const cursor = request.result;
			if (!cursor) return resolve(found);
			found.push(cursor.primaryKey);
			cursor.continue();
		};
		request.onerror = () => reject(request.error);
	});
	const doomed = open ? ids.filter((id) => !keep(id)) : ids.slice(10).filter((id) => !keep(id));
	if (!doomed.length) return;
	const db = await openDb();
	const tx = db.transaction([TEXTS, VIEWS], "readwrite");
	for (const id of doomed) {
		tx.objectStore(TEXTS).delete(id);
		tx.objectStore(VIEWS).delete(id);
	}
}

/**
 * This tab's saved JSON: its own after a reload, otherwise a copy of the
 * latest. status is "ok", or "blocked" when nothing can be saved.
 * @returns {Promise<{ text: string, view: object | null, status: "ok" | "blocked", saveText(text: string): Promise<void>, saveView(view: object): Promise<void> }>}
 */
export async function openSession() {
	let id = null;
	try {
		id = sessionStorage.getItem(TAB_KEY);
	} catch {}

	// "Duplicate tab" copies sessionStorage, so two open tabs can share an id.
	// The second to arrive finds the lock taken and takes a new id.
	let copyFrom = null;
	if (id && !(await holdLock(id))) {
		copyFrom = id;
		id = null;
	}
	if (!id) {
		id = newId();
		try {
			sessionStorage.setItem(TAB_KEY, id);
		} catch {}
		await holdLock(id);
	}

	let text = "";
	let view = null;
	let status = "ok";
	try {
		let saved = await get(TEXTS, id);
		let savedView = saved ? await get(VIEWS, id) : null;
		if (!saved) {
			saved = copyFrom ? await get(TEXTS, copyFrom) : await latestText();
			if (saved) savedView = await get(VIEWS, saved.id);
			if (saved) {
				await put(TEXTS, { id, text: saved.text, changedAt: saved.changedAt });
				if (savedView) await put(VIEWS, { id, view: savedView.view });
			}
		}
		text = saved?.text ?? "";
		view = savedView?.view ?? null;
		tidy(id).catch(() => {});
	} catch {
		status = "blocked";
	}

	return {
		text,
		view,
		status,
		saveText: (value) => put(TEXTS, { id, text: value, changedAt: Date.now() }),
		saveView: (value) => put(VIEWS, { id, view: value }),
	};
}

export function loadPrefs() {
	try {
		return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") ?? {};
	} catch {
		return {};
	}
}

export function savePrefs(prefs) {
	try {
		localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
	} catch {}
}
