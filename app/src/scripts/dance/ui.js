// DOM rendering. User text (dance names, step names, notes, file names) only
// ever goes in via textContent / value, never innerHTML.

import { formatLength, formatTime } from "./util.js";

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
			class: `dp-seg${i === current ? " is-current" : ""}${step.skip ? " is-skip" : ""}${i === steps.length - 1 ? " is-last" : ""}`,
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

/** Draggable cut handles under the seek bar (set-up mode). `selected` lists the highlighted ones. */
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

// ---------- Set-up step list ----------

/**
 * Set-up step list. Each row: play, name, skip. The selected row also shows
 * its notes (typed notes save as you go).
 */
export function renderStepList(list, { steps, selected, label, number }, icon) {
	const rows = steps.map((step, i) => {
		const placeholder = step.skip ? "Skipped part" : `Step ${number(i)}`;
		const isSelected = i === selected;
		return el(
			"li",
			{
				class: `dp-step${isSelected ? " is-selected" : ""}${step.skip ? " is-skip" : ""}`,
				dataset: { index: String(i) },
				style: { "--step-color": stepColor(i, step) },
				"aria-current": isSelected ? "true" : null,
			},
			el(
				"div",
				{ class: "dp-step-row" },
				el(
					"button",
					{ type: "button", class: "dp-step-play", dataset: { action: "step-play", fk: `${i}:play` }, "aria-label": `Play ${label(i)}` },
					icon("play"),
				),
				el(
					"div",
					{ class: "dp-step-main" },
					el("input", {
						type: "text",
						class: "dp-step-name",
						value: step.name,
						placeholder,
						maxlength: "80",
						autocomplete: "off",
						dataset: { field: "name", fk: `${i}:name` },
						"aria-label": `Name for ${placeholder}`,
					}),
					el(
						"span",
						{ class: "dp-step-time" },
						`${formatTime(step.start)} – ${formatTime(step.end)} · ${formatLength(step.end - step.start)}`,
						step.notes && !isSelected ? [" · ", icon("note")] : null,
					),
				),
				el(
					"button",
					{
						type: "button",
						class: "dp-step-btn",
						dataset: { action: "step-skip", fk: `${i}:skip` },
						"aria-pressed": step.skip ? "true" : "false",
						"aria-label": step.skip ? `Practise ${label(i)} again` : `Skip ${label(i)} when practising`,
						title: step.skip ? "Skipped when practising" : "Skip when practising",
					},
					icon(step.skip ? "skip" : "unskip"),
				),
			),
			isSelected
				? el("textarea", {
						class: "dp-step-notes",
						rows: "2",
						maxlength: "1000",
						placeholder: "Notes, e.g. arms cross on 7",
						value: step.notes,
						dataset: { field: "notes", fk: `${i}:notes` },
						"aria-label": `Notes for ${label(i)}`,
					})
				: null,
		);
	});
	replaceKeepingFocus(list, rows);
}

// ---------- Practise pills ----------

export function renderPills(container, { steps, current, range, label, number }, icon) {
	const nodes = [];
	steps.forEach((step, i) => {
		if (step.skip) return;
		const inRange = range && i >= range.from && i <= range.to;
		nodes.push(
			el(
				"button",
				{
					type: "button",
					class: `dp-pill${inRange ? " is-range" : ""}${i === current ? " is-current" : ""}`,
					dataset: { action: "pill", index: String(i), fk: `pill:${i}` },
					"aria-pressed": inRange ? "true" : "false",
					"aria-label": label(i),
					style: { "--step-color": stepColor(i, step) },
				},
				el("span", { class: "dp-pill-num" }, String(number(i))),
				step.name ? el("span", { class: "dp-pill-name" }, step.name) : null,
			),
		);
	});
	replaceKeepingFocus(container, nodes);
	// Keep the current step in view without scrolling the page.
	const currentPill = container.querySelector(".is-current");
	if (currentPill) {
		const left = currentPill.offsetLeft - container.clientWidth / 2 + currentPill.offsetWidth / 2;
		container.scrollLeft = Math.max(0, left);
	}
}

// ---------- Library ----------

/** @returns {() => void} cleanup that revokes thumbnail URLs */
export function renderDanceList(list, dances, icon) {
	const urls = [];
	const items = dances.map((dance) => {
		const steps = dance.steps || [];
		const practised = steps.filter((s) => !s.skip);
		const total = practised.length;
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
			{ class: "dp-dance-card", dataset: { id: dance.id } },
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
