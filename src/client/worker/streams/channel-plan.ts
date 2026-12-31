import type { SharedBand, ChannelPlan } from './types';
import { IF_RATES } from '@/worker/runtime/constants';
import type { VfoParams } from '@/worker/runtime/types';
import { sidebandOffsetHz } from '@/worker/decoders/ssb';
import { rtl433SampleRate } from '@/worker/decoders/rtl433';

export function planSharedBands(sampleRate: number, centerFreq: number, params: VfoParams[], enabled: boolean): ChannelPlan {
	const active = params
		.map((value, index) => ({ value, index }))
		.filter(
			({ value }) =>
				value.enabled ||
				value.mode === 'hdradio' ||
				value.pocsag ||
				value.gsc ||
				value.flex ||
				value.adsb ||
				value.ais ||
				value.radiosonde ||
				value.rtk ||
				value.ble ||
				value.acars ||
				value.aprs ||
				value.rtl433 ||
				(value.rds && value.mode === 'wfm') ||
				(value.cw && value.mode === 'cw'),
		);
	const direct = active.map(({ index }) => index);
	const fallback = { ratio: 1, sampleRate, bands: [], direct };
	if (!enabled || active.length < 3 || sampleRate < 4000000) return fallback;
	let ratio = 1;
	while (ratio < 32 && sampleRate / (ratio * 2) >= 1500000) ratio *= 2;
	if (ratio === 1) return fallback;
	const bandRate = sampleRate / ratio;
	const bands = new Map<number, SharedBand>();
	const remaining: number[] = [];
	for (const { value, index } of active) {
		const width = channelWidth(value, sampleRate);
		const offset = (value.freq - centerFreq) * 1000000 + sidebandOffsetHz(value.mode, value.bandwidth);
		const centerBin = Math.round(offset / (bandRate / 2)) * (8192 / (ratio * 2));
		const bandOffset = (centerBin * sampleRate) / 8192;
		if (
			!Number.isFinite(offset) ||
			Math.abs(offset) + width / 2 > sampleRate / 2 ||
			Math.abs(offset - bandOffset) + width / 2 > bandRate * 0.35 ||
			Math.abs(bandOffset) + bandRate / 2 > sampleRate / 2
		) {
			remaining.push(index);
			continue;
		}
		let band = bands.get(centerBin);
		if (!band) {
			band = { centerBin, centerFreq: centerFreq + bandOffset / 1000000, vfos: [] };
			bands.set(centerBin, band);
		}
		band.vfos.push(index);
	}
	if (active.length - remaining.length < 3) return fallback;
	return { ratio, sampleRate: bandRate, bands: [...bands.values()], direct: remaining };
}

function channelWidth(value: VfoParams, sampleRate: number): number {
	return Math.max(
		value.bandwidth || 150000,
		IF_RATES[value.mode] || sampleRate,
		value.rtl433 ? rtl433SampleRate(value.rtl433SampleRate) : 0,
		value.adsb ? 2000000 : 0,
		value.ais ? 48000 : 0,
		value.radiosonde ? 48000 : 0,
		value.rtk ? (value.rtkFollowHops || value.rtkProfile === 'auto' || value.rtkProfile === 'scan' ? sampleRate : 1000000) : 0,
		value.ble ? 2000000 : 0,
		value.acars ? 48000 : 0,
		value.aprs ? 48000 : 0,
	);
}
