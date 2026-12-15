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
