import type { VfoParams } from '@/worker/runtime/types';
import { CwDecoder } from './decoder';
import { isCwDecoding, type CwMessage } from './types';

/** Status-only updates keep the speed and key indicator live between characters. */
const STATUS_INTERVAL_MS = 250;

/** Runs the Morse decoder on a VFO's CW channel and posts text and status updates. */
export class CwStream {
	private readonly decoder = new CwDecoder();
	private active = false;
	private lastPost = 0;

	constructor(private readonly post: (message: CwMessage) => void) {}

	configure(params: VfoParams): void {
		const active = isCwDecoding(params);
		if (active !== this.active) this.reset();
		this.active = active;
	}

	/** `iq` holds `count` interleaved samples of the VFO's CW channel at `sampleRate`. */
	process(params: VfoParams, iq: Float32Array, count: number, sampleRate: number, gated: boolean): void {
		if (!this.active || !isCwDecoding(params)) return;
		this.decoder.process(iq, count, sampleRate, gated);
		const text = this.decoder.takeText();
		const now = performance.now();
		if (!text && now - this.lastPost < STATUS_INTERVAL_MS) return;
		this.lastPost = now;
		this.post({ type: 'cw', freq: params.freq, text, status: this.decoder.getStatus() });
	}

	reset(): void {
		this.decoder.reset();
		this.lastPost = 0;
	}
}
