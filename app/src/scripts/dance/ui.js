// DOM rendering. User text (dance names, notes, file names) only
// ever goes in via textContent / value, never innerHTML.

import { formatTime } from "./util.js";

export const STEP_COLORS = ["#e8604f", "#3b82f6", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899", "#14b8a6", "#84cc16"];

export function el(tag, attrs = {}, ...children) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(attrs)) {
		if (value === undefined || value === null || value === false) continue;
		if (key === "class") node.className = value;
		else if (key === "dataset") Object.assign(node.dataset, value);
		else if (key === "style") Object.entries(value).forEach(([prop, v]) => node.style.setProperty(prop, v));
		else if (key === "text") node.textContent = value;
		else if (key === "value") node.value = value;
		else if (key in node && typeof value !== "string") node[key] = value;
		else node.setAttribute(key, value === true ? "" : value);
	}
	for (const child of children.flat()) {
		if (child === null || child === undefined || child === false) continue;
		node.append(child instanceof Node ? child : document.createTextNode(String(child)));
	}
	return node;
}

export function createIconFactory(root) {
	const templates = new Map();
	root.querySelectorAll("template[data-icon-template]").forEach((tpl) => templates.set(tpl.dataset.iconTemplate, tpl));
	return (name) => {
		const tpl = templates.get(name);
		return tpl ? tpl.content.firstElementChild.cloneNode(true) : document.createTextNode("");
	};
}

/** Re-render a container, keeping keyboard focus on the "same" control. */
function replaceKeepingFocus(container, nodes) {
	const key = container.contains(document.activeElement) ? document.activeElement.dataset.fk : null;
	container.replaceChildren(...nodes);
	if (key) container.querySelector(`[data-fk="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

export const stepColor = (index, step) => (step.skip ? "var(--dp-skip)" : STEP_COLORS[index % STEP_COLORS.length]);

// ---------- Timeline ----------

/** Coloured steps on the seek bar, with the practice range outlined. */
export function renderSegments(container, { steps, duration, current, range }) {
	if (!(duration > 0)) return container.replaceChildren();
	const pct = (t) => (Math.max(0, Math.min(duration, t)) / duration) * 100;
	const nodes = steps.map((step, i) =>
		el("div", {
			class: `dp-seg${i === current || (range && i >= range.from && i <= range.to) ? " is-current" : ""}${step.skip ? " is-skip" : ""}${i === steps.length - 1 ? " is-last" : ""}`,
			style: { left: `${pct(step.start)}%`, width: `${pct(step.end) - pct(step.start)}%`, "--step-color": stepColor(i, step) },
		}),
	);
	if (range) {
		const start = steps[range.from]?.start ?? 0;
		const end = steps[range.to]?.end ?? duration;
		nodes.push(el("div", { class: "dp-seg-range", style: { left: `${pct(start)}%`, width: `${pct(end) - pct(start)}%` } }));
	}
	container.replaceChildren(...nodes);
}

/** Draggable cut handles under the seek bar (setup page). `selected` lists the highlighted ones. */
export function renderCuts(container, { steps, duration, selected = [], label }) {
	if (!(duration > 0)) return container.replaceChildren();
	const isSelected = (i) => selected.includes(i);
	const nodes = steps.slice(1).map((step, i) =>
		el(
			"button",
			{
				type: "button",
				class: `dp-cut${isSelected(i) ? " is-selected" : ""}`,
				style: { left: `${(step.start / duration) * 100}%` },
				dataset: { cut: String(i), fk: `cut:${i}` },
				"aria-label": `End of ${label(i)}, at ${formatTime(step.start)}. Drag, or use the arrow keys, to move it.`,
				"aria-pressed": isSelected(i) ? "true" : "false",
			},
			el("span", { class: "dp-cut-line", "aria-hidden": "true" }),
		),
	);
	replaceKeepingFocus(container, nodes);
}

// ---------- Step chips ----------

/**
 * Numbered step chips. Skipped steps show a crossed-out eye instead of a number
 * (unless `practisedOnly`, which leaves them out). A dot marks a step with a note.
 */
export function renderChips(container, { steps, selected, inRange = () => false, number, label, practisedOnly = false, action = "chip" }, icon) {
	const nodes = [];
	steps.forEach((step, i) => {
		if (practisedOnly && step.skip) return;
		const isSelected = i === selected;
		nodes.push(
			el(
				"button",
				{
					type: "button",
					class: `dp-chip${step.skip ? " is-skip" : ""}${isSelected ? " is-selected" : ""}${inRange(i) ? " is-range" : ""}${step.notes.trim() ? " has-note" : ""}`,
					dataset: { action, index: String(i), fk: `${action}:${i}` },
					style: { "--step-color": stepColor(i, step) },
					"aria-label": label(i) + (step.notes.trim() ? ", has a note" : ""),
					"aria-current": isSelected ? "true" : null,
				},
				step.skip ? icon("skip") : String(number(i)),
			),
		);
	});
	replaceKeepingFocus(container, nodes);
	// Keep the selected chip in view (one scrolling row on phones) without scrolling the page.
	const chip = container.querySelector(".is-selected");
	if (chip && container.scrollWidth > container.clientWidth) {
		const left = chip.offsetLeft - container.clientWidth / 2 + chip.offsetWidth / 2;
		container.scrollLeft = Math.max(0, left);
	}
}

// ---------- Library ----------

/** @returns {() => void} cleanup that revokes thumbnail URLs */
export function renderDanceList(list, dances, icon) {
	const urls = [];
	const items = dances.map((dance) => {
		const total = (dance.steps || []).filter((s) => !s.skip).length;
		let thumb;
		if (dance.thumb instanceof Blob) {
			const url = URL.createObjectURL(dance.thumb);
			urls.push(url);
			thumb = el("img", { src: url, alt: "", class: "dp-thumb-img" });
		} else {
			thumb = icon("video");
		}
		const meta = [formatTime(dance.duration, 0), total > 1 ? `${total} steps` : "Not split yet"];
		return el(
			"li",
			{ class: "dp-dance-card", dataset: { id: String(dance.id) } },
			el(
				"button",
				{ type: "button", class: "dp-dance-open", dataset: { action: "open-dance" }, "aria-label": `Open ${dance.name}` },
				el("span", { class: "dp-thumb" }, thumb),
				el(
					"span",
					{ class: "dp-dance-text" },
					el("span", { class: "dp-dance-title" }, dance.name, dance.sample ? el("span", { class: "dp-badge" }, "Sample") : null),
					el("span", { class: "dp-dance-meta" }, meta.join(" · ")),
					dance.hasVideo === false ? el("span", { class: "dp-dance-warn" }, icon("warn"), " Video not saved on this device") : null,
				),
			),
			el(
				"button",
				{ type: "button", class: "dp-step-btn dp-dance-delete", dataset: { action: "delete-card" }, "aria-label": `Delete ${dance.name}` },
				icon("trash"),
			),
		);
	});
	list.replaceChildren(...items);
	return () => urls.forEach((url) => URL.revokeObjectURL(url));
}

// ---------- Toasts ----------

export function createToaster(container) {
	return function toast(message, { actionLabel, onAction, onExpire, timeout = 4500, error = false } = {}) {
		const item = el("div", { class: `dp-toast${error ? " is-error" : ""}`, role: error ? "alert" : "status" }, el("span", {}, message));
		let timer = 0;
		let acted = false;
		const dismiss = () => {
			clearTimeout(timer);
			item.remove();
		};
		if (actionLabel) {
			const button = el("button", { type: "button", class: "dp-btn dp-btn-small" }, actionLabel);
			button.addEventListener("click", () => {
				acted = true;
				dismiss();
				onAction?.();
			});
			item.append(button);
		}
		container.append(item);
		while (container.children.length > 3) container.firstElementChild.remove();
		timer = setTimeout(
			() => {
				dismiss();
				if (!acted) onExpire?.();
			},
			actionLabel ? Math.max(timeout, 7000) : timeout,
		);
		return dismiss;
	};
}
