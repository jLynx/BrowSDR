import type { AppInstance } from '@/app/core/receiver.types';
import { isCwDecoding, type CwMessage } from '@/worker/decoders/cw/types';

/** Enough scrollback for a few minutes of fast CW without unbounded growth. */
const MAX_CW_TEXT = 2000;

export const cwMethods = {
	setCwDecoding(this: AppInstance, index: number, enabled: boolean): void {
		const vfo = this.vfos[index];
		if (!vfo) return;
		vfo.cw = enabled;
		if (!enabled) this.cw.status[index] = null;
		this.updateBackendVfoParams(index);
	},
	clearCwText(this: AppInstance, index: number): void {
		this.cw.text[index] = '';
	},
	_onCwMessage(this: AppInstance, index: number, frequency: number, message: CwMessage): void {
		const vfo = this.vfos[index];
		if (!this.running || !vfo || !isCwDecoding(vfo) || vfo.freq !== frequency || message.freq !== frequency) return;
		this.cw.status[index] = message.status;
		if (message.text) this.cw.text[index] = ((this.cw.text[index] ?? '') + message.text).slice(-MAX_CW_TEXT);
	},
};
