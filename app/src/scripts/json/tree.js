// The tree view. Only the rows on screen are drawn, so a list of 100,000
// items scrolls as smoothly as one of ten.
//
// Which nodes are open: every node shallower than `level`, plus exceptions
// (`overrides`, by path) and branches opened all the way down (`deep`). Paths,
// not node numbers, so it all survives an edit to the text.
import { ARR, BOOL, childPathKey, NULL, NUM, OBJ, pathKey, STR } from "./doc.js";
import { looksLikeJson } from "./core.js";

const ROW_H = 26;
const OVERSCAN = 12;
const PREVIEW_ITEMS = 5;
const MAX_SHOWN = 400;

const URL_RE = /^https?:\/\/[^\s"<>]+$/i;
const IMAGE_RE = /\.(?:png|jpe?g|gif|webp|avif|svg)(?:[?#][^\s]*)?$/i;
const COLOR_RE = /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\([\d\s.,%/]+\)|hsla?\([\d\s.,%/a-z]+\))$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const TIME_KEY = /(?:date|time|stamp|_at$|At$|^at$|^ts$|created|updated|modified|expires?|since|until|deadline|birth|sync|seen|login)/i;

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function readableDate(doc, id) {
	const t = doc.type(id);
	if (t === STR) {
		const s = doc.str(id);
		if (!ISO_RE.test(s)) return null;
		const d = new Date(s.length === 10 ? `${s}T00:00:00` : s);
		if (Number.isNaN(d.getTime())) return null;
		return s.length === 10 ? dayFormat.format(d) : dateFormat.format(d);
	}
	if (t === NUM) {
		const key = doc.key(id);
		if (!key || !TIME_KEY.test(key)) return null;
		const raw = doc.raw(id);
		if (!/^\d{9,13}$/.test(raw)) return null;
		let ms = Number(raw);
		if (raw.length <= 10) ms *= 1000;
		if (ms < 946684800000 || ms > 4102444800000) return null;
		return dateFormat.format(new Date(ms));
	}
	return null;
}

export class TreeView {
	/**
	 * @param {HTMLElement} el  the scrolling box
	 * @param {HTMLElement} crumbs  where the path of a focused node goes
	 * @param {{ onSelect(id: number, how: string): void, onAction(name: string, id: number): void, onContext(id: number, x: number, y: number): void, onState(): void }} handlers
	 */
	constructor(el, crumbs, handlers) {
		this.el = el;
		this.crumbs = crumbs;
		this.h = handlers;
		this.doc = null;
		this.level = 2;
		this.overrides = new Map();
		this.deep = new Set();
		this.focusPath = [];
		this.selectedPath = null;
		this.selected = -1;
		this.rootId = -1;
		this.rows = [];
		this.depths = [];
		this.drawn = new Map();

		el.setAttribute("role", "tree");
		el.tabIndex = 0;
		this.spacer = document.createElement("div");
		this.spacer.className = "jv-tree-space";
		el.append(this.spacer);

		this.preview = document.createElement("img");
		this.preview.className = "jv-img-preview";
		this.preview.alt = "";
		this.preview.hidden = true;
		el.append(this.preview);

		let frame = 0;
		el.addEventListener("scroll", () => {
			if (!frame) frame = requestAnimationFrame(() => ((frame = 0), this.draw()));
		});
		new ResizeObserver(() => this.draw()).observe(el);

		el.addEventListener("click", (e) => this.onClick(e));
		el.addEventListener("dblclick", (e) => {
			const row = e.target.closest(".jv-row");
			if (!row || e.target.closest("a, button")) return;
			this.h.onAction("edit", this.rows[Number(row.dataset.i)]);
		});
		el.addEventListener("contextmenu", (e) => {
			const row = e.target.closest(".jv-row");
			if (!row) return;
			e.preventDefault();
			const id = this.rows[Number(row.dataset.i)];
			this.selectId(id, "pointer");
			this.h.onContext(id, e.clientX, e.clientY);
		});
		el.addEventListener("keydown", (e) => this.onKey(e));
		el.addEventListener("mouseover", (e) => this.hoverImage(e));
		el.addEventListener("mouseout", (e) => {
			if (e.target.closest?.("[data-img]")) this.preview.hidden = true;
		});
	}

	// ---------- State ----------

	getState() {
		return {
			level: this.level === Infinity ? 999 : this.level,
			overrides: [...this.overrides].slice(-3000),
			deep: [...this.deep].slice(-200),
			focus: this.focusPath,
			selected: this.selectedPath,
		};
	}

	setState(s) {
		if (!s) return;
		this.level = s.level >= 999 ? Infinity : (s.level ?? 2);
		this.overrides = new Map(s.overrides ?? []);
		this.deep = new Set(s.deep ?? []);
		this.focusPath = s.focus ?? [];
		this.selectedPath = s.selected ?? null;
	}

	/** First look at a document: open two levels, or one for a big one. */
	defaultOpen(doc) {
		this.level = doc.n > 20000 ? 1 : 2;
		this.overrides.clear();
		this.deep.clear();
		this.focusPath = [];
		this.selectedPath = null;
	}

	setDoc(doc) {
		this.doc = doc;
		if (!doc?.valid) {
			this.rows = [];
			this.depths = [];
			this.rootId = -1;
			this.selected = -1;
			this.draw(true);
			this.drawCrumbs();
			return;
		}
		this.rootId = doc.find(this.focusPath);
		if (this.rootId < 0 || !doc.isContainer(this.rootId)) {
			this.focusPath = [];
			this.rootId = 0;
		}
		this.selected = this.selectedPath ? doc.find(this.selectedPath) : -1;
		if (this.selected >= 0 && !doc.within(this.selected, this.rootId)) this.selected = -1;
		this.build();
		this.draw(true);
		this.drawCrumbs();
	}

	// ---------- Rows ----------

	isOpen(key, depth, inDeep) {
		if (key !== null && this.overrides.has(key)) return this.overrides.get(key);
		return inDeep || depth < this.level;
	}

	build() {
		const doc = this.doc;
		const rows = [];
		const depths = [];
		const tracking = this.overrides.size > 0 || this.deep.size > 0;
		const stack = [];
		const visit = (id, depth, key, inDeep) => {
			rows.push(id);
			depths.push(depth);
			if (!doc.isContainer(id) || doc.count(id) === 0) return;
			const deep = inDeep || (key !== null && this.deep.has(key));
			if (this.isOpen(key, depth, deep)) stack.push({ kids: doc.kids(id), i: 0, depth, key, obj: doc.type(id) === OBJ, deep });
		};
		visit(this.rootId, 0, tracking ? pathKey(this.focusPath) : null, false);
		while (stack.length) {
			const f = stack[stack.length - 1];
			if (f.i >= f.kids.length) {
				stack.pop();
				continue;
			}
			const c = f.kids[f.i];
			const key = f.key === null ? null : childPathKey(f.key, f.obj ? doc.key(c) : f.i);
			f.i++;
			visit(c, f.depth + 1, key, f.deep);
		}
		this.rows = rows;
		this.depths = depths;
		this.spacer.style.height = `${rows.length * ROW_H}px`;
	}

	rowOf(id) {
		if (id < 0) return -1;
		return this.rows.indexOf(id);
	}

	keyOf(id) {
		return pathKey(this.doc.pathOf(id));
	}

	/** Whether a node's children are showing. */
	shown(id) {
		const i = this.rowOf(id);
		return i >= 0 && i + 1 < this.rows.length && this.depths[i + 1] > this.depths[i];
	}

	toggle(id, open = !this.shown(id)) {
		if (!this.doc.isContainer(id) || this.doc.count(id) === 0) return;
		const key = this.keyOf(id);
		this.overrides.set(key, open);
		if (!open) {
			// Closing a branch forgets that it was opened all the way down.
			for (const k of this.deep) if (k === key || k.startsWith(`${key}\u0000`)) this.deep.delete(k);
		}
		this.refresh();
	}

	openAll(id) {
		const key = this.keyOf(id);
		for (const k of this.overrides.keys()) if (k === key || k.startsWith(`${key}\u0000`)) this.overrides.delete(k);
		this.deep.add(key);
		this.overrides.set(key, true);
		this.refresh();
	}

	setLevel(level) {
		this.level = level;
		this.overrides.clear();
		this.deep.clear();
		this.refresh();
	}

	refresh() {
		this.build();
		this.draw(true);
		this.h.onState();
	}

	focusOn(id) {
		if (!this.doc.isContainer(id)) id = this.doc.parent(id);
		if (id < 0) return;
		this.focusPath = this.doc.pathOf(id);
		this.rootId = id;
		this.overrides.set(this.keyOf(id), true);
		this.build();
		this.el.scrollTop = 0;
		this.draw(true);
		this.drawCrumbs();
		this.h.onState();
	}

	// ---------- Selection ----------

	selectId(id, how = "pointer", { scroll = true } = {}) {
		if (id < 0 || !this.doc) return;
		this.selected = id;
		this.selectedPath = this.doc.pathOf(id);
		if (scroll) this.scrollTo(this.rowOf(id));
		this.draw();
		this.paintSelection();
		this.h.onSelect(id, how);
	}

	/** Mark the selected row without redrawing (a redraw would swallow a double-click). */
	paintSelection() {
		for (const [i, node] of this.drawn) node.setAttribute("aria-selected", this.rows[i] === this.selected ? "true" : "false");
		const sel = this.rowOf(this.selected);
		if (sel >= 0 && this.drawn.has(sel)) this.el.setAttribute("aria-activedescendant", `jv-t-${sel}`);
		else this.el.removeAttribute("aria-activedescendant");
	}

	/** Open the way to a node and select it (the cursor moved in the text). */
	reveal(id) {
		const doc = this.doc;
		if (!doc?.valid || id < 0) return;
		if (!doc.within(id, this.rootId)) {
			this.focusPath = [];
			this.rootId = 0;
			this.drawCrumbs();
		}
		let changed = false;
		for (let a = doc.parent(id); a >= 0 && doc.within(a, this.rootId); a = doc.parent(a)) {
			const i = this.rowOf(a);
			if (i >= 0 && this.shown(a)) continue;
			this.overrides.set(this.keyOf(a), true);
			changed = true;
		}
		if (changed) this.build();
		this.selected = id;
		this.selectedPath = doc.pathOf(id);
		this.scrollTo(this.rowOf(id), true);
		this.draw(changed);
		this.paintSelection();
	}

	scrollTo(i, center = false) {
		if (i < 0) return;
		const top = i * ROW_H;
		const h = this.el.clientHeight;
		if (center && (top < this.el.scrollTop || top + ROW_H > this.el.scrollTop + h)) {
			this.el.scrollTop = Math.max(0, top - h / 2);
		} else if (top < this.el.scrollTop) this.el.scrollTop = top;
		else if (top + ROW_H > this.el.scrollTop + h) this.el.scrollTop = top + ROW_H - h;
	}

	// ---------- Drawing ----------

	draw(force = false) {
		const total = this.rows.length;
		const top = this.el.scrollTop;
		const h = this.el.clientHeight || 600;
		const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
		const last = Math.min(total - 1, Math.ceil((top + h) / ROW_H) + OVERSCAN);
		if (force) {
			for (const node of this.drawn.values()) node.remove();
			this.drawn.clear();
		}
		for (const [i, node] of this.drawn) {
			if (i < first || i > last) {
				node.remove();
				this.drawn.delete(i);
			}
		}
		const frag = document.createDocumentFragment();
		for (let i = first; i <= last; i++) {
			if (this.drawn.has(i)) continue;
			const node = this.row(i);
			this.drawn.set(i, node);
			frag.append(node);
		}
		this.spacer.append(frag);
		const sel = this.rowOf(this.selected);
		if (sel >= 0 && this.drawn.has(sel)) this.el.setAttribute("aria-activedescendant", `jv-t-${sel}`);
		else this.el.removeAttribute("aria-activedescendant");
	}

	row(i) {
		const doc = this.doc;
		const id = this.rows[i];
		const depth = this.depths[i];
		const t = doc.type(id);
		const container = t === OBJ || t === ARR;
		const open = container && i + 1 < this.rows.length && this.depths[i + 1] > depth;

		const row = document.createElement("div");
		row.className = "jv-row";
		row.id = `jv-t-${i}`;
		row.dataset.i = i;
		row.setAttribute("role", "treeitem");
		row.setAttribute("aria-level", depth + 1);
		row.setAttribute("aria-selected", id === this.selected ? "true" : "false");
		if (container && doc.count(id)) row.setAttribute("aria-expanded", open ? "true" : "false");
		row.style.top = `${i * ROW_H}px`;
		row.style.setProperty("--depth", depth);

		const caret = document.createElement("span");
		caret.className = "jv-caret";
		if (container && doc.count(id)) {
			caret.textContent = open ? "▾" : "▸";
			caret.dataset.toggle = "";
		}
		row.append(caret);

		const key = document.createElement("span");
		if (id === this.rootId && i === 0) {
			key.className = "jv-k jv-k-top";
			const seg = this.focusPath[this.focusPath.length - 1];
			key.textContent = this.focusPath.length ? (typeof seg === "number" ? `[${seg}]` : seg) : "top";
		} else if (doc.hasKey(id)) {
			key.className = "jv-k";
			key.textContent = doc.key(id);
		} else {
			key.className = "jv-k jv-k-i";
			key.textContent = doc.index(id);
		}
		row.append(key);

		const colon = document.createElement("span");
		colon.className = "jv-colon";
		colon.textContent = ":";
		row.append(colon);

		this.value(row, id, open);
		return row;
	}

	value(row, id, open) {
		const doc = this.doc;
		const t = doc.type(id);
		const add = (cls, text, title) => {
			const span = document.createElement("span");
			span.className = cls;
			span.textContent = text;
			if (title) span.title = title;
			row.append(span);
			return span;
		};

		if (t === OBJ || t === ARR) {
			const n = doc.count(id);
			add(`jv-count jv-count-${t === OBJ ? "o" : "a"}`, t === OBJ ? `{${n}}` : `[${n}]`, `${n.toLocaleString()} ${t === OBJ ? (n === 1 ? "key" : "keys") : n === 1 ? "item" : "items"}`);
			if (!open && n) add("jv-preview", this.previewOf(id));
			return;
		}
		if (t === STR) {
			const s = doc.str(id);
			const shown = s.length > MAX_SHOWN ? `${s.slice(0, MAX_SHOWN)}…` : s;
			if (URL_RE.test(s)) {
				const a = document.createElement("a");
				a.className = "jv-v jv-v-str jv-link";
				a.href = s;
				a.target = "_blank";
				a.rel = "noopener noreferrer nofollow";
				a.textContent = `"${shown}"`;
				a.title = "Open in a new tab";
				if (IMAGE_RE.test(s)) a.dataset.img = s;
				row.append(a);
			} else {
				add("jv-v jv-v-str", `"${shown}"`, s.length > 60 ? s.slice(0, 1000) : "");
			}
			if (COLOR_RE.test(s.trim())) {
				const sw = add("jv-swatch", "");
				sw.style.background = s.trim();
				sw.setAttribute("aria-hidden", "true");
			}
			const date = readableDate(doc, id);
			if (date) add("jv-note", date);
			if (looksLikeJson(s)) {
				const b = document.createElement("button");
				b.type = "button";
				b.className = "jv-chip-btn";
				b.dataset.act = "expand-string";
				b.textContent = "JSON · Expand";
				b.title = "This text holds JSON. Expand it into the tree.";
				row.append(b);
			}
			return;
		}
		const cls = t === NUM ? "jv-v jv-v-num" : t === BOOL ? "jv-v jv-v-bool" : "jv-v jv-v-null";
		add(cls, doc.raw(id));
		if (t === NUM) {
			const date = readableDate(doc, id);
			if (date) add("jv-note", date);
			const raw = doc.raw(id);
			if (/^-?\d{16,}$/.test(raw) && String(Number(raw)) !== raw) add("jv-note", "exact", "A big number: shown with every digit, as written");
		}
		if (t === NULL) row.querySelector(".jv-v-null").title = "null";
	}

	previewOf(id) {
		const doc = this.doc;
		const kids = doc.kids(id);
		const parts = [];
		const n = Math.min(kids.length, PREVIEW_ITEMS);
		if (doc.type(id) === OBJ) {
			for (let i = 0; i < n; i++) parts.push(doc.key(kids[i]));
		} else {
			for (let i = 0; i < n; i++) {
				const c = kids[i];
				const t = doc.type(c);
				parts.push(t === OBJ ? "{…}" : t === ARR ? "[…]" : t === STR ? JSON.stringify(doc.str(c).slice(0, 24)) : doc.raw(c).slice(0, 24));
			}
		}
		if (kids.length > n) parts.push("…");
		return parts.join(", ");
	}

	drawCrumbs() {
		const box = this.crumbs;
		box.replaceChildren();
		box.hidden = !this.focusPath.length || !this.doc?.valid;
		if (box.hidden) return;
		const path = this.focusPath;
		const mk = (label, upTo) => {
			const b = document.createElement("button");
			b.type = "button";
			b.textContent = label;
			b.addEventListener("click", () => {
				const id = this.doc.find(path.slice(0, upTo));
				if (id >= 0) this.focusOn(id);
				this.el.focus();
			});
			return b;
		};
		box.append(mk("top", 0));
		path.forEach((seg, i) => {
			const sep = document.createElement("span");
			sep.className = "jv-crumb-sep";
			sep.textContent = "›";
			box.append(sep);
			if (i === path.length - 1) {
				const cur = document.createElement("span");
				cur.className = "jv-crumb-here";
				cur.textContent = typeof seg === "number" ? `[${seg}]` : seg;
				box.append(cur);
			} else {
				box.append(mk(typeof seg === "number" ? `[${seg}]` : seg, i + 1));
			}
		});
		const close = document.createElement("button");
		close.type = "button";
		close.className = "jv-crumb-close";
		close.textContent = "Show all";
		close.addEventListener("click", () => this.focusOn(0));
		box.append(close);
	}

	// ---------- Events ----------

	onClick(e) {
		const row = e.target.closest(".jv-row");
		if (!row) return;
		const i = Number(row.dataset.i);
		const id = this.rows[i];
		if (e.target.closest("a")) return;
		const act = e.target.closest("[data-act]");
		if (act) {
			this.selectId(id, "pointer", { scroll: false });
			this.h.onAction(act.dataset.act, id);
			return;
		}
		if (e.target.closest("[data-toggle]")) {
			this.selected = id;
			this.selectedPath = this.doc.pathOf(id);
			this.toggle(id);
			this.h.onSelect(id, "pointer");
			return;
		}
		this.selectId(id, "pointer", { scroll: false });
	}

	onKey(e) {
		if (e.ctrlKey || e.metaKey || e.altKey || !this.doc?.valid) return;
		const doc = this.doc;
		let i = this.rowOf(this.selected);
		if (i < 0) i = 0;
		const id = this.rows[i];
		const page = Math.max(1, Math.floor(this.el.clientHeight / ROW_H) - 1);
		const go = (j) => {
			j = Math.max(0, Math.min(this.rows.length - 1, j));
			this.selectId(this.rows[j], "keyboard");
		};
		const actions = {
			ArrowDown: () => go(i + 1),
			ArrowUp: () => go(i - 1),
			PageDown: () => go(i + page),
			PageUp: () => go(i - page),
			Home: () => go(0),
			End: () => go(this.rows.length - 1),
			ArrowRight: () => {
				if (doc.isContainer(id) && doc.count(id)) {
					if (!this.shown(id)) this.toggle(id, true);
					else go(i + 1);
				}
			},
			ArrowLeft: () => {
				if (this.shown(id)) this.toggle(id, false);
				else if (id !== this.rootId) {
					const p = doc.parent(id);
					if (p >= 0) this.selectId(p, "keyboard");
				}
			},
			" ": () => this.toggle(id),
			Enter: () => this.h.onAction("edit", id),
			F2: () => this.h.onAction("edit", id),
			Delete: () => this.h.onAction("delete", id),
			"*": () => this.openAll(id),
			a: () => this.h.onAction("add", id),
			d: () => this.h.onAction("duplicate", id),
			f: () => this.h.onAction("focus", id),
			t: () => this.h.onAction("table", id),
			c: () => this.h.onAction("copy-value", id),
			p: () => this.h.onAction("copy-path", id),
		};
		const run = actions[e.key] ?? actions[e.key.toLowerCase?.()];
		if (!run || (e.shiftKey && e.key.length === 1 && e.key !== "*")) return;
		e.preventDefault();
		run();
	}

	hoverImage(e) {
		const a = e.target.closest?.("[data-img]");
		if (!a) return;
		const box = this.el.getBoundingClientRect();
		const r = a.getBoundingClientRect();
		this.preview.src = a.dataset.img;
		this.preview.style.top = `${r.bottom - box.top + this.el.scrollTop + 4}px`;
		this.preview.style.left = `${Math.max(8, r.left - box.left)}px`;
		this.preview.hidden = false;
		this.preview.onerror = () => (this.preview.hidden = true);
	}
}
