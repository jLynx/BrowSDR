import type { RxLevel, AutoGainMode } from './types';
import { gainAdjustment, gainAdjustmentReason } from './auto-gain-level';

/** One RF gain control; use the selected receiver's firmware-reported limits. */
export function nextPlutoGain(gains: Record<string, number>, level: RxLevel, mode: AutoGainMode, limits: [number, number]) {
	const change = gainAdjustment(level, mode);
	const RF = Math.max(limits[0], Math.min(limits[1], Math.round(gains.RF + change)));
	const done = RF === gains.RF;
	return { gains: { RF, 'Gain Mode': 0 }, done, reason: gainAdjustmentReason(change, done, level) };
}
