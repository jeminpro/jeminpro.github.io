// Changes made from the tree, written as edits to the text. The text stays the
// one source of truth: an edit here goes through the editor, so Ctrl+Z undoes
// it, and the rest of the text keeps its layout.
//
// Each function returns { changes, path }: the editor changes, and the path of
// the node to select once the text has been read again.
import { detectIndent, parse, print } from "./core.js";
import { ARR, OBJ } from "./doc.js";

function lineIndent(text, offset) {
	const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
	const m = /^[ \t]*/.exec(text.slice(lineStart, Math.min(offset, lineStart + 200)));
	return m ? m[0] : "";
}

/** What goes between two items of this container: ",\n    ", ", " or ",". */
function separator(doc, p) {
	const kids = doc.kids(p);
	const text = doc.text;
	if (kids.length >= 2) return text.slice(doc.end(kids[0]), doc.outerStart(kids[1]));
	const before = text.slice(doc.start(p) + 1, doc.outerStart(kids[0]));
	if (before.includes("\n")) return `,\n${lineIndent(text, doc.outerStart(kids[0]))}`;
	return detectIndent(text) === "" ? "," : ", ";
}

function colon(doc) {
	return detectIndent(doc.text) === "" ? ":" : ": ";
}

/** Change a node's key and/or value. raw is the new value as JSON text, or null to keep it. */
export function setNode(doc, id, { key = null, raw = null }) {
	const changes = [];
	if (key !== null && doc.hasKey(id) && key !== doc.key(id)) {
		changes.push({ from: doc.r.ks[id], to: doc.r.ke[id], insert: JSON.stringify(key) });
	}
	if (raw !== null && raw !== doc.raw(id)) changes.push({ from: doc.start(id), to: doc.end(id), insert: raw });
	const path = doc.pathOf(id);
	if (key !== null && doc.hasKey(id)) path[path.length - 1] = key;
	return { changes, path };
}

export function remove(doc, id) {
	const p = doc.parent(id);
	if (p < 0) return null;
	const kids = doc.kids(p);
	const i = doc.index(id);
	let change;
	if (kids.length === 1) change = { from: doc.start(p) + 1, to: doc.end(p) - 1, insert: "" };
	else if (i > 0) change = { from: doc.end(kids[i - 1]), to: doc.end(id), insert: "" };
	else change = { from: doc.outerStart(id), to: doc.outerStart(kids[1]), insert: "" };

	// Select what takes its place: the next item, else the one before, else the container.
	const parentPath = doc.pathOf(p);
	let path = parentPath;
	if (kids.length > 1) {
		const neighbour = i < kids.length - 1 ? kids[i + 1] : kids[i - 1];
		path = doc.type(p) === ARR ? [...parentPath, i < kids.length - 1 ? i : i - 1] : [...parentPath, doc.key(neighbour)];
	}
	return { changes: [change], path };
}

export function freeKey(doc, p, base) {
	if (doc.child(p, base) < 0) return base;
	for (let n = 2; ; n++) {
		const k = `${base} ${n}`;
		if (doc.child(p, k) < 0) return k;
	}
}

export function duplicate(doc, id) {
	const p = doc.parent(id);
	if (p < 0) return null;
	const text = doc.text;
	let item = text.slice(doc.outerStart(id), doc.end(id));
	const parentPath = doc.pathOf(p);
	let path;
	if (doc.type(p) === OBJ) {
		const key = freeKey(doc, p, `${doc.key(id)} copy`);
		item = JSON.stringify(key) + text.slice(doc.r.ke[id], doc.end(id));
		path = [...parentPath, key];
	} else {
		path = [...parentPath, doc.index(id) + 1];
	}
	return { changes: [{ from: doc.end(id), insert: separator(doc, p) + item }], path };
}

/** Add an item at the end of a container. key is ignored for arrays. */
export function add(doc, p, key, raw) {
	const text = doc.text;
	const isObj = doc.type(p) === OBJ;
	const item = isObj ? `${JSON.stringify(key)}${colon(doc)}${raw}` : raw;
	const parentPath = doc.pathOf(p);
	const path = [...parentPath, isObj ? key : doc.count(p)];
	if (doc.count(p) > 0) {
		const kids = doc.kids(p);
		return { changes: [{ from: doc.end(kids[kids.length - 1]), insert: separator(doc, p) + item }], path };
	}
	const unit = detectIndent(text);
	const inner = unit === "" ? item : `\n${lineIndent(text, doc.start(p))}${unit}${item}\n${lineIndent(text, doc.start(p))}`;
	return { changes: [{ from: doc.start(p) + 1, to: doc.end(p) - 1, insert: inner }], path };
}

/** Replace a string that holds JSON with that JSON. */
export function expandString(doc, id) {
	const inner = doc.str(id);
	const r = parse(inner);
	if (r.error || r.empty) return null;
	const unit = detectIndent(doc.text);
	const printed = print(inner, r, 0, { indent: unit, base: unit === "" ? "" : lineIndent(doc.text, doc.outerStart(id)) });
	return { changes: [{ from: doc.start(id), to: doc.end(id), insert: printed }], path: doc.pathOf(id) };
}

/** A value of a type, as JSON text: the box's text for strings and numbers. */
export function rawFor(type, input) {
	switch (type) {
		case "string":
			return JSON.stringify(input);
		case "number": {
			const t = String(input).trim();
			if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(t)) return null;
			return t;
		}
		case "true":
			return "true";
		case "false":
			return "false";
		case "null":
			return "null";
		case "object":
			return "{}";
		case "array":
			return "[]";
		default:
			return null;
	}
}
