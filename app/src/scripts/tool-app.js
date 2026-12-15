// A tool page that can be installed as an app of its own (layouts/ToolLayout.astro,
// for tools with `app` in src/data/tools.yaml):
//
// - registers the tool's service worker, so the app opens offline. Built sites
//   only: the worker is written by src/integrations/tool-apps.ts at build time.
// - shows the bar's Install button where the browser offers installing
//   (Chrome, Edge), or a how-to on iPhone and iPad, which only install from Share.
// - offers a reload when a new version has been downloaded.
// - keeps theme-color, which tints the app's title bar, in step with the theme.

const THEME_COLORS = { light: "#fdfcfb", dark: "#161311" };

const isStandalone = () =>
	window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

const isIos = () =>
	/iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

export function initToolApp() {
	const scope = document.body.dataset.appScope;
	if (!scope) return;

	syncThemeColor();
	setUpInstall();
	if (import.meta.env.PROD && "serviceWorker" in navigator) registerWorker(scope);
}

function syncThemeColor() {
	const meta = document.querySelector('meta[name="theme-color"]');
	if (!meta) return;
	const apply = () => meta.setAttribute("content", THEME_COLORS[document.documentElement.dataset.theme] ?? THEME_COLORS.light);
	apply();
	new MutationObserver(apply).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}

function setUpInstall() {
	const button = document.querySelector("[data-app-install]");
	const howTo = document.querySelector("[data-app-howto]");
	if (!button || isStandalone()) return;

	/** @type {any} The browser's install prompt, kept until the button is used. */
	let prompt = null;

	window.addEventListener("beforeinstallprompt", (event) => {
		// Use our button instead of the browser's own banner.
		event.preventDefault();
		prompt = event;
		button.hidden = false;
	});

	window.addEventListener("appinstalled", () => {
		prompt = null;
		button.hidden = true;
	});

	// iPhone and iPad have no install prompt: Add to Home Screen is in the Share menu.
	const showHowTo = isIos() && howTo && typeof howTo.showPopover === "function";
	if (showHowTo) button.hidden = false;

	button.addEventListener("click", async () => {
		if (prompt) {
			const event = prompt;
			prompt = null;
			await event.prompt();
			const { outcome } = await event.userChoice;
			if (outcome === "accepted") button.hidden = true;
		} else if (showHowTo) {
			howTo.togglePopover();
		}
	});
}

async function registerWorker(scope) {
	const banner = document.querySelector("[data-app-update]");
	const hadController = Boolean(navigator.serviceWorker.controller);

	let registration;
	try {
		registration = await navigator.serviceWorker.register(`${scope}sw.js`, { scope });
	} catch {
		return;
	}

	/** A new version is downloaded and waiting: offer to switch to it. */
	const offer = (worker) => {
		if (!banner || !navigator.serviceWorker.controller) return;
		banner.hidden = false;
		banner.querySelector("[data-app-reload]")?.addEventListener("click", () => {
			worker.postMessage({ type: "SKIP_WAITING" });
		}, { once: true });
	};

	if (registration.waiting) offer(registration.waiting);
	registration.addEventListener("updatefound", () => {
		const worker = registration.installing;
		worker?.addEventListener("statechange", () => {
			if (worker.state === "installed") offer(worker);
		});
	});

	// The new version took over (here or in another window of the app): reload
	// onto it, as this page's files may be gone from the cache. Not on the first
	// install, when the worker only starts looking after an already-current page.
	let controlled = hadController;
	let reloading = false;
	navigator.serviceWorker.addEventListener("controllerchange", () => {
		if (!controlled) {
			controlled = true;
			return;
		}
		if (reloading) return;
		reloading = true;
		window.location.reload();
	});

	// An installed app can stay open for days: look for a new version when it
	// comes back to the front, at most once an hour.
	let lastCheck = Date.now();
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState !== "visible" || Date.now() - lastCheck < 60 * 60 * 1000) return;
		lastCheck = Date.now();
		registration.update().catch(() => {});
	});
}
