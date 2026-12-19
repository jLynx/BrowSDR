import { describe, expect, it } from 'vitest';
import { PlutoSdrDevice, plutoBlockSamples } from '@/devices/plutosdr/device';
import { createPluto, plutoXml, rawSample } from './mock-iiod.js';

async function connected(options = {}) {
	const fixture = createPluto({ xml: plutoXml({ receivers: 2 }), ...options });
	const device = new PlutoSdrDevice();
	await device.open(fixture.usb);
	return { ...fixture, device };
}

function writesTo(state, channel, attribute) {
	return state.writes
		.filter(({ key }) => key === `iio:device0 INPUT voltage${channel} ${attribute}`)
		.map(({ value }) => new TextDecoder().decode(value).replace(/\0$/, ''));
}

describe('PlutoSDR receiver selection', () => {
	it('offers RX1/RX2 only when the firmware exposes the second IQ pair and gain controls', async () => {
		const { device } = await connected();
		expect(device.gainControls.find(({ name }) => name === 'RX Channel')).toMatchObject({ labels: ['RX1', 'RX2'], default: 0 });
		await device.close();
		const single = await connected({ xml: plutoXml() });
		expect(single.device.gainControls.some(({ name }) => name === 'RX Channel')).toBe(false);
		await expect(single.device.setGain('RX Channel', 1)).rejects.toThrow('unsupported RX channel 2');
		await single.device.close();
	});

	it.each([-1, 2, 0.5])('rejects invalid channel %s before changing USB state', async (channel) => {
		const { device, state } = await connected();
		const commands = state.commands.length;
		await expect(device.setGain('RX Channel', channel)).rejects.toThrow('unsupported RX channel');
		expect(state.commands).toHaveLength(commands);
		await device.close();
	});

	it.each([2400000, 6000000, 7400000, 7800000])('streams RX2 with native IQ and the same transfer size at %s SPS', async (rate) => {
		const { device, state, pendingReads, unread } = await connected();
		await device.setGains({ 'RX Channel': 1, 'Gain Mode': 0, RF: 70 });
		await device.setSampleRate(rate);
		let first;
		await device.startRx((data) => {
			first ??= data.slice();
		});
		await device.stopRx();
		expect(state.opened).toMatchObject({ mask: '0000000c', samples: plutoBlockSamples(rate) });
		expect(first).toBeInstanceOf(Int16Array);
		expect(first.length).toBe(plutoBlockSamples(rate) * 2);
		expect(Array.from(first.subarray(0, 2))).toEqual(rawSample(0).map((value) => -value * 16));
		expect(writesTo(state, 1, 'gain_control_mode')).toEqual(['manual']);
		expect(writesTo(state, 1, 'hardwaregain')).toEqual(['62']);
		expect(writesTo(state, 0, 'sampling_frequency')).toContain(String(rate));
		expect(writesTo(state, 0, 'hardwaregain')).toEqual([]);
		expect(pendingReads(1)).toBe(0);
		expect(unread(1)).toBe(0);
		await device.close();
	});

	it('switches a running receiver and back without changing tuning, rate or resetting USB endpoints', async () => {
		const { device, state } = await connected();
		await device.setFrequency(100e6);
		await device.setGains({ 'Gain Mode': 0, RF: 50 });
		let blocks = 0;
		await device.startRx(() => blocks++);
		const before = blocks;
		const controls = state.controls.length;
		await device.setGain('RX Channel', 1);
		expect(blocks).toBeGreaterThan(before);
		expect(state.opened.mask).toBe('0000000c');
		expect(writesTo(state, 1, 'gain_control_mode')).toEqual(['manual']);
		expect(writesTo(state, 1, 'hardwaregain')).toEqual(['50']);
		await device.setGain('RX Channel', 0);
		expect(state.opened.mask).toBe('00000003');
		expect(state.attributes.get('iio:device0 OUTPUT altvoltage0 frequency')).toBe('100000000');
		expect(state.commands.filter(({ line }) => line.startsWith('OPEN ')).map(({ line }) => line.split(' ').at(-1))).toEqual([
			'00000003',
			'0000000c',
			'00000003',
		]);
		expect(state.controls).toHaveLength(controls);
		await device.stopRx();
		await device.close();
	});

	it('restores the previous receiver and callback when the new channel rejects its gain mode', async () => {
		const { device, state } = await connected({ replies: { 'WRITE iio:device0 INPUT voltage1 gain_control_mode manual': -22 } });
		await device.setGains({ 'Gain Mode': 0, RF: 50 });
		let blocks = 0;
		await device.startRx(() => blocks++);
		const before = blocks;
		await expect(device.setGain('RX Channel', 1)).rejects.toThrow('EINVAL');
		expect(state.opened.mask).toBe('00000003');
		expect(blocks).toBeGreaterThan(before);
		expect(state.attributes.get('iio:device0 INPUT voltage0 hardwaregain')).toBe('50');
		await device.stopRx();
		await device.close();
	});
});
