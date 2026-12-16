export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** Round to milliseconds so stored times stay tidy and round-trip exactly. */
export const roundTime = (value) => Math.round(value * 1000) / 1000;

/** 83.42 -> "1:23.4" */
export function formatTime(seconds, decimals = 1) {
	let t = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
	const factor = 10 ** decimals;
	t = Math.round(t * factor) / factor; // round first so 59.96 shows as 1:00.0
	const minutes = Math.floor(t / 60);
	const secs = (t - minutes * 60).toFixed(decimals);
	return `${minutes}:${secs.padStart(decimals ? 3 + decimals : 2, "0")}`;
}

/** "1:23.4", "83.4", "0:05" or "1:02:03" -> seconds, or NaN */
export function parseTime(text) {
	const value = String(text).trim().replace(",", ".");
	if (!value) return NaN;
	const parts = value.split(":");
	if (parts.length > 3) return NaN;
	let total = 0;
	for (const part of parts) {
		if (!/^(\d+(\.\d*)?|\.\d+)$/.test(part)) return NaN;
		total = total * 60 + parseFloat(part);
	}
	return total;
}

export const formatLength = (seconds) => `${seconds.toFixed(1)}s`;

export function debounce(fn, wait) {
	let timer = 0;
	const debounced = (...args) => {
		clearTimeout(timer);
		timer = setTimeout(() => fn(...args), wait);
	};
	debounced.flush = (...args) => {
		clearTimeout(timer);
		fn(...args);
	};
	debounced.cancel = () => clearTimeout(timer);
	return debounced;
}

/** Wait for a media event once, with a timeout. Resolves true if it fired. */
export function waitForEvent(target, type, timeout) {
	return new Promise((resolve) => {
		const done = (fired) => {
			clearTimeout(timer);
			target.removeEventListener(type, onEvent);
			resolve(fired);
		};
		const onEvent = () => done(true);
		const timer = setTimeout(() => done(false), timeout);
		target.addEventListener(type, onEvent);
	});
}

/**
 * True when a picture is black (or empty) all over. That's what iOS (every browser
 * there is WebKit) hands back for a video frame it hasn't decoded yet.
 * @param {CanvasImageSource} source
 */
export function isBlackPicture(source) {
	try {
		const size = 16;
		const canvas = document.createElement("canvas");
		canvas.width = size;
		canvas.height = size;
		const ctx = canvas.getContext("2d", { willReadFrequently: true });
		ctx.drawImage(source, 0, 0, size, size);
		const { data } = ctx.getImageData(0, 0, size, size);
		for (let i = 0; i < data.length; i += 4) {
			if (data[i + 3] > 0 && Math.max(data[i], data[i + 1], data[i + 2]) > 24) return false;
		}
		return true;
	} catch {
		return false; // can't tell: keep it
	}
}

/** isBlackPicture for a saved image Blob. */
export async function isBlackImage(blob) {
	if (!(blob instanceof Blob) || typeof createImageBitmap !== "function") return false;
	try {
		const bitmap = await createImageBitmap(blob);
		const black = isBlackPicture(bitmap);
		bitmap.close();
		return black;
	} catch {
		return false;
	}
}

/** Wait until the video has a new frame on screen (or a short timeout where that can't be told). */
export function waitForFrame(video, timeout = 400) {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, timeout);
		if (typeof video.requestVideoFrameCallback === "function") {
			video.requestVideoFrameCallback(() => {
				clearTimeout(timer);
				resolve();
			});
		}
	});
}
