// The JSON core, shared by the page and the parse worker.
//
// parse(text) reads JSON into flat typed arrays rather than JS objects:
//   - every value keeps its place in the text (start/end, and its key's place),
//     so the tree can point at the text and edits can go back into it;
//   - numbers and strings are never converted, so 12345678901234567890 keeps
//     every digit and a formatted file says exactly what the original said;
//   - errors say where and what in plain words, the same in every browser;
//   - duplicate keys are reported (JSON.parse keeps the last without a word).
// Nodes are numbered in the order they appear (parents before children), so
// their start offsets only go up: nodeAt() can binary-search them.
//
// print() writes a parsed value back out: formatted, minified or with sorted keys.

export const NULL = 0;
export const BOOL = 1;
export const NUM = 2;
export const STR = 3;
export const ARR = 4;
export const OBJ = 5;

export const TYPE_NAMES = ["null", "boolean", "number", "string", "array", "object"];

// Containers on the stack, waiting for…
const AFTER_OPEN = 0; // the first element or the closing bracket
const AFTER_VALUE = 1; // a comma or the closing bracket
const AFTER_COMMA = 2; // the next element

const MAX_WARNINGS = 200;

class ParseError {
	constructor(from, to, message) {
		this.from = from;
		this.to = to;
		this.message = message;
	}
}

/** Line and column (both from 1) of an offset. */
export function lineCol(text, offset) {
	let line = 1;
	let lineStart = 0;
	for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) {
		line++;
		lineStart = i + 1;
	}
	return { line, col: offset - lineStart + 1 };
}

const isDigit = (c) => c >= 48 && c <= 57;
const isWordChar = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const ESCAPES = new Set([34, 92, 47, 98, 102, 110, 114, 116]); // " \ / b f n r t
const HEX = /^[0-9a-fA-F]{4}$/;

/**
 * @returns {{
 *   n: number, empty: boolean,
 *   type: Uint8Array, start: Int32Array, end: Int32Array, ks: Int32Array, ke: Int32Array,
 *   parent: Int32Array, first: Int32Array, next: Int32Array, count: Int32Array, idx: Int32Array,
 *   error: null | { from: number, to: number, message: string, line: number, col: number },
 *   warnings: { from: number, to: number, message: string }[],
 * }}
 */
export function parse(text) {
	const len = text.length;
	let cap = Math.max(64, Math.min(len >> 3, 1 << 22));
	let type = new Uint8Array(cap);
	let start = new Int32Array(cap);
	let end = new Int32Array(cap);
	let ks = new Int32Array(cap);
	let ke = new Int32Array(cap);
	let parent = new Int32Array(cap);
	let first = new Int32Array(cap);
	let next = new Int32Array(cap);
	let last = new Int32Array(cap);
	let count = new Int32Array(cap);
	let idx = new Int32Array(cap);
	let n = 0;
	const warnings = [];

	function grow() {
		cap *= 2;
		const bigger = (a) => {
			const b = new a.constructor(cap);
			b.set(a);
			return b;
		};
		type = bigger(type);
		start = bigger(start);
		end = bigger(end);
		ks = bigger(ks);
		ke = bigger(ke);
		parent = bigger(parent);
		first = bigger(first);
		next = bigger(next);
		last = bigger(last);
		count = bigger(count);
		idx = bigger(idx);
	}

	function add(t, s, p, k0, k1) {
		if (n === cap) grow();
		const id = n++;
		type[id] = t;
		start[id] = s;
		end[id] = s;
		ks[id] = k0;
		ke[id] = k1;
		parent[id] = p;
		first[id] = -1;
		next[id] = -1;
		last[id] = -1;
		count[id] = 0;
		if (p >= 0) {
			const l = last[p];
			if (l < 0) first[p] = id;
			else next[l] = id;
			last[p] = id;
			idx[id] = count[p]++;
		} else {
			idx[id] = 0;
		}
		return id;
	}

	let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	const stack = [];
	const states = [];
	const keySets = [];
	let commaAt = -1;

	function skipWs() {
		while (pos < len) {
			const c = text.charCodeAt(pos);
			if (c === 32 || c === 10 || c === 13 || c === 9) pos++;
			else break;
		}
	}

	const where = (offset) => {
		const { line } = lineCol(text, offset);
		return `line ${line}`;
	};

	function unclosed() {
		const id = stack[stack.length - 1];
		const open = type[id] === OBJ ? "{" : "[";
		const close = type[id] === OBJ ? "}" : "]";
		return new ParseError(start[id], start[id] + 1, `The JSON ends too early: the ${open} on ${where(start[id])} is never closed with ${close}.`);
	}

	function readWord(from) {
		let i = from;
		while (i < len && isWordChar(text.charCodeAt(i))) i++;
		return text.slice(from, i);
	}

	function wordError(from) {
		const word = readWord(from);
		const to = from + Math.max(word.length, 1);
		const lower = { True: "true", TRUE: "true", False: "false", FALSE: "false", None: "null", Null: "null", NULL: "null", nil: "null" }[word];
		if (lower) return new ParseError(from, to, `JSON writes ${lower} in lower case${word === "None" ? " (Python's None is null)" : ""}, not ${word}.`);
		if (word === "undefined") return new ParseError(from, to, "JSON has no undefined. Use null, or leave the key out.");
		if (word === "NaN" || word === "Infinity") return new ParseError(from, to, `JSON has no ${word}. Use null or a number, or put it in quotes.`);
		return new ParseError(from, to, `Text must be in double quotes: "${word.length > 30 ? `${word.slice(0, 30)}…` : word}".`);
	}

	function charError(c, from, what) {
		const ch = String.fromCharCode(c);
		if (c === 39) return new ParseError(from, from + 1, `${what === "key" ? "Keys" : "Text"} must use double quotes ", not single quotes '.`);
		if (c === 0x201c || c === 0x201d || c === 0x2018 || c === 0x2019)
			return new ParseError(from, from + 1, `Curly quotes ${ch} aren't allowed. Use straight double quotes ".`);
		if (c === 47 && (text.charCodeAt(from + 1) === 47 || text.charCodeAt(from + 1) === 42))
			return new ParseError(from, from + 2, "JSON doesn't allow comments.");
		if (c === 0xa0 || c === 0x200b || c === 0xfeff || c === 0x2028 || c === 0x2029 || c === 0x3000)
			return new ParseError(from, from + 1, "There's an invisible special space character here. JSON only allows ordinary spaces, tabs and line breaks.");
		if (what === "key" && isWordChar(c)) {
			const word = readWord(from);
			return new ParseError(from, from + word.length, `Keys must be in double quotes: "${word}".`);
		}
		return new ParseError(from, from + 1, `Unexpected ${JSON.stringify(ch)} here.`);
	}

	function readString() {
		const s = pos;
		let i = pos + 1;
		for (;;) {
			if (i >= len) throw new ParseError(s, s + 1, 'This text is missing its closing quote ".');
			const c = text.charCodeAt(i);
			if (c === 34) {
				pos = i + 1;
				return;
			}
			if (c === 92) {
				const e = text.charCodeAt(i + 1);
				if (e === 117) {
					if (!HEX.test(text.slice(i + 2, i + 6)))
						throw new ParseError(i, Math.min(i + 6, len), "\\u must be followed by four hex digits, like \\u00e9.");
					i += 6;
				} else if (ESCAPES.has(e)) {
					i += 2;
				} else {
					const shown = Number.isNaN(e) ? "" : String.fromCharCode(e);
					throw new ParseError(i, i + 2, `\\${shown} isn't an escape JSON knows. To write a backslash, use \\\\.`);
				}
				continue;
			}
			if (c < 32) {
				if (c === 10 || c === 13)
					throw new ParseError(s, i, 'This text runs onto the next line. Close it with " or write the line break as \\n.');
				throw new ParseError(i, i + 1, c === 9 ? "Text can't hold a raw tab. Write it as \\t." : "Text can't hold this control character.");
			}
			i++;
		}
	}

	function readNumber(p, k0, k1) {
		const s = pos;
		let i = pos;
		while (i < len) {
			const c = text.charCodeAt(i);
			if (isWordChar(c) || c === 46 || c === 43 || c === 45) i++;
			else break;
		}
		const raw = text.slice(s, i);
		if (!NUMBER.test(raw)) {
			let message = `This isn't a valid number: ${raw}.`;
			if (/^[+-]?Infinity$/.test(raw) || /^[+-]?NaN$/.test(raw)) message = `JSON has no ${raw.replace(/^[+-]/, "")}. Use null or a number, or put it in quotes.`;
			else if (/^-?0[xX]/.test(raw)) message = "JSON has no hex numbers. Write it as a decimal number, or put it in quotes.";
			else if (/^-?0\d/.test(raw)) message = "Numbers can't start with 0 (like 007). If it's a code or an ID, put it in quotes.";
			else if (raw.startsWith("+")) message = "Numbers can't start with +. Leave the + out.";
			else if (/^-?\./.test(raw)) message = `Write a 0 before the point: ${raw.replace(".", "0.")}.`;
			else if (/\.(?:$|[eE])/.test(raw)) message = "Add a digit after the decimal point.";
			else if (raw === "-") message = "A minus sign needs a number after it.";
			throw new ParseError(s, i, message);
		}
		pos = i;
		const id = add(NUM, s, p, k0, k1);
		end[id] = i;
	}

	function readValue(p, k0, k1) {
		const c = text.charCodeAt(pos);
		if (c === 123 || c === 91) {
			const id = add(c === 123 ? OBJ : ARR, pos, p, k0, k1);
			pos++;
			stack.push(id);
			states.push(AFTER_OPEN);
			keySets.push(null);
			return;
		}
		if (c === 34) {
			const s = pos;
			readString();
			const id = add(STR, s, p, k0, k1);
			end[id] = pos;
			return;
		}
		if (c === 45 || c === 43 || c === 46 || isDigit(c)) {
			readNumber(p, k0, k1);
			return;
		}
		if (c === 116 || c === 102 || c === 110) {
			const word = readWord(pos);
			if (word === "true" || word === "false" || word === "null") {
				const id = add(word === "null" ? NULL : BOOL, pos, p, k0, k1);
				pos += word.length;
				end[id] = pos;
				return;
			}
		}
		if (Number.isNaN(c)) {
			if (stack.length) throw unclosed();
			throw new ParseError(pos, pos, "The JSON ends too early: a value is missing.");
		}
		if (c === 125 || c === 93) throw new ParseError(pos, pos + 1, `Expected a value before this ${String.fromCharCode(c)}.`);
		if (c === 44) throw new ParseError(pos, pos + 1, "Expected a value before this comma.");
		if (c === 58) throw new ParseError(pos, pos + 1, "Unexpected : here. Only objects have key: value pairs.");
		if (isWordChar(c) && c < 128) throw wordError(pos);
		throw charError(c, pos, "value");
	}

	let error = null;
	let empty = false;
	try {
		skipWs();
		if (pos >= len) {
			empty = true;
		} else {
			readValue(-1, -1, -1);
			while (stack.length) {
				const top = stack.length - 1;
				const id = stack[top];
				const isObj = type[id] === OBJ;
				const closer = isObj ? 125 : 93;
				skipWs();
				const c = text.charCodeAt(pos);
				const state = states[top];

				if (state !== AFTER_COMMA && c === closer) {
					pos++;
					end[id] = pos;
					stack.pop();
					states.pop();
					keySets.pop();
					continue;
				}
				if (state === AFTER_VALUE) {
					if (c === 44) {
						commaAt = pos;
						pos++;
						states[top] = AFTER_COMMA;
						continue;
					}
					if (Number.isNaN(c)) throw unclosed();
					if (c === 125 || c === 93)
						throw new ParseError(pos, pos + 1, `This ${String.fromCharCode(c)} doesn't match the ${isObj ? "{" : "["} on ${where(start[id])}. Expected ${String.fromCharCode(closer)}.`);
					if (c === 58 && !isObj) throw new ParseError(pos, pos + 1, "Unexpected : in a list. Only objects have key: value pairs: use { } instead of [ ].");
					if (c === 47 && (text.charCodeAt(pos + 1) === 47 || text.charCodeAt(pos + 1) === 42)) throw charError(c, pos, "value");
					throw new ParseError(pos, pos + 1, "Missing comma before this.");
				}
				if (state === AFTER_COMMA && (c === 125 || c === 93)) {
					throw new ParseError(commaAt, commaAt + 1, `Remove this comma: JSON doesn't allow one before the closing ${String.fromCharCode(c)}.`);
				}
				if (state === AFTER_OPEN && (c === 125 || c === 93))
					throw new ParseError(pos, pos + 1, `This ${String.fromCharCode(c)} doesn't match the ${isObj ? "{" : "["} on ${where(start[id])}. Expected ${String.fromCharCode(closer)}.`);

				if (isObj) {
					if (c !== 34) {
						if (Number.isNaN(c)) throw unclosed();
						if (c === 44) throw new ParseError(pos, pos + 1, "Expected a key before this comma.");
						throw charError(c, pos, "key");
					}
					const k0 = pos;
					readString();
					const k1 = pos;
					const rawKey = text.slice(k0 + 1, k1 - 1);
					const key = rawKey.indexOf("\\") === -1 ? rawKey : JSON.parse(text.slice(k0, k1));
					let keys = keySets[top];
					if (!keys) keys = keySets[top] = new Set();
					if (keys.has(key)) {
						if (warnings.length < MAX_WARNINGS)
							warnings.push({ from: k0, to: k1, message: `Duplicate key "${key}": only the last one counts.` });
					} else {
						keys.add(key);
					}
					skipWs();
					if (text.charCodeAt(pos) !== 58) {
						if (pos >= len) throw unclosed();
						throw new ParseError(k0, k1, `Missing : after the key "${key}".`);
					}
					pos++;
					skipWs();
					states[top] = AFTER_VALUE;
					readValue(id, k0, k1);
				} else {
					states[top] = AFTER_VALUE;
					readValue(id, -1, -1);
				}
			}
			skipWs();
			if (pos < len) {
				throw new ParseError(pos, Math.min(pos + 1, len), "There's more after the end of the JSON. Is a comma or a bracket missing, or is this one value per line?");
			}
		}
	} catch (e) {
		if (!(e instanceof ParseError)) throw e;
		const { line, col } = lineCol(text, e.from);
		error = { from: e.from, to: Math.max(e.to, e.from), message: e.message, line, col };
	}

	return {
		n,
		empty,
		type: type.slice(0, n),
		start: start.slice(0, n),
		end: end.slice(0, n),
		ks: ks.slice(0, n),
		ke: ke.slice(0, n),
		parent: parent.slice(0, n),
		first: first.slice(0, n),
		next: next.slice(0, n),
		count: count.slice(0, n),
		idx: idx.slice(0, n),
		error,
		warnings,
	};
}

/** The buffers of a parse result, to transfer them from the worker without copying. */
export function transferables(r) {
	return [r.type, r.start, r.end, r.ks, r.ke, r.parent, r.first, r.next, r.count, r.idx].map((a) => a.buffer);
}

/** A key's text, without its quotes. */
export function keyText(text, r, id) {
	const k0 = r.ks[id];
	if (k0 < 0) return null;
	const raw = text.slice(k0 + 1, r.ke[id] - 1);
	return raw.indexOf("\\") === -1 ? raw : JSON.parse(text.slice(k0, r.ke[id]));
}

export function childIds(r, id) {
	const out = new Int32Array(r.count[id]);
	let i = 0;
	for (let c = r.first[id]; c >= 0; c = r.next[c]) out[i++] = c;
	return out;
}

/** The text's indent: a tab, or the smallest run of spaces at the start of a line. */
export function detectIndent(text) {
	const sample = text.length > 200000 ? text.slice(0, 200000) : text;
	if (sample.indexOf("\n") === -1) return "";
	if (/\n\t/.test(sample)) return "\t";
	let best = 0;
	for (const m of sample.matchAll(/\n( +)\S/g)) {
		const w = m[1].length;
		if (!best || w < best) best = w;
		if (best === 1) break;
	}
	return best ? " ".repeat(Math.min(best, 8)) : "  ";
}

/**
 * Write a parsed value out again.
 * indent "" writes it all on one line. base is put in front of every line but
 * the first, for a value that goes in the middle of other text.
 */
export function print(text, r, root = 0, { indent = "  ", base = "", sortKeys = false } = {}) {
	const out = [];
	const pretty = indent !== "";
	const colon = pretty ? ": " : ":";
	const breaks = [];
	const nl = (depth) => {
		if (!pretty) return "";
		return breaks[depth] ?? (breaks[depth] = `\n${base}${indent.repeat(depth)}`);
	};
	const frames = [];

	const emit = (id, depth) => {
		const t = r.type[id];
		if (t !== OBJ && t !== ARR) {
			out.push(text.slice(r.start[id], r.end[id]));
			return;
		}
		if (r.count[id] === 0) {
			out.push(t === OBJ ? "{}" : "[]");
			return;
		}
		out.push(t === OBJ ? "{" : "[");
		let kids = childIds(r, id);
		if (sortKeys && t === OBJ) {
			const keyed = Array.from(kids, (c) => [keyText(text, r, c), c]);
			keyed.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
			kids = keyed.map((k) => k[1]);
		}
		frames.push({ kids, i: 0, depth, obj: t === OBJ });
	};

	emit(root, 0);
	while (frames.length) {
		const f = frames[frames.length - 1];
		if (f.i < f.kids.length) {
			const c = f.kids[f.i];
			out.push(f.i === 0 ? nl(f.depth + 1) : `,${nl(f.depth + 1)}`);
			if (f.obj) out.push(text.slice(r.ks[c], r.ke[c]), colon);
			f.i++;
			emit(c, f.depth + 1);
		} else {
			out.push(nl(f.depth), f.obj ? "}" : "]");
			frames.pop();
		}
	}
	return out.join("");
}

/** Whether a string's content is itself a JSON object or array. */
export function looksLikeJson(s) {
	const t = s.trim();
	if (t.length < 2) return false;
	const a = t[0];
	const z = t[t.length - 1];
	return (a === "{" && z === "}") || (a === "[" && z === "]");
}
