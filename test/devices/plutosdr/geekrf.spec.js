import { expect, it, vi } from 'vitest';
import { PlutoSdrDevice, plutoBlockSamples } from '@/devices/plutosdr/device';
import { getAllCatalogFilters, lookupDevice } from '@/radio/device-catalog';
import { detectDevice } from '@/radio/sdr-device';
import { createPluto, plutoXml } from './mock-iiod.js';

it('includes the GeekRF IIO gadget in pairing and both driver catalogs, excluding DFU', () => {
	const usb = { vendorId: 0x0456, productId: 0xb671 };
	expect(getAllCatalogFilters()).toContainEqual(usb);
	expect(lookupDevice(usb)?.type).toBe('plutosdr');
	expect(detectDevice(usb)?.type).toBe('plutosdr');
	expect(lookupDevice({ vendorId: 0x0456, productId: 0xb674 })).toBeNull();
});

it('rejects a generic IIO gadget without the AD936x receiver', async () => {
	const { usb } = createPluto({ xml: plutoXml().replace('name="ad9361-phy"', 'name="unrelated-iio-device"') });
	usb.productId = 0xb671;
	const device = new PlutoSdrDevice();
	await expect(device.open(usb)).rejects.toThrow('has no AD936x receiver');
	await device.close();
});

it.each([2400000, 7800000])('uses interface 0 and packet-sized control reads while streaming large IQ blocks at %s SPS', async (rate) => {
	const fixture = createPluto({ xml: plutoXml({ receivers: 2 }) });
	const { usb, state, unread, pendingReads } = fixture;
	usb.productId = 0xb671;
	usb.configuration.interfaces = usb.configuration.interfaces.filter(({ alternate }) => alternate.interfaceName === 'IIO');
	usb.configuration.interfaces[0].interfaceNumber = 0;
	const read = usb.transferIn;
	usb.transferIn = vi.fn((endpoint, length) => {
		// Reproduce the GeekRF's failure on multi-packet control reads.
		if (endpoint === 1 && length > 512) throw new Error('Control read exceeds one USB packet');
		return read(endpoint, length);
	});
	const device = new PlutoSdrDevice();
	await device.open(usb);
	await device.setSampleRate(rate);
	await device.setGains({ 'RX Channel': 1, 'Gain Mode': 0, RF: 40 });
	let first;
	await device.startRx((data) => {
		first ??= data.slice();
	});
	await device.stopRx();
	expect(first).toBeInstanceOf(Int16Array);
	expect(first.length).toBe(plutoBlockSamples(rate) * 2);
	expect(state.opened.mask).toBe('0000000c');
	expect(state.controls).toContainEqual({ claim: 0 });
	expect(state.controls.filter(({ request }) => request !== undefined).every(({ index }) => index === 0)).toBe(true);
	expect(usb.transferIn.mock.calls.filter(([endpoint]) => endpoint === 2).slice(2, 5)).toEqual([
		[2, 512],
		[2, 512],
		[2, plutoBlockSamples(rate) * 4],
	]);
	expect(pendingReads(1)).toBe(0);
	expect(unread(1)).toBe(0);
	await device.close();
});
