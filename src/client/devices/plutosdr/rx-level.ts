import type { RxLevel } from '@/radio/types';
import type { IioSampleFormat } from './types';

/** Sample native ADC words before host-side IQ precision reduction. */
export class PlutoRxLevel {
	private started = 0;
	private count = 0;
	private power = 0;
	private peak = 0;
	private clipped = 0;
	private phase = 0;
	private latest: RxLevel | null = null;

	reset(now = Date.now()): void {
		this.started = now;
		this.count = this.power = this.peak = this.clipped = this.phase = 0;
		this.latest = null;
	}

	observe(chunks: Uint8Array[], format: IioSampleFormat, now = Date.now()): void {
		if (!this.started) this.started = now;
		const pairs = chunks.reduce((sum, chunk) => sum + chunk.byteLength / 4, 0);
		const stride = Math.max(1, Math.ceil(pairs / 1024));
		let position = this.phase++ % stride;
		const fullScale = 2 ** (format.bits - 1);
		for (const chunk of chunks) {
			const data = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			const length = Math.floor(chunk.byteLength / 4);
			for (; position < length; position += stride) {
				for (let component = 0; component < 2; component++) {
					const word = data.getInt16(position * 4 + component * 2, true);
					const signed = ((word >> format.shift) << (32 - format.bits)) >> (32 - format.bits);
					const value = Math.abs(signed) / fullScale;
					this.power += value * value;
					this.peak = Math.max(this.peak, value);
					if (value >= 0.98) this.clipped++;
					this.count++;
				}
			}
			position -= length;
		}
		if (now - this.started >= 250 && this.count) {
			this.latest = {
				timestamp: now,
				started: this.started,
				samples: this.count,
				rmsDbfs: 10 * Math.log10(Math.max(this.power / this.count, 1e-12)),
				peakDbfs: 20 * Math.log10(Math.max(this.peak, 1e-6)),
				clippedFraction: this.clipped / this.count,
			};
			this.started = now;
			this.count = this.power = this.peak = this.clipped = 0;
		}
	}

	get level(): RxLevel | null {
		return this.latest;
	}
}
