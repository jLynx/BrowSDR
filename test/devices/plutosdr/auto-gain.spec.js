import { afterEach, describe, expect, it, vi } from 'vitest';
import { reactive, nextTick } from 'vue';
import { PlutoRxLevel } from '@/devices/plutosdr/rx-level';
import { PlutoSdrDevice } from '@/devices/plutosdr/device';
import { parseSampleFormat } from '@/devices/plutosdr/context';
import { nextPlutoGain } from '@/radio/pluto-auto-gain';
import { autoGainMethods } from '@/app/radio/auto-gain';
import { createPluto, plutoXml } from './mock-iiod.js';

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const level = (rmsDbfs = -22, peakDbfs = -8, clippedFraction = 0) => ({
	started: Date.now() - 250,
	timestamp: Date.now(),
	samples: 800,
	rmsDbfs,
	peakDbfs,
	clippedFraction,
});

describe('Pluto native ADC level', () => {
	it.each([0, 4])('measures unaligned signed twelve-bit words with shift %s', (shift) => {
		const bytes = new Uint8Array(4001);
		const data = new DataView(bytes.buffer, 1);
		for (let offset = 0; offset < 4000; offset += 2) data.setInt16(offset, -1024 << shift, true);
		const meter = new PlutoRxLevel();
		meter.reset(1000);
		meter.observe([bytes.subarray(1)], parseSampleFormat(`le:S12/16>>${shift}`), 1250);
		expect(meter.level.rmsDbfs).toBeCloseTo(-6.0206);
		expect(meter.level.peakDbfs).toBeCloseTo(-6.0206);
		expect(meter.level.clippedFraction).toBe(0);
		for (let offset = 0; offset < 4000; offset += 2) data.setInt16(offset, -2048 << shift, true);
		meter.observe([bytes.subarray(1)], parseSampleFormat(`le:S12/16>>${shift}`), 1500);
		expect(meter.level.clippedFraction).toBe(1);
		meter.reset(1501);
		expect(meter.level).toBeNull();
	});
	it('bounds work for a maximum-rate transfer and combines split chunks without changing them', () => {
		const words = new Int16Array(124800).fill(256);
		const data = new Uint8Array(words.buffer);
		const meter = new PlutoRxLevel();
		meter.reset(1000);
		meter.observe([data.subarray(0, 1024), data.subarray(1024)], parseSampleFormat('le:S12/16>>0'), 1250);
		expect(meter.level.samples).toBeLessThanOrEqual(2048);
		expect(meter.level.rmsDbfs).toBeCloseTo(-18.0618);
		expect(words.every((value) => value === 256)).toBe(true);
	});
	it.each([0, 1])('delivers levels with IQ precision selection %s and clears them on RX2 switching and stop', async (precision) => {
		let now = 1000;
		vi.spyOn(Date, 'now').mockImplementation(() => (now += 250));
		const reset = vi.spyOn(PlutoRxLevel.prototype, 'reset');
		const { usb } = createPluto({ xml: plutoXml({ receivers: 2 }) });
		const device = new PlutoSdrDevice();
		await device.open(usb);
		await device.setGains({ 'IQ Precision': precision, 'Gain Mode': 0, RF: 40 });
		await device.startRx(() => {});
		expect(device.getRxLevel()).toMatchObject({ samples: expect.any(Number), rmsDbfs: expect.any(Number) });
		const resets = reset.mock.calls.length;
		await device.setGain('RX Channel', 1);
		expect(reset.mock.calls.length).toBeGreaterThan(resets);
		expect(device.getRxLevel()).not.toBeNull();
		await device.stopRx();
		expect(device.getRxLevel()).toBeNull();
		await device.close();
	});
});

it('adjusts RF gain with peak headroom, receiver preferences and band limits', () => {
	const gains = { RF: 40, 'Gain Mode': 0 };
	expect(nextPlutoGain(gains, level(-12, -0.1, 0.01), 'balanced', [0, 73]).gains.RF).toBe(34);
	expect(nextPlutoGain(gains, level(-45, -20), 'balanced', [0, 73]).gains.RF).toBe(43);
	expect(nextPlutoGain(gains, level(), 'balanced', [0, 73]).done).toBe(true);
	expect(nextPlutoGain(gains, level(), 'strong', [0, 73]).gains.RF).toBe(34);
	expect(nextPlutoGain({ RF: 62 }, level(-45, -20), 'sensitivity', [-10, 62]).reason).toBe('Gain limit reached');
	expect(nextPlutoGain({ RF: -10 }, level(-12, -0.1), 'balanced', [-10, 62]).gains.RF).toBe(-10);
});

function appWithLevel(readLevel = () => level()) {
	vi.useFakeTimers();
	return reactive({
		...autoGainMethods,
		autoGain: { active: false, status: '', level: null },
		gains: { RF: 40, 'Gain Mode': 2, 'RX Channel': 1 },
		radio: { centerFreq: 106.4, sampleRate: 7400000, frequencyShift: 0 },
		vfos: [{ enabled: false, volume: 0 }],
		running: true,
		connected: true,
		remoteMode: 'none',
		deviceCapabilities: { deviceType: 'plutosdr' },
		saveSetting: vi.fn(),
		$nextTick: nextTick,
		backend: {
			setGains: vi.fn().mockResolvedValue(undefined),
			setGain: vi.fn().mockResolvedValue(undefined),
			getRxLevel: vi.fn(readLevel),
			getDeviceCapabilities: vi.fn().mockResolvedValue({ gainControls: [{ name: 'RF', min: -10, max: 62 }] }),
		},
	});
}

describe('Pluto one-shot gain adjustment', () => {
	it('switches AGC to manual and holds settled RF gain without changing channel, tuning or muted audio', async () => {
		const app = appWithLevel();
		const run = app.autoSetGains();
		await vi.advanceTimersByTimeAsync(3000);
		await run;
		expect(app.autoGainSupported()).toBe(true);
		expect(app.autoGainControls()).toBe('RF gain in Manual mode');
		expect(app.backend.setGain.mock.calls).toEqual([['Gain Mode', 0]]);
		expect(app.gains).toEqual({ RF: 40, 'Gain Mode': 0, 'RX Channel': 1 });
		expect(app.radio.centerFreq).toBe(106.4);
		expect(app.vfos[0]).toEqual({ enabled: false, volume: 0 });
		expect(app.autoGain.status).toBe('Levels settled');
	});
	it('uses the firmware gain limit and preserves applied gain on cancellation', async () => {
		const app = appWithLevel(() => level(-45, -20));
		app.gains.RF = 61;
		const run = app.autoSetGains('sensitivity');
		await vi.advanceTimersByTimeAsync(600);
		app.cancelAutoGain();
		await vi.advanceTimersByTimeAsync(300);
		await run;
		expect(app.backend.setGain).toHaveBeenCalledWith('RF', 62);
		expect(app.gains.RF).toBe(62);
		expect(app.gains['Gain Mode']).toBe(0);
	});
	it('restores original AGC mode and gain when samples are missing', async () => {
		const app = appWithLevel(() => null);
		const run = app.autoSetGains();
		await vi.advanceTimersByTimeAsync(3000);
		await run;
		expect(app.backend.setGains.mock.calls.at(-1)).toEqual([{ RF: 40, 'Gain Mode': 2 }]);
		expect(app.gains['Gain Mode']).toBe(2);
		expect(app.autoGain.status).toContain('No fresh receiver samples');
	});
	it('stops adjusting if RX channel changes', async () => {
		const app = appWithLevel(() => level(-45, -20));
		const run = app.autoSetGains();
		await vi.advanceTimersByTimeAsync(100);
		app.gains['RX Channel'] = 0;
		await vi.advanceTimersByTimeAsync(300);
		await run;
		expect(app.backend.setGain.mock.calls).toEqual([['Gain Mode', 0]]);
		expect(app.autoGain.status).toBe('Adjustment cancelled');
	});
});
