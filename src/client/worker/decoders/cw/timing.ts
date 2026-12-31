/** 60 WPM; shorter marks are treated as keying glitches. */
export const MIN_DIT_MS = 20;
/** 5 WPM. */
export const MAX_DIT_MS = 240;
const HISTORY = 16;
const INITIAL_DIT_MS = 60;

/**
 * Adaptive dit length from recent key-down and key-up durations.
 *
 * Marks are split into dot and dash clusters at the gap that best separates
 * them. Until both are present, the shortest key-up gaps (inter-element
 * spacing, one dit) decide whether the single mark cluster holds dots or dashes.
 */
export class DitEstimator {
	ditMs = INITIAL_DIT_MS;
	private readonly marks: number[] = [];
	private readonly gaps: number[] = [];

	get wpm(): number {
		return 1200 / this.ditMs;
	}

	addMark(ms: number): void {
		push(this.marks, ms);
		this.update();
	}

	addGap(ms: number): void {
		push(this.gaps, ms);
	}

	reset(): void {
		this.ditMs = INITIAL_DIT_MS;
		this.marks.length = 0;
		this.gaps.length = 0;
	}

	private update(): void {
		const sorted = [...this.marks].sort((a, b) => a - b);
		const split = clusterSplit(sorted);
		let estimate: number;
		if (split) {
			const dots = sorted.slice(0, split);
			const dashes = sorted.slice(split);
			estimate = (sum(dots) + sum(dashes) / 3) / sorted.length;
		} else {
			const mean = sum(sorted) / sorted.length;
			const unit = this.gapUnit();
			// One mark cluster: dots (≈1 unit) or dashes (≈3 units). Prefer the
			// reading closest to the element spacing, else the current speed.
			const reference = unit ?? this.ditMs;
			estimate = Math.abs(Math.log(mean / reference)) <= Math.abs(Math.log(mean / 3 / reference)) ? mean : mean / 3;
		}
		this.ditMs = Math.min(MAX_DIT_MS, Math.max(MIN_DIT_MS, estimate));
	}

	private gapUnit(): number | null {
		if (this.gaps.length < 3) return null;
		const sorted = [...this.gaps].sort((a, b) => a - b);
		return sorted[Math.floor((sorted.length - 1) / 4)];
	}
}

/** Index of the first dash in sorted marks, or 0 when the marks form one cluster. */
function clusterSplit(sorted: number[]): number {
	let best = 0;
	let bestScore = 0;
	const total = sum(sorted);
	let low = 0;
	// Once there is enough history, a lone glitch cannot form a cluster.
	const minSize = sorted.length >= 8 ? 2 : 1;
	for (let k = 1; k < sorted.length; k++) {
		low += sorted[k - 1];
		const lowMean = low / k;
		const highMean = (total - low) / (sorted.length - k);
		const ratio = highMean / lowMean;
		if (ratio < 2 || ratio > 6 || k < minSize || sorted.length - k < minSize) continue;
		const score = k * (sorted.length - k) * (highMean - lowMean) ** 2;
		if (score > bestScore) {
			bestScore = score;
			best = k;
		}
	}
	return best;
}

function push(values: number[], value: number): void {
	values.push(value);
	if (values.length > HISTORY) values.shift();
}

function sum(values: number[]): number {
	let total = 0;
	for (const value of values) total += value;
	return total;
}
