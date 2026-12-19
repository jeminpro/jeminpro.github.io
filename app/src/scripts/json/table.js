// The table view: a list (or an object) shown as rows, one column per key.
//
//   - Rows are the children of the node at `path`; the first column is their
//     index (lists) or key (objects) and stays in view when scrolling sideways.
//   - Every key any row has becomes a column. Rows that aren't objects show in
//     a "value" column. "Flatten" turns nested objects into address.city columns.
//   - Nested lists and objects show as chips; a click opens them as a table.
//   - Only the rows on screen are drawn.
// Column order, hidden columns, widths, sorting and Flatten are kept per path.
import { ARR, BOOL, NULL, NUM, OBJ, pathKey, STR } from "./doc.js";
import { showMenu } from "./ui.js";

const ROW_H = 32;
const OVERSCAN = 10;
const LABEL = "\u0000label";
const VALUE = "\u0000value";
const MAX_COLUMNS = 400;
const MAX_SETTINGS = 30;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The largest list in the document (the likeliest table), else the top. */
export function defaultTablePath(doc) {
	if (!doc?.valid) return [];
	let best = -1;
	let bestCount = 1;
	const { type, count } = doc.r;
	for (let id = 0; id < doc.n; id++) {
		if (type[id] === ARR && count[id] > bestCount) {
			best = id;
			bestCount = count[id];
		}
	}
	return best >= 0 ? doc.pathOf(best) : [];
}

export class TableView {
	/**
	 * @param {HTMLElement} el  the scrolling box
	 * @param {{ crumbs: HTMLElement, count: HTMLElement, flatten: HTMLButtonElement, columns: HTMLButtonElement }} parts
	 * @param {{ onSelect(id: number): void, onState(): void }} handlers
	 */
	constructor(el, parts, handlers) {
		this.el = el;
		this.parts = parts;
		this.h = handlers;
		this.doc = null;
		this.path = null;
		this.settings = new Map();
		this.model = null;
		this.selectedRow = -1;
		this.drawn = new Map();

		el.setAttribute("role", "table");
		el.tabIndex = 0;
		this.head = document.createElement("div");
		this.head.className = "jv-thead";
		this.head.setAttribute("role", "rowgroup");
		this.body = document.createElement("div");
		this.body.className = "jv-tbody";
		this.body.setAttribute("role", "rowgroup");
		this.message = document.createElement("p");
		this.message.className = "jv-table-message";
		this.message.hidden = true;
		el.append(this.head, this.body, this.message);

		let frame = 0;
		el.addEventListener("scroll", () => {
			if (!frame) frame = requestAnimationFrame(() => ((frame = 0), this.draw()));
		});
		new ResizeObserver(() => this.draw()).observe(el);
		this.body.addEventListener("click", (e) => this.onClick(e));
		el.addEventListener("keydown", (e) => this.onKey(e));

		parts.flatten.addEventListener("click", () => {
			const s = this.current();
			s.flatten = !s.flatten;
			this.rebuild();
		});
		parts.columns.addEventListener("click", () => this.columnsMenu());
	}

	// ---------- State ----------

	getState() {
		return { path: this.path, settings: [...this.settings].slice(-MAX_SETTINGS) };
	}

	setState(s) {
		if (!s) return;
		this.path = s.path ?? null;
		this.settings = new Map(s.settings ?? []);
	}

	current() {
		const key = pathKey(this.path ?? []);
		let s = this.settings.get(key);
		if (!s) {
			s = { order: [], hidden: [], widths: {}, flatten: false, sort: null };
			this.settings.set(key, s);
			if (this.settings.size > MAX_SETTINGS) this.settings.delete(this.settings.keys().next().value);
		}
		return s;
	}

	setDoc(doc) {
		this.doc = doc;
		this.rebuild(false);
	}

	setPath(path) {
		this.path = path;
		this.el.scrollTop = 0;
		this.el.scrollLeft = 0;
		this.selectedRow = -1;
		this.rebuild();
	}

	rebuild(notify = true) {
		this.model = this.doc?.valid ? this.buildModel() : null;
		this.drawHead();
		this.draw(true);
		this.drawCrumbs();
		if (notify) this.h.onState();
	}

	// ---------- Model ----------

	buildModel() {
		const doc = this.doc;
		if (this.path === null) this.path = defaultTablePath(doc);
		let root = doc.find(this.path);
		if (root < 0) {
			this.path = defaultTablePath(doc);
			root = doc.find(this.path);
		}
		const s = this.current();
		if (!doc.isContainer(root)) return { root, rows: [], cols: [], single: true };

		const rows = doc.kids(root);
		const found = new Map();
		let needsValue = false;
		const addCol = (segs) => {
			const id = JSON.stringify(segs);
			if (!found.has(id) && found.size < MAX_COLUMNS) found.set(id, { id, segs, label: segs.join(".") });
		};
		const collect = (obj, prefix) => {
			for (const c of doc.kids(obj)) {
				const segs = [...prefix, doc.key(c)];
				if (s.flatten && doc.type(c) === OBJ && doc.count(c) > 0) collect(c, segs);
				else addCol(segs);
			}
		};
		for (const r of rows) {
			if (doc.type(r) === OBJ) collect(r, []);
			else needsValue = true;
		}

		const all = new Map();
		all.set(LABEL, { id: LABEL, label: doc.type(root) === OBJ ? "key" : "#", label0: true });
		for (const [id, col] of found) all.set(id, col);
		if (needsValue || found.size === 0) all.set(VALUE, { id: VALUE, label: "value", value: true });

		// Saved order first, then new columns in the order they were found.
		const order = [LABEL, ...s.order.filter((id) => all.has(id) && id !== LABEL)];
		for (const id of all.keys()) if (!order.includes(id)) order.push(id);
		s.order = order.filter((id) => id !== LABEL);
		const hidden = new Set(s.hidden);
		const cols = order.filter((id) => id === LABEL || !hidden.has(id)).map((id) => all.get(id));
		for (const col of cols) col.width = s.widths[col.id] ?? this.guessWidth(col, rows);

		let order2 = Array.from(rows.keys());
		if (s.sort && all.has(s.sort.col)) order2 = this.sorted(rows, all.get(s.sort.col), s.sort.dir);
		return { root, rows, cols, all, order: order2, isObj: doc.type(root) === OBJ };
	}

	cell(rowId, col) {
		const doc = this.doc;
		if (col.label0) return rowId;
		if (col.value) return doc.type(rowId) === OBJ ? -1 : rowId;
		if (doc.type(rowId) !== OBJ) return -1;
		let id = rowId;
		for (const seg of col.segs) {
			id = doc.child(id, seg);
			if (id < 0) return -1;
		}
		return id;
	}

	text(id, col, rowId) {
		const doc = this.doc;
		if (col.label0) return doc.hasKey(rowId) ? doc.key(rowId) : String(doc.index(rowId));
		if (id < 0) return "";
		const t = doc.type(id);
		if (t === STR) return doc.str(id);
		if (t === OBJ) return `{${doc.count(id)}}`;
		if (t === ARR) return `[${doc.count(id)}]`;
		return doc.raw(id);
	}

	guessWidth(col, rows) {
		let longest = col.label.length + 2;
		const n = Math.min(rows.length, 60);
		for (let i = 0; i < n; i++) longest = Math.max(longest, Math.min(this.text(this.cell(rows[i], col), col, rows[i]).length, 40));
		if (col.label0) return Math.max(52, Math.min(220, longest * 8 + 24));
		return Math.max(84, Math.min(320, longest * 7.6 + 28));
	}

	sorted(rows, col, dir) {
		const doc = this.doc;
		const keys = Array.from(rows, (r) => {
			if (col.label0) return doc.hasKey(r) ? [1, doc.key(r)] : [0, doc.index(r)];
			const id = this.cell(r, col);
			if (id < 0) return [9, 0];
			switch (doc.type(id)) {
				case NUM:
					return [0, Number(doc.raw(id))];
				case STR:
					return [1, doc.str(id)];
				case BOOL:
					return [2, doc.raw(id) === "true" ? 1 : 0];
				case NULL:
					return [4, 0];
				default:
					return [3, doc.count(id)];
			}
		});
		const idx = Array.from(rows.keys());
		const sign = dir === "desc" ? -1 : 1;
		idx.sort((a, b) => {
			const ka = keys[a];
			const kb = keys[b];
			// Missing values stay at the bottom either way.
			if (ka[0] === 9 || kb[0] === 9) return ka[0] === kb[0] ? a - b : ka[0] === 9 ? 1 : -1;
			if (ka[0] !== kb[0]) return (ka[0] - kb[0]) * sign;
			const c = ka[0] === 1 ? collator.compare(ka[1], kb[1]) : ka[1] - kb[1];
			return c * sign || a - b;
		});
		return idx;
	}

	// ---------- Drawing ----------

	template() {
		return this.model.cols.map((c) => `${Math.round(c.width)}px`).join(" ");
	}

	drawHead() {
		const m = this.model;
		this.head.replaceChildren();
		this.body.replaceChildren();
		this.drawn.clear();
		const s = this.doc?.valid ? this.current() : null;
		this.parts.flatten.setAttribute("aria-pressed", s?.flatten ? "true" : "false");
		this.parts.flatten.disabled = !m || m.single;
		this.parts.columns.disabled = !m || m.single;

		if (!m || m.single) {
			this.message.hidden = false;
			this.message.textContent = !this.doc?.valid
				? this.doc?.empty
					? "Nothing to show yet."
					: "Fix the error in the text to see the table."
				: "This is a single value. A table needs a list or an object: pick one in the tree and choose View as table.";
			this.parts.count.textContent = "";
			this.head.hidden = true;
			this.body.style.height = "0px";
			return;
		}
		this.message.hidden = m.rows.length > 0;
		this.message.textContent = "This one is empty.";
		this.head.hidden = false;

		const tpl = this.template();
		const total = m.cols.reduce((a, c) => a + c.width, 0);
		this.head.style.gridTemplateColumns = tpl;
		this.head.style.width = `${total}px`;
		this.body.style.width = `${total}px`;
		this.body.style.height = `${m.rows.length * ROW_H}px`;
		this.el.setAttribute("aria-rowcount", String(m.rows.length + 1));
		this.parts.count.textContent = `${m.rows.length.toLocaleString()} ${m.rows.length === 1 ? "row" : "rows"} × ${(m.cols.length - 1).toLocaleString()} ${m.cols.length === 2 ? "column" : "columns"}`;

		const row = document.createElement("div");
		row.className = "jv-th-row";
		row.setAttribute("role", "row");
		row.style.display = "contents";
		m.cols.forEach((col, ci) => {
			const th = document.createElement("div");
			th.className = `jv-th${col.label0 ? " jv-sticky" : ""}`;
			th.setAttribute("role", "columnheader");
			const sort = s.sort?.col === col.id ? s.sort.dir : null;
			th.setAttribute("aria-sort", sort === "asc" ? "ascending" : sort === "desc" ? "descending" : "none");
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "jv-th-btn";
			btn.title = `Sort by ${col.label}`;
			const label = document.createElement("span");
			label.textContent = col.label;
			btn.append(label);
			if (sort) {
				const arrow = document.createElement("span");
				arrow.className = "jv-sort";
				arrow.textContent = sort === "asc" ? "▲" : "▼";
				btn.append(arrow);
			}
			btn.addEventListener("click", () => this.sortBy(col.id));
			th.append(btn);
			if (!col.label0) {
				th.draggable = true;
				th.addEventListener("dragstart", (e) => {
					e.dataTransfer.setData("text/x-jv-col", col.id);
					e.dataTransfer.effectAllowed = "move";
				});
				th.addEventListener("dragover", (e) => {
					if (e.dataTransfer.types.includes("text/x-jv-col")) {
						e.preventDefault();
						th.classList.add("is-drop");
					}
				});
				th.addEventListener("dragleave", () => th.classList.remove("is-drop"));
				th.addEventListener("drop", (e) => {
					e.preventDefault();
					th.classList.remove("is-drop");
					this.moveColumn(e.dataTransfer.getData("text/x-jv-col"), col.id);
				});
			}
			const grip = document.createElement("span");
			grip.className = "jv-th-grip";
			grip.setAttribute("aria-hidden", "true");
			grip.addEventListener("pointerdown", (e) => this.resize(e, ci));
			grip.addEventListener("dblclick", () => {
				delete s.widths[col.id];
				this.rebuild();
			});
			th.append(grip);
			row.append(th);
		});
		this.head.append(row);
	}

	draw(force = false) {
		const m = this.model;
		if (!m || m.single) return;
		if (force) {
			for (const node of this.drawn.values()) node.remove();
			this.drawn.clear();
		}
		const headH = this.head.offsetHeight;
		const top = Math.max(0, this.el.scrollTop - headH);
		const h = this.el.clientHeight || 600;
		const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
		const last = Math.min(m.rows.length - 1, Math.ceil((top + h) / ROW_H) + OVERSCAN);
		for (const [i, node] of this.drawn) {
			if (i < first || i > last) {
				node.remove();
				this.drawn.delete(i);
			}
		}
		const tpl = this.template();
		const frag = document.createDocumentFragment();
		for (let i = first; i <= last; i++) {
			if (this.drawn.has(i)) continue;
			const node = this.row(i, tpl);
			this.drawn.set(i, node);
			frag.append(node);
		}
		this.body.append(frag);
	}

	row(i, tpl) {
		const m = this.model;
		const doc = this.doc;
		const ri = m.order[i];
		const rowId = m.rows[ri];
		const tr = document.createElement("div");
		tr.className = `jv-tr${ri === this.selectedRow ? " is-selected" : ""}`;
		tr.setAttribute("role", "row");
		tr.setAttribute("aria-rowindex", String(i + 2));
		tr.dataset.r = ri;
		tr.style.top = `${i * ROW_H}px`;
		tr.style.gridTemplateColumns = tpl;

		for (const col of m.cols) {
			const td = document.createElement("div");
			td.setAttribute("role", col.label0 ? "rowheader" : "cell");
			if (col.label0) {
				td.className = "jv-td jv-sticky jv-td-label";
				td.textContent = this.text(rowId, col, rowId);
				tr.append(td);
				continue;
			}
			const id = this.cell(rowId, col);
			td.className = "jv-td";
			if (id < 0) {
				td.classList.add("jv-missing");
				td.textContent = "—";
				td.title = "Not in this row";
			} else {
				td.dataset.n = id;
				const t = doc.type(id);
				if (t === OBJ || t === ARR) {
					const n = doc.count(id);
					if (n === 0) {
						td.classList.add("jv-faint");
						td.textContent = t === OBJ ? "{}" : "[]";
					} else {
						const chip = document.createElement("button");
						chip.type = "button";
						chip.className = `jv-chip jv-chip-${t === OBJ ? "o" : "a"}`;
						chip.dataset.open = id;
						chip.textContent = t === OBJ ? `{${n}}` : `[${n}]`;
						chip.title = `Open these ${n.toLocaleString()} ${t === OBJ ? "keys" : "items"} as a table`;
						td.append(chip);
					}
				} else if (t === STR) {
					const s = doc.str(id);
					if (s === "") {
						td.classList.add("jv-faint");
						td.textContent = '""';
						td.title = "Empty text";
					} else {
						td.textContent = s.length > 300 ? `${s.slice(0, 300)}…` : s;
						if (s.length > 24) td.title = s.slice(0, 1000);
					}
				} else {
					td.classList.add(t === NUM ? "jv-v-num" : t === BOOL ? "jv-v-bool" : "jv-v-null");
					td.textContent = doc.raw(id);
				}
			}
			tr.append(td);
		}
		return tr;
	}

	drawCrumbs() {
		const box = this.parts.crumbs;
		box.replaceChildren();
		if (!this.doc?.valid) return;
		const path = this.path ?? [];
		const mk = (label, upTo, here) => {
			if (here) {
				const span = document.createElement("span");
				span.className = "jv-crumb-here";
				span.textContent = label;
				return span;
			}
			const b = document.createElement("button");
			b.type = "button";
			b.textContent = label;
			b.addEventListener("click", () => this.setPath(path.slice(0, upTo)));
			return b;
		};
		box.append(mk("top", 0, path.length === 0));
		path.forEach((seg, i) => {
			const sep = document.createElement("span");
			sep.className = "jv-crumb-sep";
			sep.textContent = "›";
			box.append(sep, mk(typeof seg === "number" ? `[${seg}]` : seg, i + 1, i === path.length - 1));
		});
	}

	// ---------- Actions ----------

	sortBy(colId) {
		const s = this.current();
		if (s.sort?.col !== colId) s.sort = { col: colId, dir: "asc" };
		else if (s.sort.dir === "asc") s.sort.dir = "desc";
		else s.sort = null;
		this.rebuild();
	}

	moveColumn(from, to) {
		if (!from || from === to) return;
		const s = this.current();
		const order = s.order.filter((id) => id !== from);
		const at = order.indexOf(to);
		order.splice(at < 0 ? order.length : at, 0, from);
		s.order = order;
		this.rebuild();
	}

	resize(e, ci) {
		e.preventDefault();
		e.stopPropagation();
		const col = this.model.cols[ci];
		const s = this.current();
		const startX = e.clientX;
		const startW = col.width;
		const grip = e.currentTarget;
		grip.setPointerCapture(e.pointerId);
		const move = (ev) => {
			col.width = Math.max(44, startW + ev.clientX - startX);
			s.widths[col.id] = col.width;
			const tpl = this.template();
			const total = this.model.cols.reduce((a, c) => a + c.width, 0);
			this.head.style.gridTemplateColumns = tpl;
			this.head.style.width = `${total}px`;
			this.body.style.width = `${total}px`;
			for (const node of this.drawn.values()) node.style.gridTemplateColumns = tpl;
		};
		const up = () => {
			grip.removeEventListener("pointermove", move);
			grip.removeEventListener("pointerup", up);
			grip.removeEventListener("pointercancel", up);
			this.h.onState();
		};
		grip.addEventListener("pointermove", move);
		grip.addEventListener("pointerup", up);
		grip.addEventListener("pointercancel", up);
	}

	columnsMenu() {
		const m = this.model;
		if (!m || m.single) return;
		const s = this.current();
		const hidden = new Set(s.hidden);
		const list = document.createElement("div");
		list.className = "jv-col-list";
		const order = s.order.filter((id) => m.all.has(id));
		order.forEach((id, i) => {
			const col = m.all.get(id);
			const line = document.createElement("div");
			line.className = "jv-col-line";
			const label = document.createElement("label");
			const box = document.createElement("input");
			box.type = "checkbox";
			box.checked = !hidden.has(id);
			box.addEventListener("change", () => {
				s.hidden = box.checked ? s.hidden.filter((h) => h !== id) : [...s.hidden, id];
				this.rebuild();
			});
			const name = document.createElement("span");
			name.textContent = col.label;
			label.append(box, name);
			line.append(label);
			for (const [arrow, delta, what] of [
				["↑", -1, "Move up"],
				["↓", 1, "Move down"],
			]) {
				const b = document.createElement("button");
				b.type = "button";
				b.className = "jv-col-move";
				b.textContent = arrow;
				b.setAttribute("aria-label", `${what}: ${col.label}`);
				b.disabled = i + delta < 0 || i + delta >= order.length;
				b.addEventListener("click", () => {
					const o = [...s.order];
					const a = o.indexOf(id);
					const bIdx = o.indexOf(order[i + delta]);
					[o[a], o[bIdx]] = [o[bIdx], o[a]];
					s.order = o;
					this.rebuild();
					this.columnsMenu();
				});
				line.append(b);
			}
			list.append(line);
		});
		showMenu(
			[
				list,
				"-",
				{
					label: "Show all columns",
					run: () => {
						s.hidden = [];
						this.rebuild();
					},
				},
				{
					label: "Reset order and widths",
					run: () => {
						s.order = [];
						s.widths = {};
						s.hidden = [];
						s.sort = null;
						this.rebuild();
					},
				},
			],
			{ anchor: this.parts.columns, label: "Columns", className: "jv-menu-columns", host: this.el.closest("[data-jv]") ?? document.body },
		);
	}

	onClick(e) {
		const chip = e.target.closest("[data-open]");
		if (chip) {
			this.setPath(this.doc.pathOf(Number(chip.dataset.open)));
			return;
		}
		const tr = e.target.closest(".jv-tr");
		if (!tr) return;
		this.selectRow(Number(tr.dataset.r));
		const td = e.target.closest("[data-n]");
		this.h.onSelect(td ? Number(td.dataset.n) : this.model.rows[Number(tr.dataset.r)]);
	}

	selectRow(ri) {
		this.selectedRow = ri;
		for (const node of this.drawn.values()) node.classList.toggle("is-selected", Number(node.dataset.r) === ri);
	}

	/** Point at a node from elsewhere (the tree or the text): select its row if it's in this table. */
	reveal(id) {
		const m = this.model;
		if (!m || m.single || id < 0) return;
		let r = id;
		while (r >= 0 && this.doc.parent(r) !== m.root) r = this.doc.parent(r);
		if (r < 0) return;
		const ri = this.doc.index(r);
		this.selectRow(ri);
		const i = m.order.indexOf(ri);
		const top = i * ROW_H;
		const headH = this.head.offsetHeight;
		const h = this.el.clientHeight - headH;
		if (top < this.el.scrollTop || top + ROW_H > this.el.scrollTop + h) this.el.scrollTop = Math.max(0, top - h / 2);
	}

	onKey(e) {
		const m = this.model;
		if (!m || m.single || e.ctrlKey || e.metaKey || e.altKey) return;
		const i = Math.max(0, m.order.indexOf(this.selectedRow));
		let j = null;
		if (e.key === "ArrowDown") j = i + 1;
		else if (e.key === "ArrowUp") j = i - 1;
		else if (e.key === "PageDown") j = i + Math.floor(this.el.clientHeight / ROW_H) - 1;
		else if (e.key === "PageUp") j = i - Math.floor(this.el.clientHeight / ROW_H) + 1;
		else if (e.key === "Home") j = 0;
		else if (e.key === "End") j = m.rows.length - 1;
		else if (e.key === "Backspace" && this.path?.length) {
			e.preventDefault();
			this.setPath(this.path.slice(0, -1));
			return;
		}
		if (j === null) return;
		e.preventDefault();
		j = Math.max(0, Math.min(m.rows.length - 1, j));
		const ri = m.order[j];
		this.selectRow(ri);
		const top = j * ROW_H;
		const h = this.el.clientHeight - this.head.offsetHeight;
		if (top < this.el.scrollTop) this.el.scrollTop = top;
		else if (top + ROW_H > this.el.scrollTop + h) this.el.scrollTop = top + ROW_H - h;
		this.h.onSelect(m.rows[ri]);
	}
}
