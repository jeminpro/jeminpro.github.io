// What the parse worker does, as plain functions: the worker (worker.js) runs
// them, and the page runs them itself if a browser can't start the worker.
//   parse    the nodes (typed arrays) or the error
//   prepare  tidy a text that has just been opened or pasted (see below)
//   format   formatted, minified or key-sorted text, or the error
//   repair   jsonrepair's fix, and the spots it changed
import { jsonrepair } from "jsonrepair";
import { looksLikeJson, parse, print, STR } from "./core.js";

export function run({ op, text, indent = "  ", sortKeys = false }) {
	switch (op) {
		case "parse": {
			const r = parse(text);
			// Measured here so the page doesn't have to (it takes a moment on big files).
			r.bytes = new Blob([text]).size;
			return r;
		}
		case "format":
			return format(text, indent, sortKeys);
		case "prepare":
			return prepare(text, indent);
		case "repair":
			return repair(text);
		default:
			throw new Error(`Unknown op ${op}`);
	}
}

function format(text, indent, sortKeys) {
	const r = parse(text);
	if (r.error) return { error: r.error };
	if (r.empty) return { text };
	return { text: print(text, r, 0, { indent, sortKeys }) };
}

/**
 * A text that was just opened, dropped or pasted in:
 *   - JSON inside a string ("{\"a\":1}", as logs show it) is unwrapped;
 *   - one value per line (JSON Lines) becomes an array;
 *   - valid JSON squeezed onto one line is formatted.
 * notes say what was done, for a message on the page.
 */
function prepare(input, indent) {
	let text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
	const notes = [];
	let r = parse(text);

	if (!r.error && !r.empty && r.type[0] === STR) {
		const inner = JSON.parse(text.slice(r.start[0], r.end[0]));
		if (looksLikeJson(inner)) {
			const ri = parse(inner);
			if (!ri.error) {
				text = inner;
				r = ri;
				notes.push("Unwrapped the JSON that was inside a string.");
			}
		}
	}

	if (r.error && /more after the end/.test(r.error.message)) {
		const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
		if (lines.length > 1 && lines.every((line) => !parse(line).error)) {
			text = `[\n${lines.map((line) => line.trim()).join(",\n")}\n]`;
			r = parse(text);
			notes.push(`Read ${lines.length.toLocaleString()} lines of JSON Lines as one array.`);
		}
	}

	if (!r.error && !r.empty) {
		const lineCount = text.split("\n", 4).length;
		const squeezed = lineCount <= 3 && text.length > 80;
		if (squeezed || notes.length) {
			text = print(text, r, 0, { indent });
			if (squeezed && !notes.length) notes.push("Formatted.");
		}
	}
	return { text, notes };
}

function repair(text) {
	let fixed;
	try {
		fixed = jsonrepair(text);
	} catch (error) {
		return { error: error?.message ?? "It couldn't be fixed." };
	}
	const r = parse(fixed);
	if (r.error) return { error: r.error.message };
	return { text: fixed, changes: align(text, fixed) };
}

/**
 * The small edits that turn a into b, as { from, to, insert } on a, or null
 * when they differ too much to say (the page then swaps the whole text).
 * jsonrepair mostly adds or drops a character here and there, so this walks
 * both texts and, where they part, looks a little way ahead for where they
 * meet again.
 */
export function align(a, b) {
	const WINDOW = 48;
	const MATCH = 3;
	const MAX_CHANGES = 3000;
	let i = 0;
	let j = 0;
	const out = [];
	const meets = (ai, bj) => {
		const sa = a.slice(ai, ai + MATCH);
		return sa.length === Math.min(MATCH, b.length - bj) && sa === b.slice(bj, bj + MATCH);
	};
	while (i < a.length && j < b.length) {
		if (a.charCodeAt(i) === b.charCodeAt(j)) {
			i++;
			j++;
			continue;
		}
		let found = null;
		search: for (let s = 1; s <= WINDOW * 2; s++) {
			for (let di = 0; di <= Math.min(s, WINDOW); di++) {
				const dj = s - di;
				if (dj > WINDOW) continue;
				if (meets(i + di, j + dj)) {
					found = [di, dj];
					break search;
				}
			}
		}
		if (!found) return null;
		const [di, dj] = found;
		const prev = out[out.length - 1];
		if (prev && prev.to === i) {
			prev.to = i + di;
			prev.insert += b.slice(j, j + dj);
		} else {
			out.push({ from: i, to: i + di, insert: b.slice(j, j + dj) });
		}
		if (out.length > MAX_CHANGES) return null;
		i += di;
		j += dj;
	}
	if (i < a.length || j < b.length) out.push({ from: i, to: a.length, insert: b.slice(j) });
	return out;
}
