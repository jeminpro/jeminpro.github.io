// Desktop keyboard shortcuts. Ignored while typing in a field, while the site
// search is open, or with Ctrl / Cmd / Alt held (so browser shortcuts work).

const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number", "date", "time"]);

function isTyping(target) {
	if (!(target instanceof Element)) return false;
	if (target.isContentEditable) return true;
	const tag = target.tagName;
	if (tag === "TEXTAREA" || tag === "SELECT") return true;
	if (tag === "INPUT") return TEXT_INPUT_TYPES.has((target.getAttribute("type") || "text").toLowerCase());
	return false;
}

/** Space activates checkboxes and <summary> natively; leave those alone. */
function ownsSpace(target) {
	if (!(target instanceof Element)) return false;
	return target.tagName === "SUMMARY" || (target.tagName === "INPUT" && target.type === "checkbox");
}

/**
 * @param {object} actions  handlers keyed by name
 * @param {() => boolean} isEnabled  false when no video is loaded
 */
export function bindKeyboard(actions, isEnabled) {
	const searchOverlay = document.querySelector("[data-site-search]");

	const keyMap = {
		" ": () => actions.togglePlay(),
		// Small moves for finding a cut: 0.1s, or 5s with Shift.
		arrowleft: (e) => actions.nudge(e.shiftKey ? -5 : -0.1),
		arrowright: (e) => actions.nudge(e.shiftKey ? 5 : 0.1),
		// Up and down change step in practice; elsewhere they scroll the page as usual.
		arrowup: () => actions.arrowStep(-1),
		arrowdown: () => actions.arrowStep(1),
		",": () => actions.frame(-1),
		"<": () => actions.frame(-1),
		".": () => actions.frame(1),
		">": () => actions.frame(1),
		s: () => actions.split(),
		t: () => actions.trimStart(),
		e: () => actions.trimEnd(),
		j: () => actions.join(),
		a: () => actions.playAll(),
		m: () => actions.toggleMirror(),
		u: () => actions.toggleMute(),
		n: () => actions.nextStep(),
		p: () => actions.prevStep(),
		"1": () => actions.speedPreset(0),
		"2": () => actions.speedPreset(1),
		"3": () => actions.speedPreset(2),
		"4": () => actions.speedPreset(3),
	};

	const ignore = (event) =>
		event.defaultPrevented ||
		event.ctrlKey ||
		event.metaKey ||
		event.altKey ||
		isTyping(event.target) ||
		(searchOverlay && !searchOverlay.hidden);

	document.addEventListener("keydown", (event) => {
		// Undo / redo: Ctrl+Z, Ctrl+Shift+Z or Ctrl+Y (Cmd on a Mac). Text fields keep their own.
		const mod = event.ctrlKey || event.metaKey;
		if (mod && !event.altKey && !event.defaultPrevented && !isTyping(event.target) && isEnabled()) {
			const key = event.key.toLowerCase();
			if (key === "z" || key === "y") {
				event.preventDefault();
				if (key === "y" || event.shiftKey) actions.redo();
				else actions.undo();
				return;
			}
		}
		if (ignore(event)) return;
		const key = event.key.length === 1 ? event.key.toLowerCase() : event.key.toLowerCase();

		if (key === "?") {
			event.preventDefault();
			actions.toggleHelp();
			return;
		}
		if (key === "escape") {
			actions.escape();
			return;
		}
		if (!isEnabled()) return;
		if (key === " " && ownsSpace(event.target)) return;

		const handler = keyMap[key];
		if (!handler) return;
		if (event.repeat && key === " ") {
			event.preventDefault();
			return;
		}
		// A handler returns false when the key isn't used here, so the browser keeps it.
		if (handler(event) !== false) event.preventDefault();
	});

	// A focused <button> also activates on Space keyup; stop that so Space
	// only ever means play / pause.
	document.addEventListener("keyup", (event) => {
		if (event.key !== " " || ignore(event) || !isEnabled()) return;
		if (event.target instanceof Element && event.target.tagName === "BUTTON") event.preventDefault();
	});
}
