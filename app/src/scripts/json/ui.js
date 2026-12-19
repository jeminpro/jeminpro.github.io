// Small pieces of page UI: messages at the foot of the page, and pop-up menus.

let toastBox = null;

export function initToasts(box) {
	toastBox = box;
}

/** A short message. action: { label, run } adds a button. */
export function toast(message, { action = null, tone = "", ms = 4500 } = {}) {
	if (!toastBox) return;
	const el = document.createElement("div");
	el.className = `jv-toast${tone ? ` jv-toast-${tone}` : ""}`;
	const text = document.createElement("span");
	text.textContent = message;
	el.append(text);
	if (action) {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.textContent = action.label;
		btn.addEventListener("click", () => {
			action.run();
			el.remove();
		});
		el.append(btn);
	}
	toastBox.append(el);
	while (toastBox.children.length > 3) toastBox.firstElementChild.remove();
	setTimeout(() => el.classList.add("is-leaving"), ms);
	setTimeout(() => el.remove(), ms + 300);
}

let openMenu = null;

export function closeMenu() {
	if (!openMenu) return;
	const { el, returnFocus } = openMenu;
	openMenu = null;
	el.remove();
	document.removeEventListener("pointerdown", onOutside, true);
	document.removeEventListener("keydown", onKey, true);
	returnFocus?.focus?.({ preventScroll: true });
}

function onOutside(event) {
	if (openMenu && !openMenu.el.contains(event.target) && !openMenu.anchor?.contains(event.target)) closeMenu();
}

function onKey(event) {
	if (!openMenu) return;
	const items = [...openMenu.el.querySelectorAll("button:not(:disabled), input")];
	const i = items.indexOf(document.activeElement);
	if (event.key === "Escape") {
		event.preventDefault();
		event.stopPropagation();
		closeMenu();
	} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
		event.preventDefault();
		const next = items[(i + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
		next?.focus();
	} else if (event.key === "Tab") {
		closeMenu();
	}
}

/**
 * Open a menu by an element, or at a point.
 * items: { label, hint?, run, disabled?, danger? } | "-" (a line) | HTMLElement (anything else)
 */
export function showMenu(items, { anchor = null, x = 0, y = 0, host = document.body, label = "Menu", className = "" } = {}) {
	const wasOpenFrom = openMenu?.anchor;
	closeMenu();
	if (anchor && wasOpenFrom === anchor) return null;

	const el = document.createElement("div");
	el.className = `jv-menu ${className}`;
	el.setAttribute("role", "menu");
	el.setAttribute("aria-label", label);
	for (const item of items) {
		if (item === "-") {
			const hr = document.createElement("div");
			hr.className = "jv-menu-rule";
			hr.setAttribute("role", "separator");
			el.append(hr);
		} else if (item instanceof HTMLElement) {
			el.append(item);
		} else {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.setAttribute("role", "menuitem");
			btn.className = item.danger ? "is-danger" : "";
			btn.disabled = Boolean(item.disabled);
			const span = document.createElement("span");
			span.textContent = item.label;
			btn.append(span);
			if (item.hint) {
				const hint = document.createElement("kbd");
				hint.textContent = item.hint;
				btn.append(hint);
			}
			btn.addEventListener("click", () => {
				closeMenu();
				item.run();
			});
			el.append(btn);
		}
	}
	host.append(el);

	const box = el.getBoundingClientRect();
	let left = x;
	let top = y;
	if (anchor) {
		const a = anchor.getBoundingClientRect();
		left = a.right - box.width;
		top = a.bottom + 4;
		if (left < 8) left = a.left;
		if (top + box.height > window.innerHeight - 8) top = Math.max(8, a.top - box.height - 4);
	} else {
		if (left + box.width > window.innerWidth - 8) left = window.innerWidth - box.width - 8;
		if (top + box.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - box.height - 8);
	}
	el.style.left = `${Math.max(8, left)}px`;
	el.style.top = `${Math.max(8, top)}px`;

	openMenu = { el, anchor, returnFocus: anchor ?? document.activeElement };
	anchor?.setAttribute("aria-expanded", "true");
	const observer = new MutationObserver(() => {
		if (!el.isConnected) {
			anchor?.setAttribute("aria-expanded", "false");
			observer.disconnect();
		}
	});
	observer.observe(host, { childList: true });
	setTimeout(() => {
		document.addEventListener("pointerdown", onOutside, true);
		document.addEventListener("keydown", onKey, true);
	});
	el.querySelector("button:not(:disabled), input")?.focus({ preventScroll: true });
	return el;
}

export function formatBytes(n) {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
	return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		const area = document.createElement("textarea");
		area.value = text;
		area.style.position = "fixed";
		area.style.opacity = "0";
		document.body.append(area);
		area.select();
		let ok = false;
		try {
			ok = document.execCommand("copy");
		} catch {}
		area.remove();
		return ok;
	}
}
