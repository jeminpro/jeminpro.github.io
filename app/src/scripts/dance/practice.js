// Practice mode chrome: the video area covers the screen (and goes full screen
// where the browser allows it), with controls that fade out while playing.
// What the controls do lives in main.js; this module handles showing and
// hiding them, taps and swipes, where they sit, and keeping the screen on.

const HIDE_AFTER = 3000;
const SWIPE_MIN = 60; // px

/**
 * @param {HTMLElement} wrap  the video area that becomes the practice screen
 * @param {HTMLVideoElement} video
 * @param {{ onExit: () => void, onSwipe: (direction: 1 | -1) => void, onTogglePlay: () => void }} hooks
 */
export function createPracticeChrome(wrap, video, hooks) {
	const osdEl = wrap.querySelector("[data-p-osd]");
	let active = false;
	let wentFullscreen = false;
	let hideTimer = 0;
	let osdTimer = 0;
	let wakeLock = null;
	let pointer = null; // a press on the video, to tell taps from swipes
	let overControls = false;
	let scrubbing = false;

	const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
	const pops = () => [...wrap.querySelectorAll(".dp-pop")];
	const anyPopOpen = () => pops().some((pop) => !pop.hidden);
	const isControl = (target) => target instanceof Element && Boolean(target.closest("button, input, .dp-pop, .dp-pui-note"));

	// ---------- Layout: controls go where the black bars are ----------

	/** A side rail when the video is narrower than the screen, a bottom bar otherwise. */
	function layout() {
		if (!active) return;
		const w = wrap.clientWidth;
		const h = wrap.clientHeight;
		const ratio = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
		wrap.dataset.layout = h > 0 && ratio < w / h ? "rail" : "bar";
	}

	// ---------- Show / hide ----------

	function canHide() {
		return !video.paused && !anyPopOpen() && !scrubbing && !overControls;
	}

	function scheduleHide(delay = HIDE_AFTER) {
		clearTimeout(hideTimer);
		if (!active || !canHide()) return;
		hideTimer = setTimeout(() => canHide() && hide(), delay);
	}

	function show(delay) {
		if (!active) return;
		wrap.classList.add("show-ui");
		scheduleHide(delay);
	}

	function hide() {
		clearTimeout(hideTimer);
		closePops();
		wrap.classList.remove("show-ui");
		// Don't leave keyboard focus on a control nobody can see.
		if (wrap.contains(document.activeElement) && document.activeElement !== wrap) wrap.focus({ preventScroll: true });
	}

	const visible = () => wrap.classList.contains("show-ui");

	function closePops(except) {
		pops().forEach((pop) => {
			if (pop === except) return;
			pop.hidden = true;
			wrap.querySelector(`[aria-controls="${pop.id}"]`)?.setAttribute("aria-expanded", "false");
		});
	}

	/** Open or close a popover menu (speed, step picker). Returns true if it's now open. */
	function togglePop(pop, button) {
		const open = pop.hidden;
		closePops(pop);
		pop.hidden = !open;
		button?.setAttribute("aria-expanded", String(open));
		if (open) {
			show();
			(pop.querySelector('[aria-pressed="true"], [aria-current="true"]') || pop.querySelector("button"))?.focus({ preventScroll: true });
		} else {
			scheduleHide();
		}
		return open;
	}

	/** A short message in the middle of the screen, e.g. "0.5×" or "Mirror on". */
	function osd(text) {
		if (!osdEl) return;
		osdEl.textContent = text;
		osdEl.classList.remove("is-on");
		void osdEl.offsetWidth; // restart the fade
		osdEl.classList.add("is-on");
		clearTimeout(osdTimer);
		osdTimer = setTimeout(() => osdEl.classList.remove("is-on"), 1100);
	}

	// ---------- Screen wake lock ----------

	async function lockScreen() {
		if (!active || wakeLock || document.visibilityState !== "visible" || !navigator.wakeLock) return;
		try {
			wakeLock = await navigator.wakeLock.request("screen");
			wakeLock.addEventListener("release", () => (wakeLock = null));
			if (!active) releaseScreen();
		} catch {
			wakeLock = null;
		}
	}

	function releaseScreen() {
		wakeLock?.release().catch(() => {});
		wakeLock = null;
	}

	// ---------- Enter / exit ----------

	/** Call from a click handler: full screen needs the user's tap. */
	function enter() {
		if (active) return;
		active = true;
		wrap.classList.add("is-practice");
		document.body.classList.add("dp-practice-lock");
		wrap.setAttribute("role", "dialog");
		wrap.setAttribute("aria-label", "Practice");
		layout();
		show();
		const request = wrap.requestFullscreen || wrap.webkitRequestFullscreen;
		const enabled = document.fullscreenEnabled ?? document.webkitFullscreenEnabled;
		if (request && enabled !== false) {
			try {
				const result = request.call(wrap, { navigationUI: "hide" });
				wentFullscreen = true;
				Promise.resolve(result).catch(() => (wentFullscreen = false));
			} catch {
				wentFullscreen = false;
			}
		}
		lockScreen();
		wrap.focus({ preventScroll: true });
	}

	function exit() {
		if (!active) return;
		active = false;
		clearTimeout(hideTimer);
		closePops();
		wrap.classList.remove("is-practice", "show-ui");
		wrap.removeAttribute("role");
		wrap.removeAttribute("aria-label");
		delete wrap.dataset.layout;
		document.body.classList.remove("dp-practice-lock");
		releaseScreen();
		const wasFullscreen = wentFullscreen;
		wentFullscreen = false;
		if (wasFullscreen && fullscreenElement()) {
			const leave = document.exitFullscreen || document.webkitExitFullscreen;
			try {
				Promise.resolve(leave.call(document)).catch(() => {});
			} catch {
				/* ignore */
			}
		}
	}

	// ---------- Events ----------

	const onFullscreenChange = () => {
		// Leaving full screen (Esc, or the browser's own control) leaves practice too.
		if (active && wentFullscreen && !fullscreenElement()) {
			wentFullscreen = false;
			hooks.onExit();
			return;
		}
		requestAnimationFrame(layout);
	};
	document.addEventListener("fullscreenchange", onFullscreenChange);
	document.addEventListener("webkitfullscreenchange", onFullscreenChange);
	window.addEventListener("resize", () => active && layout());
	video.addEventListener("loadedmetadata", layout);
	document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && lockScreen());

	video.addEventListener("play", () => active && scheduleHide());
	video.addEventListener("pause", () => {
		if (!active) return;
		clearTimeout(hideTimer);
		wrap.classList.add("show-ui");
	});

	wrap.addEventListener("pointerdown", (event) => {
		if (!active || isControl(event.target)) return;
		pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, type: event.pointerType };
	});
	wrap.addEventListener("pointerup", (event) => {
		const press = pointer;
		pointer = null;
		if (!active || !press || press.id !== event.pointerId) return;
		const dx = event.clientX - press.x;
		const dy = event.clientY - press.y;
		if (press.type !== "mouse" && Math.abs(dy) > SWIPE_MIN && Math.abs(dy) > Math.abs(dx) * 1.5) {
			// Swipe up for the next step, down for the previous one.
			hooks.onSwipe(dy < 0 ? 1 : -1);
			return;
		}
		if (Math.hypot(dx, dy) > 12) return;
		if (anyPopOpen()) {
			closePops();
			scheduleHide();
			return;
		}
		if (press.type === "mouse") {
			// Mouse: clicking the video plays and pauses, like YouTube on a computer.
			hooks.onTogglePlay();
			show();
		} else if (visible()) {
			hide(); // touch: a tap shows or hides the controls
		} else {
			show();
		}
	});
	wrap.addEventListener("pointercancel", () => (pointer = null));
	wrap.addEventListener("pointermove", (event) => {
		if (!active || event.pointerType !== "mouse") return;
		overControls = isControl(event.target);
		if (!visible()) show();
		else scheduleHide();
	});
	wrap.addEventListener("pointerleave", () => {
		overControls = false;
		if (active) scheduleHide(800);
	});

	return {
		enter,
		exit,
		show,
		osd,
		togglePop,
		closePops,
		layout,
		get active() {
			return active;
		},
		set scrubbing(on) {
			scrubbing = on;
			if (on) show();
			else scheduleHide();
		},
	};
}
