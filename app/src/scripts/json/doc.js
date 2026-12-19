// A parsed text, for the views: the text plus the worker's nodes (see core.js),
// with the questions the views ask of it. Keys, child lists and key lookups
// are worked out when first asked for and kept.
//
// A path is an array of keys (strings) and indexes (numbers) from the top.
// pathKey() turns one into a string, to remember a node across edits.
import { ARR, BOOL, NULL, NUM, OBJ, STR, childIds } from "./core.js";

export { ARR, BOOL, NULL, NUM, OBJ, STR };

export class Doc {
	constructor(text, r) {
		this.text = text;
		this.r = r;
		this.n = r.n;
		this.empty = r.empty;
		this.error = r.error;
		this.warnings = r.warnings;
		/** Size in bytes, from the worker; worked out on first use otherwise. */
		this.bytes = r.bytes;
		this._keys = new Map();
		this._kids = new Map();
		this._keyMaps = new Map();
	}

	get valid() {
		return !this.error && !this.empty;
	}

	type(id) {
		return this.r.type[id];
	}

	isContainer(id) {
		const t = this.r.type[id];
		return t === OBJ || t === ARR;
	}

	count(id) {
		return this.r.count[id];
	}

	parent(id) {
		return this.r.parent[id];
	}

	index(id) {
		return this.r.idx[id];
	}

	start(id) {
		return this.r.start[id];
	}

	end(id) {
		return this.r.end[id];
	}

	/** Where the node starts in the text, counting its key. */
	outerStart(id) {
		const k = this.r.ks[id];
		return k >= 0 ? k : this.r.start[id];
	}

	hasKey(id) {
		return this.r.ks[id] >= 0;
	}

	/** The node's key, without quotes; null for list items and the top. */
	key(id) {
		if (this.r.ks[id] < 0) return null;
		let k = this._keys.get(id);
		if (k === undefined) {
			const raw = this.text.slice(this.r.ks[id] + 1, this.r.ke[id] - 1);
			k = raw.indexOf("\\") === -1 ? raw : JSON.parse(this.text.slice(this.r.ks[id], this.r.ke[id]));
			this._keys.set(id, k);
		}
		return k;
	}

	keyRaw(id) {
		return this.text.slice(this.r.ks[id], this.r.ke[id]);
	}

	/** The value as written in the text. */
	raw(id) {
		return this.text.slice(this.r.start[id], this.r.end[id]);
	}

	/** A string's content, decoded. */
	str(id) {
		const raw = this.raw(id);
		const inner = raw.slice(1, -1);
		return inner.indexOf("\\") === -1 ? inner : JSON.parse(raw);
	}

	/** The value as JavaScript, for primitives (numbers stay text, to keep every digit). */
	value(id) {
		switch (this.r.type[id]) {
			case STR:
				return this.str(id);
			case NUM:
				return this.raw(id);
			case BOOL:
				return this.text.charCodeAt(this.r.start[id]) === 116;
			case NULL:
				return null;
			default:
				return undefined;
		}
	}

	kids(id) {
		let k = this._kids.get(id);
		if (!k) {
			k = childIds(this.r, id);
			this._kids.set(id, k);
		}
		return k;
	}

	/** An object's child with this key (the last, if the key is repeated), or -1. */
	child(id, key) {
		if (this.r.type[id] === ARR) {
			const k = this.kids(id);
			return typeof key === "number" && key >= 0 && key < k.length ? k[key] : -1;
		}
		if (this.r.type[id] !== OBJ) return -1;
		let map = this._keyMaps.get(id);
		if (!map) {
			map = new Map();
			for (const c of this.kids(id)) map.set(this.key(c), c);
			this._keyMaps.set(id, map);
		}
		return map.get(String(key)) ?? -1;
	}

	/** The node at a path, or -1. */
	find(path) {
		if (!this.valid) return -1;
		let id = 0;
		for (const seg of path) {
			id = this.child(id, seg);
			if (id < 0) return -1;
		}
		return id;
	}

	pathOf(id) {
		const path = [];
		for (let c = id; c > 0; c = this.r.parent[c]) {
			path.push(this.r.ks[c] >= 0 ? this.key(c) : this.r.idx[c]);
		}
		return path.reverse();
	}

	/** The deepest node at a place in the text. */
	nodeAt(offset) {
		if (!this.valid) return -1;
		let lo = 0;
		let hi = this.n - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (this.outerStart(mid) <= offset) lo = mid;
			else hi = mid - 1;
		}
		let id = lo;
		while (id > 0 && this.r.end[id] < offset) id = this.r.parent[id];
		return id;
	}

	/** How deep a node is (the top is 0). */
	depth(id) {
		let d = 0;
		for (let c = id; c > 0; c = this.r.parent[c]) d++;
		return d;
	}

	/** Whether a node sits inside another (or is it). */
	within(id, ancestor) {
		for (let c = id; c >= 0; c = this.r.parent[c]) if (c === ancestor) return true;
		return false;
	}
}

export function pathKey(path) {
	let s = "$";
	for (const seg of path) s += typeof seg === "number" ? `\u0000#${seg}` : `\u0000.${seg}`;
	return s;
}

export function childPathKey(parentKey, seg) {
	return parentKey + (typeof seg === "number" ? `\u0000#${seg}` : `\u0000.${seg}`);
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** A path written for JavaScript, JSONPath, jq or as a JSON Pointer. */
export function formatPath(path, style = "js") {
	if (style === "pointer") return path.length ? path.map((s) => `/${String(s).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("") : "";
	let out = style === "jsonpath" ? "$" : "";
	for (const seg of path) {
		if (typeof seg === "number") out += `[${seg}]`;
		else if (IDENT.test(seg)) out += style === "js" && out === "" ? seg : `.${seg}`;
		else if (style === "jq") out += `.${JSON.stringify(seg)}`;
		else if (style === "jsonpath") out += `['${seg.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}']`;
		else out += `[${JSON.stringify(seg)}]`;
	}
	if (style === "jq") return out === "" ? "." : out.startsWith(".") ? out : `.${out}`;
	if (style === "js" && out === "") return "(top)";
	return out;
}
