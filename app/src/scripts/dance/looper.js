// Loop engine. Plays one or more ranges, repeating each a set number of times,
// with an optional pause ("gap") before each repeat.
//
// `timeupdate` fires only every ~250ms, which would overshoot the end of a
// chunk, so the end is checked every video frame (requestVideoFrameCallback)
// and every display frame (requestAnimationFrame), whichever is available.

const LOOKAHEAD = 0.03; // seconds of media time; jump back slightly before the end

/**
 * @param {HTMLVideoElement} video
 * @param {object} hooks
 *   play(): Promise<boolean>   start playback (handles rejection)
 *   getGap(): number           seconds to wait before each repeat
 *   onUpdate(status)           status changed (iteration, range, waiting)
 *   onGapTick(secondsLeft)     each second of a gap (0 when it ends)
 *   onFinish(job)              all ranges done
 */
export function createLooper(video, hooks) {
	let job = null;
	let rafId = 0;
	let vfcId = 0;
	let gapTimers = [];
	let endTimer = 0;
	const hasVfc = "requestVideoFrameCallback" in HTMLVideoElement.prototype;

	const current = () => job && job.ranges[job.index];

	function status() {
		if (!job) return null;
		return {
			type: job.type,
			label: job.label,
			range: current(),
			index: job.index,
			total: job.ranges.length,
			iteration: job.iteration,
			repeats: job.repeats(),
			waiting: job.waiting,
		};
	}

	const notify = () => hooks.onUpdate?.(status());

	function clearGap() {
		gapTimers.forEach(clearTimeout);
		gapTimers = [];
		if (job) job.waiting = false;
		hooks.onGapTick?.(0);
	}

	function goTo(time) {
		const gap = hooks.getGap?.() || 0;
		video.currentTime = time;
		if (gap <= 0) {
			if (video.paused) hooks.play(); // only after `ended`; user pauses never reach here
			return;
		}

		// Pause on the first frame of the next repeat so the dancer can reset.
		video.pause();
		job.waiting = true;
		notify();
		for (let left = gap; left > 0; left--) {
			gapTimers.push(setTimeout(() => hooks.onGapTick?.(left), (gap - left) * 1000));
		}
		gapTimers.push(
			setTimeout(() => {
				clearGap();
				notify();
				hooks.play();
			}, gap * 1000),
		);
	}

	function boundary() {
		clearTimeout(endTimer);
		endTimer = 0;
		const range = current();
		const repeats = job.repeats();
		if (repeats > 0 && job.iteration >= repeats) {
			if (job.index < job.ranges.length - 1) {
				job.index++;
				job.iteration = 1;
				notify();
				goTo(job.ranges[job.index].start);
			} else {
				const finished = job;
				stop();
				video.pause();
				video.currentTime = range.end;
				hooks.onFinish?.(finished);
			}
			return;
		}
		job.iteration++;
		notify();
		goTo(range.start);
	}

	function check() {
		if (!job || job.waiting || video.paused || video.seeking) return;
		const range = current();
		const rate = video.playbackRate || 1;
		const remaining = range.end - LOOKAHEAD * rate - video.currentTime;
		if (remaining <= 0) {
			boundary();
			return;
		}
		// Close to the end: also set a timer for the exact moment, in case
		// frame callbacks are throttled (background tab, busy phone).
		if (remaining < 0.5 * rate && !endTimer) {
			endTimer = setTimeout(() => {
				endTimer = 0;
				check();
			}, (remaining / rate) * 1000);
		}
	}

	function onFrame() {
		check();
		rafId = requestAnimationFrame(onFrame);
	}

	function onVideoFrame() {
		check();
		if (job) vfcId = video.requestVideoFrameCallback(onVideoFrame);
	}

	function onEnded() {
		// A chunk that ends at the very end of the video: `ended` beats our check.
		if (job && !job.waiting) boundary();
	}
	video.addEventListener("ended", onEnded);
	video.addEventListener("timeupdate", check);

	function stop() {
		clearGap();
		clearTimeout(endTimer);
		endTimer = 0;
		cancelAnimationFrame(rafId);
		if (hasVfc && vfcId) video.cancelVideoFrameCallback(vfcId);
		rafId = vfcId = 0;
		const hadJob = Boolean(job);
		job = null;
		if (hadJob) notify();
	}

	/**
	 * Start a job. The caller seeks/counts down first if it wants; this
	 * seeks to the first range and plays.
	 * @param {{type:string,label:string,ranges:{start:number,end:number,id?:string}[],repeats:()=>number,startIndex?:number}} spec
	 */
	function start(spec) {
		stop();
		job = { ...spec, index: spec.startIndex || 0, iteration: 1, waiting: false };
		video.currentTime = current().start;
		rafId = requestAnimationFrame(onFrame);
		if (hasVfc) vfcId = video.requestVideoFrameCallback(onVideoFrame);
		notify();
		return hooks.play();
	}

	/** Jump to another range within a multi-range job (play all). */
	function jump(index) {
		if (!job || index < 0 || index >= job.ranges.length) return false;
		clearGap();
		job.index = index;
		job.iteration = 1;
		video.currentTime = current().start;
		notify();
		return true;
	}

	/** Skip the remaining gap and play now. */
	function skipGap() {
		if (!job?.waiting) return false;
		clearGap();
		notify();
		hooks.play();
		return true;
	}

	return {
		start,
		stop,
		jump,
		skipGap,
		status,
		get active() {
			return Boolean(job);
		},
		get waiting() {
			return Boolean(job?.waiting);
		},
		/** Re-notify (e.g. when the loop count setting changes). */
		refresh: notify,
	};
}
