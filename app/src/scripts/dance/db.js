// Storage for the dance library.
//   IndexedDB "dances" : one record per dance (name, steps, progress, thumbnail)
//   IndexedDB "media"  : the video file for each dance, kept apart so listing is cheap
//   localStorage       : player preferences
// Every call is wrapped so the tool still works when storage is blocked.

const DB_NAME = "jeminpro-dance-practice";
const DB_VERSION = 3;
const DANCES = "dances";
const MEDIA = "media";
const LEGACY = "videos"; // chunks from an unreleased first version; deleted on upgrade
const PREFS_KEY = "dancePractice.prefs";

let dbPromise = null;

function openDb() {
	if (dbPromise) return dbPromise;
	dbPromise = new Promise((resolve, reject) => {
		try {
			if (typeof indexedDB === "undefined" || !indexedDB) throw new Error("IndexedDB unavailable");
			const request = indexedDB.open(DB_NAME, DB_VERSION);
			request.onupgradeneeded = () => {
				const db = request.result;
				if (db.objectStoreNames.contains(LEGACY)) db.deleteObjectStore(LEGACY);
				if (!db.objectStoreNames.contains(DANCES)) db.createObjectStore(DANCES, { keyPath: "id" });
				if (!db.objectStoreNames.contains(MEDIA)) db.createObjectStore(MEDIA, { keyPath: "id" });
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

export const newId = () =>
	typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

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

export async function storageEstimate() {
	try {
		if (!navigator.storage?.estimate) return null;
		const { usage = 0, quota = 0 } = await navigator.storage.estimate();
		return { usage, quota };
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
