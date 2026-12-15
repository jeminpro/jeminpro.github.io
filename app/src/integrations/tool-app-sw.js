// Service worker for one installable tool. Not served as it is: at build time
// src/integrations/tool-apps.ts fills in TOOL_APP and writes it to
// /tools/<tool>/sw.js, so its scope is the tool's folder.
//
// - Precaches the tool's page and every file it loads, and serves them from the
//   cache first, so the app opens at once, online or not.
// - A new build changes TOOL_APP.version, so the browser installs the new
//   worker next to the old one. It waits until the page asks it to take over
//   (scripts/tool-app.js offers a reload), so a page never mixes two versions.
// - Google Fonts are kept from the first visit on, so the app looks the same offline.
// - Anything else (the sample video, analytics) goes to the network as usual.

const TOOL_APP = "__TOOL_APP__"; // { scope, version, precache: string[] }

const PREFIX = `tool-app:${TOOL_APP.scope}`;
const CACHE = `${PREFIX}:${TOOL_APP.version}`;
const RUNTIME = `${PREFIX}:runtime`;
const PRECACHED = new Set(TOOL_APP.precache);
const FONT_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

self.addEventListener("install", (event) => {
	event.waitUntil(
		caches.open(CACHE).then((cache) => cache.addAll(TOOL_APP.precache.map((url) => new Request(url, { cache: "reload" })))),
	);
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			// Drop this tool's older versions. Other tools' caches share the origin, so leave them be.
			const names = await caches.keys();
			await Promise.all(names.filter((name) => name.startsWith(`${PREFIX}:`) && name !== CACHE && name !== RUNTIME).map((name) => caches.delete(name)));

			// Build files picked up at run time belong to the old version.
			const runtime = await caches.open(RUNTIME);
			const kept = await runtime.keys();
			await Promise.all(kept.filter((request) => new URL(request.url).pathname.startsWith("/_astro/")).map((request) => runtime.delete(request)));

			await self.clients.claim();
		})(),
	);
});

self.addEventListener("message", (event) => {
	if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
	const { request } = event;
	if (request.method !== "GET") return;
	const url = new URL(request.url);

	if (url.origin === self.location.origin) {
		if (request.mode === "navigate") {
			// The tool's page, with or without a query; other pages in the folder go to the network.
			if (url.pathname === TOOL_APP.scope || url.pathname === `${TOOL_APP.scope}index.html`) {
				event.respondWith(precached(TOOL_APP.scope, request));
			}
			return;
		}
		if (PRECACHED.has(url.pathname)) {
			event.respondWith(precached(url.pathname, request));
		} else if (url.pathname.startsWith("/_astro/")) {
			// Build files have the content's hash in their names, so a cached copy is never stale.
			event.respondWith(cacheFirst(request));
		}
		return;
	}

	if (FONT_HOSTS.has(url.hostname)) event.respondWith(staleWhileRevalidate(event));
});

async function precached(path, request) {
	const cache = await caches.open(CACHE);
	return (await cache.match(path)) ?? fetch(request);
}

async function cacheFirst(request) {
	const cached = await caches.match(request);
	if (cached) return cached;
	const response = await fetch(request);
	if (response.ok) {
		const copy = response.clone();
		caches.open(RUNTIME).then((cache) => cache.put(request, copy));
	}
	return response;
}

async function staleWhileRevalidate(event) {
	const { request } = event;
	const cache = await caches.open(RUNTIME);
	const cached = await cache.match(request);
	const network = fetch(request)
		.then(async (response) => {
			// The font stylesheet is loaded without CORS, so its response is opaque (status 0).
			if (response.ok || response.type === "opaque") await cache.put(request, response.clone());
			return response;
		})
		.catch(() => cached ?? Response.error());
	// Keep the worker alive until the refreshed copy is saved.
	event.waitUntil(network);
	return cached ?? network;
}
