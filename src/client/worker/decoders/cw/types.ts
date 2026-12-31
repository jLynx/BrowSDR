import type { VfoParams } from '@/worker/runtime/types';

/** Longest text one worker message may carry (the decoder's pending-text cap). */
export const CW_MESSAGE_TEXT_LIMIT = 256;

export interface CwStatus {
	/** Estimated sending speed from the adaptive dit length. */
	wpm: number;
	/** Keyed signal peak over the key-up noise floor. */
	snrDb: number;
	/** The detector currently sees a carrier (key down). */
	keyDown: boolean;
	/** A keyed signal is far enough above the noise to decode. */
	signal: boolean;
}

export interface CwMessage {
	type: 'cw';
	freq: number;
	/** Characters decoded since the previous message. */
	text: string;
	status: CwStatus;
}

export function isCwDecoding(params: Pick<VfoParams, 'mode' | 'cw'>): boolean {
	return params.mode === 'cw' && params.cw === true;
}
