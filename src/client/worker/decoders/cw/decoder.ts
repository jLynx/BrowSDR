import { morseToText } from './morse';
import { DitEstimator, MAX_DIT_MS, MIN_DIT_MS } from './timing';
import { CW_MESSAGE_TEXT_LIMIT, type CwStatus } from './types';

const BLOCK_MS = 4;
/** Key-down peak must exceed the key-up noise by this amplitude ratio (~10 dB). */
const SIGNAL_RATIO = 3.2;
const ON_THRESHOLD = 0.5;
const OFF_THRESHOLD = 0.35;
/** A key change must persist this many blocks; a 60 WPM dit lasts five. */
const DEBOUNCE_BLOCKS = 2;
const MAX_SMOOTH_BLOCKS = 8;
const NOISE_QUANTILE = 0.2;
const NOISE_RATE = 0.01;
const NOISE_RECOVERY = 0.05;
/** Slow enough that millisecond noise spikes cannot open the signal gate. */
const PEAK_ATTACK = 0.05;
const WARMUP_BLOCKS = 50;
/** Absolute floor (-120 dBFS) so float residue in digital silence cannot open the gate. */
const MIN_NOISE = 1e-6;

/**
 * Morse decoder for a CW channel's complex baseband.
 *
 * The VFO's narrow CW filter already isolates the carrier, so the IQ magnitude
 * is the keying envelope. It is averaged in 4 ms blocks, sliced against
 * adaptive noise and peak levels, and timed against an adaptive dit length.
 */
export class CwDecoder {
	readonly timing = new DitEstimator();
	private sampleRate = 0;
	private blockSize = 1;
	private blockPower = 0;
	private blockCount = 0;
	private readonly history = new Float64Array(MAX_SMOOTH_BLOCKS);
	private historyIndex = 0;
	private warmupBlocks = 0;
	private warmupSum = 0;
	private noise = 0;
	private peak = 0;
	private keyDown = false;
	private signal = false;
	private stateBlocks = 0;
	private pendingBlocks = 0;
	private heardMark = false;
	private elements: number[] = [];
	private wordSpaced = true;
	private text = '';

	/** Feed `count` interleaved IQ samples. `gated` suppresses keying (closed squelch). */
	process(iq: Float32Array, count: number, sampleRate: number, gated = false): void {
		if (sampleRate !== this.sampleRate) this.setSampleRate(sampleRate);
		for (let i = 0; i < count; i++) {
			const re = iq[2 * i];
			const im = iq[2 * i + 1];
			this.blockPower += re * re + im * im;
			if (++this.blockCount < this.blockSize) continue;
			const envelope = Math.sqrt(this.blockPower / this.blockCount);
			this.blockPower = 0;
			this.blockCount = 0;
			this.processBlock(this.smooth(envelope), gated);
		}
	}

	/** Characters decoded since the last call. */
	takeText(): string {
		const text = this.text;
		this.text = '';
		return text;
	}

	getStatus(): CwStatus {
		return {
			wpm: Math.round(this.timing.wpm),
			snrDb: this.noise > 0 && this.peak > 0 ? Math.round(20 * Math.log10(this.peak / this.noise) * 10) / 10 : 0,
			keyDown: this.keyDown,
			signal: this.signal,
		};
	}

	reset(): void {
		this.timing.reset();
		this.sampleRate = 0;
		this.blockPower = 0;
		this.blockCount = 0;
		this.history.fill(0);
		this.historyIndex = 0;
		this.warmupBlocks = 0;
		this.warmupSum = 0;
		this.noise = 0;
		this.peak = 0;
		this.keyDown = false;
		this.signal = false;
		this.stateBlocks = 0;
		this.pendingBlocks = 0;
		this.heardMark = false;
		this.elements = [];
		this.wordSpaced = true;
		this.text = '';
	}

	private setSampleRate(sampleRate: number): void {
		this.sampleRate = sampleRate;
		this.blockSize = Math.max(1, Math.round((sampleRate * BLOCK_MS) / 1000));
		this.blockPower = 0;
		this.blockCount = 0;
	}

	/** Moving average over about a third of a dit, trading noise for edge timing. */
	private smooth(envelope: number): number {
		if (this.historyIndex === 0) this.history.fill(envelope);
		this.history[this.historyIndex++ % MAX_SMOOTH_BLOCKS] = envelope;
		const blocks = Math.min(MAX_SMOOTH_BLOCKS, Math.max(2, Math.round(this.timing.ditMs / 3 / BLOCK_MS)));
		let sum = 0;
		for (let i = 1; i <= blocks; i++) sum += this.history[(this.historyIndex - i + MAX_SMOOTH_BLOCKS) % MAX_SMOOTH_BLOCKS];
		return sum / blocks;
	}

	private processBlock(envelope: number, gated: boolean): void {
		if (!gated) this.trackLevels(envelope);
		const span = this.peak - this.noise;
		const threshold = this.noise + span * (this.keyDown ? OFF_THRESHOLD : ON_THRESHOLD);
		const raw = !gated && this.signal && envelope > threshold;
		if (raw === this.keyDown) {
			this.stateBlocks += this.pendingBlocks + 1;
			this.pendingBlocks = 0;
		} else if (++this.pendingBlocks >= DEBOUNCE_BLOCKS) {
			this.transition(this.stateBlocks * BLOCK_MS);
			this.keyDown = raw;
			this.stateBlocks = this.pendingBlocks;
			this.pendingBlocks = 0;
		}
		if (!this.keyDown) this.checkSpacing(this.stateBlocks * BLOCK_MS);
	}

	/**
	 * Noise tracks the 20th percentile of the envelope, which keying cannot pull
	 * up much; peak follows key-down maxima and decays over a few seconds.
	 */
	private trackLevels(envelope: number): void {
		if (this.warmupBlocks < WARMUP_BLOCKS) {
			this.signal = false;
			// Digital silence (e.g. while the channel filters settle after a stream
			// start) says nothing about the real noise floor.
			if (envelope < MIN_NOISE) return;
			// Seed the floor near the 20th percentile of a noise envelope (0.53 x mean).
			this.warmupSum += envelope;
			this.noise = Math.max(MIN_NOISE, (this.warmupSum / ++this.warmupBlocks) * 0.53);
			this.peak = this.noise;
			return;
		}
		if (envelope < this.noise * 0.5) {
			// Well below the floor: it was learned from a carrier (e.g. a start
			// mid-transmission), so drop quickly to the real key-up level.
			this.noise += (envelope - this.noise) * NOISE_RECOVERY;
		} else if (!this.keyDown || envelope < this.noise) {
			// A held carrier (beacons send tens of seconds) must not raise the floor.
			const step = this.noise * NOISE_RATE;
			this.noise += envelope > this.noise ? step * NOISE_QUANTILE : -step * (1 - NOISE_QUANTILE);
		}
		if (this.noise < MIN_NOISE) this.noise = MIN_NOISE;
		if (envelope > this.peak) this.peak += (envelope - this.peak) * PEAK_ATTACK;
		else {
			// Let the gate close soon after a transmission ends, before noise spikes key it.
			const idle = !this.keyDown && this.stateBlocks * BLOCK_MS > this.timing.ditMs * 7;
			this.peak += (envelope - this.peak) * (idle ? 0.01 : 0.002);
		}
		if (this.peak < this.noise) this.peak = this.noise;
		this.signal = this.peak > this.noise * SIGNAL_RATIO;
	}

	/** Close the state that just ended, which lasted `ms`. */
	private transition(ms: number): void {
		const dit = this.timing.ditMs;
		if (this.keyDown) {
			// Longer than a 5 WPM dash is a tuning carrier, not keying. An absolute
			// limit lets a too-short speed estimate still learn from real dashes.
			// Far shorter than the learned dit is a noise blip, not keying; a quarter
			// still lets a 4x speed-up through to retrain the estimate.
			if (ms < Math.max(MIN_DIT_MS / 2, dit * 0.25)) return;
			if (ms > MAX_DIT_MS * 4) {
				// A beacon's long carrier separates its identifications like a word space.
				if (this.elements.length) this.emitCharacter(dit);
				if (!this.wordSpaced) {
					this.append(' ');
					this.wordSpaced = true;
				}
				return;
			}
			this.elements.push(ms);
			this.timing.addMark(ms);
			this.heardMark = true;
			this.wordSpaced = false;
		} else if (this.heardMark && ms < dit * 10) {
			this.timing.addGap(ms);
		}
	}

	private checkSpacing(ms: number): void {
		const dit = this.timing.ditMs;
		// After a speed-up, the current character's shortest mark is a better
		// unit than the lagging estimate for spotting the character gap.
		const unit = this.elements.length ? Math.min(dit, Math.max(dit * 0.4, Math.min(...this.elements))) : dit;
		if (this.elements.length && ms > unit * 2) this.emitCharacter(dit);
		if (!this.elements.length && !this.wordSpaced && ms > dit * 5) {
			this.append(' ');
			this.wordSpaced = true;
		}
	}

	private emitCharacter(dit: number): void {
		// Dots and dashes within one character separate themselves even while
		// the speed estimate is still catching up after a speed change.
		const shortest = Math.min(...this.elements);
		const longest = Math.max(...this.elements);
		const split = longest >= shortest * 2 ? Math.sqrt(shortest * longest) : dit * 2;
		const pattern = this.elements.map((ms) => (ms < split ? '.' : '-')).join('');
		this.elements = [];
		this.append(morseToText(pattern));
	}

	private append(text: string): void {
		this.text += text;
		if (this.text.length > CW_MESSAGE_TEXT_LIMIT) this.text = this.text.slice(-CW_MESSAGE_TEXT_LIMIT);
	}
}
