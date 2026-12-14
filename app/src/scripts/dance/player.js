// Player controller: wraps the <video> element for loading local files,
// playback, seeking, speed, mirror, mute and full screen.

import { clamp, waitForEvent } from "./util.js";

export const FRAME = 1 / 30;

export class UnsupportedVideoError extends Error {}

export function createPlayer(video, wrap) {
	let objectUrl = null;

	const duration = () => (Number.isFinite(video.duration) ? video.duration : 0);

	function unload() {
		video.pause();
		video.removeAttribute("src");
		video.load();
		if (objectUrl) URL.revokeObjectURL(objectUrl);
		objectUrl = null;
	}

	/** Some recordings (e.g. MediaRecorder WebM) report Infinity until seeked to the end. */
	async function ensureDuration() {
		if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
		video.currentTime = 1e101;
		await waitForEvent(video, "durationchange", 3000);
		video.currentTime = 0;
		return duration();
	}

	/**
	 * Load a local File. Resolves with the duration, or rejects with
	 * UnsupportedVideoError when the browser can't decode the video track.
	 */
	function load(file) {
		unload();
		objectUrl = URL.createObjectURL(file);

		return new Promise((resolve, reject) => {
			let settled = false;
			const timers = [];
			const finish = (ok, value) => {
				if (settled) return;
				settled = true;
				timers.forEach(clearTimeout);
				video.removeEventListener("error", onError);
				video.removeEventListener("loadedmetadata", onMeta);
				if (ok) resolve(value);
				else reject(new UnsupportedVideoError("unsupported"));
			};
			const onError = () => finish(false);
			const succeed = async () => {
				try {
					const d = await ensureDuration();
					// Ask for the first frame so iOS doesn't show a black box until play.
					if (video.currentTime === 0) video.currentTime = 0.001;
					finish(true, d);
				} catch {
					finish(false);
				}
			};
			const onMeta = () => {
				if (video.videoWidth > 0) return succeed();
				// Audio-only or an undecodable video track (e.g. HEVC on some browsers):
				// give it a moment for the first frame, then decide.
				const recheck = () => (video.videoWidth > 0 ? succeed() : finish(false));
				video.addEventListener("loadeddata", recheck, { once: true });
				timers.push(setTimeout(recheck, 2500));
			};

			video.addEventListener("error", onError);
			video.addEventListener("loadedmetadata", onMeta);
			timers.push(setTimeout(() => finish(false), 30000));
			video.src = objectUrl;
			video.load();
		});
	}

	/** Play, resolving false (not throwing) if the browser blocks it. */
	async function play() {
		try {
			await video.play();
			return true;
		} catch {
			return false;
		}
	}

	function seek(time) {
		const d = duration();
		video.currentTime = clamp(time, 0, d > 0 ? d : 0);
	}

	/** Sets the speed and returns what the browser actually applied. */
	function setRate(rate) {
		try {
			video.defaultPlaybackRate = rate;
			video.playbackRate = rate;
		} catch {
			/* some browsers throw for unsupported rates */
		}
		for (const key of ["preservesPitch", "mozPreservesPitch", "webkitPreservesPitch"]) {
			if (key in video) {
				try {
					video[key] = true;
				} catch {
					/* ignore */
				}
			}
		}
		return video.playbackRate;
	}

	// ---------- Full screen / focus mode ----------

	let focusMode = false;

	const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
	const isFullscreen = () => Boolean(fullscreenElement()) || focusMode;

	function setFocusMode(on) {
		focusMode = on;
		wrap.classList.toggle("is-focus", on);
		document.body.classList.toggle("dp-focus-lock", on);
	}

	/**
	 * Full screen on the video area (keeps mirror and our overlay). Where element
	 * full screen isn't available (iPhone), use the native video full screen, or
	 * an in-page focus mode when mirror is on, because native iOS full screen
	 * would drop the mirror.
	 */
	async function toggleFullscreen({ mirrored }) {
		if (fullscreenElement()) {
			const exit = document.exitFullscreen || document.webkitExitFullscreen;
			try {
				await exit.call(document);
			} catch {
				/* ignore */
			}
			return;
		}
		if (focusMode) {
			setFocusMode(false);
			return;
		}
		const request = wrap.requestFullscreen || wrap.webkitRequestFullscreen;
		const enabled = document.fullscreenEnabled ?? document.webkitFullscreenEnabled;
		if (request && enabled !== false) {
			try {
				await request.call(wrap);
				return;
			} catch {
				/* fall through */
			}
		}
		if (!mirrored && typeof video.webkitEnterFullscreen === "function") {
			try {
				video.webkitEnterFullscreen();
				return;
			} catch {
				/* fall through */
			}
		}
		setFocusMode(true);
	}

	return {
		video,
		load,
		unload,
		play,
		pause: () => video.pause(),
		seek,
		nudge: (delta) => seek(video.currentTime + delta),
		step(direction) {
			video.pause();
			seek(video.currentTime + direction * FRAME);
		},
		setRate,
		setMirror: (on) => video.classList.toggle("is-mirrored", on),
		setMuted: (on) => {
			video.muted = on;
		},
		get duration() {
			return duration();
		},
		get time() {
			return video.currentTime;
		},
		get paused() {
			return video.paused;
		},
		toggleFullscreen,
		isFullscreen,
		exitFocusMode: () => focusMode && setFocusMode(false),
	};
}
