import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlutoSdrDevice } from '@/devices/plutosdr/device';
import { IiodPipe } from '@/devices/plutosdr/iiod';
import { createPluto } from './mock-iiod.js';

afterEach(() => vi.useRealTimers());

describe('PlutoSDR USB setup failures', () => {
	it('identifies the command and pipe when a USB transfer fails', async () => {
		const error = new Error('A transfer error has occurred.');
		error.name = 'NetworkError';
		const usb = {
			transferOut: vi.fn().mockResolvedValue({ status: 'ok', bytesWritten: 9 }),
			transferIn: vi.fn().mockRejectedValue(error),
		};
		const pipe = new IiodPipe(usb, { pipeId: 1, inEndpoint: 7, outEndpoint: 5, packetSize: 512 });
		await expect(pipe.command('VERSION\r\n')).rejects.toThrow('VERSION on USB pipe 1 failed: A transfer error has occurred.');
	});

	it.each(['open', 'claimInterface', 'controlTransferOut', 'selectConfiguration'])(
		'reports a pending %s instead of hanging',
		async (method) => {
			vi.useFakeTimers();
			const { usb } = createPluto();
			if (method === 'selectConfiguration') usb.configuration = null;
			usb[method] = vi.fn(() => new Promise(() => {}));
			const device = new PlutoSdrDevice();
			const failed = expect(device.open(usb)).rejects.toThrow(/timed out.*WinUSB.*IIO interface only/);
			await vi.advanceTimersByTimeAsync(5000);
			await failed;
			expect(usb[method]).toHaveBeenCalledTimes(1);
		},
	);

	it('explains access denial and completes cleanup even when USB close stays pending', async () => {
		vi.useFakeTimers();
		const { usb } = createPluto();
		usb.claimInterface = vi.fn().mockRejectedValue(new Error('Access denied'));
		usb.close = vi.fn(() => new Promise(() => {}));
		const device = new PlutoSdrDevice();
		await expect(device.open(usb)).rejects.toThrow(/Access denied.*WinUSB.*Interface 5/);
		const closed = device.close();
		await vi.advanceTimersByTimeAsync(1000);
		await closed;
		expect(usb.close).toHaveBeenCalledOnce();
	});

	it.each(['NotFoundError', 'NetworkError'])('suggests checking the driver when claiming fails with %s', async (name) => {
		const { usb } = createPluto();
		const error = new Error('Unable to claim interface');
		error.name = name;
		usb.claimInterface = vi.fn().mockRejectedValue(error);
		await expect(new PlutoSdrDevice().open(usb)).rejects.toThrow(/If it is missing or not WinUSB.*Zadig.*IIO interface only/);
	});

	it('keeps USB-port guidance for setup transfer errors after claiming, without blaming the driver', async () => {
		const { usb } = createPluto();
		const error = new Error('A transfer error has occurred');
		error.name = 'NetworkError';
		usb.controlTransferOut = vi.fn().mockRejectedValue(error);
		const failed = await new PlutoSdrDevice().open(usb).catch((failure) => failure);
		expect(failed.message).toContain('try a different PC USB port');
		expect(failed.message).not.toContain('WinUSB');
	});
});
