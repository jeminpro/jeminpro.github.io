// Storage for the dance library.
//   IndexedDB "dances" : one record per dance (name, its versions of steps, progress, thumbnail).
//                        IndexedDB numbers dances 1, 2, 3…; a number is never reused.
//   IndexedDB "media"  : the video file for each dance, under the dance's number
//   localStorage       : player preferences
// Every call is wrapped so the tool still works when storage is blocked.

const DB_NAME = "jeminpro-dance-rehearsal";
// Beta: a new version starts from an empty database (no migrations).
const DB_VERSION = 5;
const DANCES = "dances";
const MEDIA = "media";
const PREFS_KEY = "danceRehearsal.prefs";

let dbPromise = null;

function openDb() {
	if (dbPromise) return dbPromise;
	dbPromise = new Promise((resolve, reject) => {
		try {
			if (typeof indexedDB === "undefined" || !indexedDB) throw new Error("IndexedDB unavailable");
			const request = indexedDB.open(DB_NAME, DB_VERSION);
			request.onupgradeneeded = () => {
				const db = request.result;
				for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name);
				db.createObjectStore(DANCES, { keyPath: "id", autoIncrement: true });
				db.createObjectStore(MEDIA, { keyPath: "id" });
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

function run(storeName, mode, action) {
	return openDb().then(
		(db) =>
			new Promise((resolve, reject) => {
				const tx = db.transaction(storeName, mode);
				const request = action(tx.objectStore(storeName));
				tx.oncomplete = () => resolve(request ? request.result : undefined);
				tx.onerror = () => reject(tx.error);
				tx.onabort = () => reject(tx.error || new Error("Transaction aborted"));
			}),
	);
}

export async function isStorageAvailable() {
	try {
		await openDb();
		return true;
	} catch {
		return false;
	}
}

// ---------- Dances ----------

export async function listDances() {
	try {
		const all = (await run(DANCES, "readonly", (store) => store.getAll())) || [];
		return all.sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0));
	} catch {
		return [];
	}
}

export async function getDance(id) {
	try {
		return (await run(DANCES, "readonly", (store) => store.get(id))) ?? null;
	} catch {
		return null;
	}
}

/** Save a new dance (no id yet). Resolves with its number, or null if it couldn't be saved. */
export async function addDance(dance) {
	try {
		const { id: _unused, ...record } = dance;
		const id = await run(DANCES, "readwrite", (store) => store.add({ ...record, updatedAt: Date.now() }));
		return typeof id === "number" ? id : null;
	} catch {
		return null;
	}
}

export async function saveDance(dance) {
	try {
		await run(DANCES, "readwrite", (store) => store.put({ ...dance, updatedAt: Date.now() }));
		return true;
	} catch {
		return false;
	}
}

export async function deleteDance(id) {
	try {
		await run(DANCES, "readwrite", (store) => store.delete(id));
		await run(MEDIA, "readwrite", (store) => store.delete(id));
		return true;
	} catch {
		return false;
	}
}

// ---------- Video files ----------

/** Store the video. Returns false when the device is full or storage is blocked. */
export async function saveMedia(id, blob) {
	try {
		await run(MEDIA, "readwrite", (store) => store.put({ id, blob }));
		return true;
	} catch {
		return false;
	}
}

export async function getMedia(id) {
	try {
		const record = await run(MEDIA, "readonly", (store) => store.get(id));
		return record?.blob ?? null;
	} catch {
		return null;
	}
}

// ---------- Device storage ----------

/** Ask the browser not to clear our data under storage pressure (and Safari's 7-day rule). */
export async function requestPersistence() {
	try {
		if (!navigator.storage?.persist) return false;
		if (await navigator.storage.persisted()) return true;
		return await navigator.storage.persist();
	} catch {
		return false;
	}
}

/**
 * How much space the saved dances take: their videos, thumbnails and steps.
 * Counted from our own records, not navigator.storage.estimate(): that covers the
 * whole site, is rounded on purpose, and keeps counting space the browser hasn't
 * given back yet after a delete, so it shows megabytes even with no dances.
 */
export async function dancesSize() {
	try {
		const blobSize = (value) => (value instanceof Blob ? value.size : 0);
		const [dances, media] = await Promise.all([
			run(DANCES, "readonly", (store) => store.getAll()),
			run(MEDIA, "readonly", (store) => store.getAll()),
		]);
		let bytes = 0;
		for (const { thumb, ...rest } of dances || []) bytes += blobSize(thumb) + JSON.stringify(rest).length;
		for (const record of media || []) bytes += blobSize(record.blob);
		return { count: dances?.length || 0, bytes };
	} catch {
		return null;
	}
}

// ---------- Preferences ----------

export function loadPrefs(defaults) {
	try {
		const raw = localStorage.getItem(PREFS_KEY);
		const saved = raw ? JSON.parse(raw) : {};
		return { ...defaults, ...(saved && typeof saved === "object" ? saved : {}) };
	} catch {
		return { ...defaults };
	}
}

export function savePrefs(prefs) {
	try {
		localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
	} catch {
		/* preferences last for this visit only */
	}
}

// ---------- Files ----------

export function downloadText(filename, text) {
	try {
		if (!("download" in HTMLAnchorElement.prototype)) return false;
		const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
		const link = document.createElement("a");
		link.href = url;
		link.download = filename;
		document.body.append(link);
		link.click();
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 2000);
		return true;
	} catch {
		return false;
	}
}

export async function copyText(text) {
	try {
		if (!navigator.clipboard?.writeText) return false;
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

export function formatBytes(bytes) {
	if (!(bytes > 0)) return "0 MB";
	if (bytes < 1024 * 1024 * 1024) return `${Math.max(0.1, bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
