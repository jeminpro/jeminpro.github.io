// Step model. Steps run end to end and cover the whole video, so a step only
// owns its end time: it starts where the previous step ends (the first starts
// at 0, the last ends with the video). Saved and exported steps are
// { end, name, notes, skip }; in memory each step also carries its derived
// start for convenience: { id, start, end, name, notes, learned, skip }.

import { roundTime } from "./util.js";

export const MIN_STEP = 0.2;
export const EXPORT_APP = "jeminpro-dance-practice";

let seq = 0;
const stepId = () => `s${Date.now().toString(36)}${(seq++).toString(36)}`;

const makeStep = (start, end, extra = {}) => ({
	id: stepId(),
	start: roundTime(start),
	end: roundTime(end),
	name: "",
	notes: "",
	learned: false,
	skip: false,
	...extra,
});

/**
 * Build contiguous steps from any list of ranges (exported steps, version 1
 * chunks or the sample file). Every start and end becomes a cut point.
 */
export function stepsFromRanges(ranges, duration) {
	const cuts = new Set();
	for (const range of ranges) {
		for (const t of [Number(range.start), Number(range.end)]) {
			if (Number.isFinite(t) && t > MIN_STEP && t < duration - MIN_STEP) cuts.add(roundTime(t));
		}
	}
	const points = [0, ...[...cuts].sort((a, b) => a - b), roundTime(duration)];
	const steps = [];
	for (let i = 0; i < points.length - 1; i++) {
		if (points[i + 1] - points[i] < MIN_STEP && steps.length) {
			steps[steps.length - 1].end = points[i + 1];
			continue;
		}
		steps.push(makeStep(points[i], points[i + 1]));
	}
	// Carry names, notes and flags to the step that starts where the range started.
	for (const range of ranges) {
		const step = steps.find((s) => Math.abs(s.start - Number(range.start)) < 0.05);
		if (!step) continue;
		if (typeof range.name === "string") step.name = range.name.trim().slice(0, 80);
		if (typeof range.notes === "string") step.notes = range.notes.slice(0, 1000);
		if (range.skip === true) step.skip = true;
		if (range.learned === true) step.learned = true;
	}
	return steps;
}

/** Build steps from a list where each item only has an end time (the saved format). */
export function stepsFromEnds(list, duration) {
	const total = roundTime(duration);
	const items = list
		.map((item) => ({ ...item, end: roundTime(Math.min(total, Number(item.end))) }))
		.filter((item) => Number.isFinite(item.end) && item.end > 0)
		.sort((a, b) => a.end - b.end);
	const steps = [];
	let start = 0;
	for (const item of items) {
		if (item.end - start < MIN_STEP) continue; // too short or a duplicate end
		steps.push(
			makeStep(start, item.end, {
				name: typeof item.name === "string" ? item.name.trim().slice(0, 80) : "",
				notes: typeof item.notes === "string" ? item.notes.slice(0, 1000) : "",
				skip: item.skip === true,
				learned: item.learned === true,
			}),
		);
		start = item.end;
	}
	// The last step always runs to the end of the video.
	if (!steps.length) steps.push(makeStep(0, total));
	else if (total - start < MIN_STEP) steps[steps.length - 1].end = total;
	else steps.push(makeStep(start, total));
	return steps;
}

/** Saved steps are end-only; older saves and imports have start and end. */
export function stepsFromList(list, duration) {
	const hasStarts = list.some((item) => Number.isFinite(Number(item?.start)));
	return hasStarts ? stepsFromRanges(list, duration) : stepsFromEnds(list, duration);
}

/** The saved form of a step: no start, because it's the previous step's end. */
export const toSaved = ({ end, name, notes, skip }) => ({ end, name, notes, skip });

export function evenSteps(duration, every) {
	const ranges = [];
	for (let t = 0; t < duration - MIN_STEP; t += every) ranges.push({ start: t, end: Math.min(duration, t + every) });
	return stepsFromRanges(ranges, duration);
}

export function exportSteps(dance, steps) {
	return JSON.stringify(
		{
			app: EXPORT_APP,
			version: 3,
			dance: { name: dance.name, fileName: dance.fileName, duration: roundTime(dance.duration) },
			steps: steps.map(toSaved),
		},
		null,
		2,
	);
}

/** Parse exported JSON (version 2 steps or version 1 chunks). Throws a user-facing Error. */
export function parseStepsJson(text, duration) {
	let data;
	try {
		data = typeof text === "string" ? JSON.parse(text) : text;
	} catch {
		throw new Error("That isn't valid JSON. Use a file exported from this tool.");
	}
	const list = Array.isArray(data) ? data : Array.isArray(data?.steps) ? data.steps : Array.isArray(data?.chunks) ? data.chunks : null;
	if (!list) throw new Error("No steps found in that JSON.");
	const items = list.filter((r) => Number.isFinite(Number(r?.end)));
	if (!items.length) throw new Error("No steps found in that JSON.");
	return { steps: stepsFromList(items, duration), name: typeof data?.dance?.name === "string" ? data.dance.name : "" };
}

/**
 * Mutable step list with change notifications.
 * Reasons passed to onChange: "load" | "structure" | "text" | "flags".
 */
export function createStepStore(onChange) {
	let steps = [];
	let duration = 0;
	const emit = (reason) => onChange?.(reason);

	const api = {
		get list() {
			return steps;
		},
		get duration() {
			return duration;
		},
		get cuts() {
			return steps.slice(1).map((s) => s.start);
		},

		load(list, videoDuration) {
			duration = videoDuration;
			steps = Array.isArray(list) && list.length ? stepsFromList(list, duration) : [makeStep(0, duration)];
			emit("load");
		},

		snapshot: () => steps.map((s) => ({ ...s })),
		restore(snapshot) {
			steps = snapshot.map((s) => ({ ...s }));
			emit("structure");
		},
		replace(list) {
			steps = list.length ? list : [makeStep(0, duration)];
			emit("structure");
		},

		indexAt(time) {
			const i = steps.findIndex((s) => time >= s.start && time < s.end);
			return i >= 0 ? i : steps.length - 1;
		},
		indexOf: (id) => steps.findIndex((s) => s.id === id),

		/** Steps the user practises (not skipped). */
		practiceIndexes: () => steps.map((s, i) => (s.skip ? -1 : i)).filter((i) => i >= 0),

		/** "Step 3", or the user's own name. */
		label(index) {
			const step = steps[index];
			if (!step) return "";
			if (step.name) return step.name;
			if (step.skip) return "Skipped part";
			return `Step ${api.number(index)}`;
		},
		/** Position among practised steps, 1-based. */
		number(index) {
			let n = 0;
			for (let i = 0; i <= index; i++) if (!steps[i].skip) n++;
			return steps[index]?.skip ? 0 : n;
		},

		/** Split the step under `time`. Returns the new step's index, or -1 if too close to a cut. */
		split(time) {
			const t = roundTime(time);
			const i = api.indexAt(t);
			const step = steps[i];
			if (!step || t - step.start < MIN_STEP || step.end - t < MIN_STEP) return -1;
			const next = makeStep(t, step.end);
			step.end = t;
			step.learned = false;
			steps.splice(i + 1, 0, next);
			emit("structure");
			return i + 1;
		},

		/** End limits for step i: after its start, and before the next step's end. */
		endLimits(i) {
			const step = steps[i];
			const next = steps[i + 1];
			if (!step || !next) return null;
			return { min: roundTime(step.start + MIN_STEP), max: roundTime(next.end - MIN_STEP) };
		},

		/** Set step i's end (the next step starts there). Returns the applied time. */
		setEnd(i, time) {
			const limits = api.endLimits(i);
			if (!limits) return null;
			const t = roundTime(Math.min(limits.max, Math.max(limits.min, time)));
			steps[i].end = t;
			steps[i + 1].start = t;
			emit("structure");
			return t;
		},

		/**
		 * Join step i to its neighbour: the step before it now ends where step i
		 * ended. Step 1 has nothing before it, so it joins the step after it
		 * (which then starts at 0). Returns the index of the step that's left.
		 */
		joinStep(i) {
			if (steps.length < 2 || !steps[i]) return -1;
			const removed = steps[i];
			// Keep the joined step's name and notes if the step that stays has none.
			const kept = steps[i > 0 ? i - 1 : 1];
			if (!kept.name && removed.name) kept.name = removed.name;
			if (!kept.notes && removed.notes) kept.notes = removed.notes;
			if (i > 0) {
				steps[i - 1].end = removed.end;
				steps.splice(i, 1);
				emit("structure");
				return i - 1;
			}
			steps[1].start = removed.start;
			steps.splice(0, 1);
			emit("structure");
			return 0;
		},

		update(index, patch) {
			const step = steps[index];
			if (!step) return;
			if ("name" in patch) step.name = String(patch.name).slice(0, 80);
			if ("notes" in patch) step.notes = String(patch.notes).slice(0, 1000);
			if ("learned" in patch) step.learned = Boolean(patch.learned);
			if ("skip" in patch) step.skip = Boolean(patch.skip);
			emit("name" in patch || "notes" in patch ? "text" : "flags");
		},
	};
	return api;
}
