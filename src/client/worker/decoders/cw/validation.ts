import { isRecord } from '@/platform/data';
import { CW_MESSAGE_TEXT_LIMIT, type CwMessage } from './types';

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export function validCwMessage(value: unknown): value is CwMessage {
	if (!isRecord(value) || value.type !== 'cw' || !finite(value.freq) || !isRecord(value.status)) return false;
	const status = value.status;
	return (
		typeof value.text === 'string' &&
		value.text.length <= CW_MESSAGE_TEXT_LIMIT &&
		/^[ -~]*$/.test(value.text) &&
		finite(status.wpm) &&
		finite(status.snrDb) &&
		typeof status.keyDown === 'boolean' &&
		typeof status.signal === 'boolean'
	);
}
