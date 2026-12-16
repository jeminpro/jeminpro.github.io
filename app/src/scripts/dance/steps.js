// Step model. Steps run end to end and cover the whole video, so a step only
// owns its end time: it starts where the previous step ends (the first starts
// at 0, the last ends with the video). Saved and exported steps are
// { end, notes, skip }; in memory each step also carries an id and its derived
// start: { id, start, end, notes, skip }.

import { roundTime } from "./util.js";

export const MIN_STEP = 0.2;
export const EXPORT_APP = "jeminpro-dance-rehearsal";
export const EXPORT_VERSION = 2;
/** A dance can hold several versions (separate step lists for the same video), up to this many. */
export const MAX_VERSIONS = 9;

let seq = 0;
const stepId = () => `s${Date.now().toString(36)}${(seq++).toString(36)}`;

const makeStep = (start, end, extra = {}) => ({
	id: stepId(),
	start: roundTime(start),
	end: roundTime(end),
	notes: "",
	skip: false,
	...extra,
});

/** Build steps from saved items ({ end, notes, skip }). */
export function stepsFromEnds(list, duration) {
	const total = roundTime(duration);
	const items = list
		.map((item) => ({ ...item, end: roundTime(Math.min(total, Number(item?.end))) }))
		.filter((item) => Number.isFinite(item.end) && item.end > 0)
		.sort((a, b) => a.end - b.end);
	const steps = [];
	let start = 0;
	for (const item of items) {
		if (item.end - start < MIN_STEP) continue; // too short or a duplicate end
		steps.push(
			makeStep(start, item.end, {
				notes: typeof item.notes === "string" ? item.notes.slice(0, 1000) : "",
				skip: item.skip === true,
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

/** The saved form of a step: no start, because it's the previous step's end. */
export const toSaved = ({ end, notes, skip }) => ({ end, notes, skip });

/** Saved steps for a new, blank version: one step for the whole video. */
export const blankSteps = (duration) => stepsFromEnds([], duration).map(toSaved);

/** A version nobody has worked on yet: one step, no note, not skipped. */
export const isBlank = (saved) => !Array.isArray(saved) || (saved.length <= 1 && !saved.some((s) => s?.skip || s?.notes?.trim()));

/**
 * The export file. It always holds a list of versions, even when there's only one.
 * @param {object} dance
 * @param {Array<Array<{ end: number, notes: string, skip: boolean }>>} versions the steps of each version
 */
export function exportSteps(dance, versions) {
	return JSON.stringify(
		{
			app: EXPORT_APP,
			version: EXPORT_VERSION,
			dance: { name: dance.name, fileName: dance.fileName, duration: roundTime(dance.duration) },
			versions: versions.map((steps) => ({ steps: steps.map(toSaved) })),
		},
		null,
		2,
	);
}

/**
 * Parse a file exported from this tool. Throws a user-facing Error.
 * @returns {{ versions: object[][], duration: number | null }} each version's steps, and
 *   the length of the video the file was made for (null if it doesn't say)
 */
export function parseStepsJson(text, duration) {
	let data;
	try {
		data = typeof text === "string" ? JSON.parse(text) : text;
	} catch {
		throw new Error("That file isn't valid JSON. Use a file from Export steps.");
	}
	if (data?.app !== EXPORT_APP || !Array.isArray(data.versions)) throw new Error("That isn't a steps file from this tool.");
	const versions = data.versions
		.map((v) => (Array.isArray(v?.steps) ? v.steps : []))
		.filter((list) => list.some((item) => Number.isFinite(Number(item?.end))))
		.map((list) => stepsFromEnds(list, duration));
	if (!versions.length) throw new Error("No steps found in that file.");
	const madeFor = Number(data.dance?.duration);
	return { versions, duration: Number.isFinite(madeFor) && madeFor > 0 ? madeFor : null };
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

		load(list, videoDuration) {
			duration = videoDuration;
			steps = Array.isArray(list) && list.length ? stepsFromEnds(list, duration) : [makeStep(0, duration)];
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

		/** Steps the user practises (not skipped). */
		practiceIndexes: () => steps.map((s, i) => (s.skip ? -1 : i)).filter((i) => i >= 0),

		hasNotes: () => steps.some((s) => s.notes.trim()),

		/** "Step 3", or "Skipped part". */
		label(index) {
			const step = steps[index];
			if (!step) return "";
			return step.skip ? "Skipped part" : `Step ${api.number(index)}`;
		},
		/** Position among practised steps, 1-based (0 for a skipped step). */
		number(index) {
			if (!steps[index] || steps[index].skip) return 0;
			let n = 0;
			for (let i = 0; i <= index; i++) if (!steps[i].skip) n++;
			return n;
		},

		/** Split the step under `time`. Returns the new step's index, or -1 if too close to a cut. */
		split(time) {
			const t = roundTime(time);
			const i = api.indexAt(t);
			const step = steps[i];
			if (!step || t - step.start < MIN_STEP || step.end - t < MIN_STEP) return -1;
			const next = makeStep(t, step.end, { skip: step.skip });
			step.end = t;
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
			const kept = steps[i > 0 ? i - 1 : 1];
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
			if ("notes" in patch) step.notes = String(patch.notes).slice(0, 1000);
			if ("skip" in patch) step.skip = Boolean(patch.skip);
			emit("notes" in patch ? "text" : "flags");
		},
	};
	return api;
}
