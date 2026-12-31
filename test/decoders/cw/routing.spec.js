import { afterEach, describe, expect, it, vi } from 'vitest';
import * as remoteBackend from '@/worker/streams/remote-clients';
import { routeLocalWorkerMessage } from '@/worker/streams/vfo-workers';
import { isReceiverCommand } from '@/remote/validation';
import { needsSlice } from '@/remote/iq/plan';
import { CwStream } from '@/worker/decoders/cw/stream';

afterEach(() => vi.unstubAllGlobals());
const params = { freq: 7.03, mode: 'cw', bandwidth: 200, enabled: false, cw: true };
const message = { type: 'cw', freq: params.freq, text: 'CQ', status: { wpm: 20, snrDb: 18, keyDown: false, signal: true } };

describe('CW decoder routing', () => {
	it('routes local text only while the worker is still decoding CW on that frequency', () => {
		const worker = {};
		const callback = vi.fn();
		const backend = { dspWorkers: [worker], vfoParams: [params] };
		const send = () =>
			routeLocalWorkerMessage(backend, worker, message, null, null, null, null, null, null, null, null, null, null, null, null, callback);
		send();
		expect(callback).toHaveBeenCalledWith(0, params.freq, message);
		for (const patch of [{ freq: 7.04 }, { mode: 'usb' }, { cw: false }]) {
			backend.vfoParams[0] = { ...params, ...patch };
			send();
		}
		expect(callback).toHaveBeenCalledOnce();
	});
	it('forwards a muted remote client CW channel and validates its payload', async () => {
		vi.stubGlobal(
			'Worker',
			class {
				postMessage = vi.fn();
				terminate = vi.fn();
			},
		);
		const backend = { _sampleRate: 2000000, _centerFreq: 7.1, sharedIqPools: [new ArrayBuffer(32)] };
		for (const [name, method] of Object.entries(remoteBackend)) backend[name] = method.bind(backend);
		const received = vi.fn();
		backend.setRemoteHostCwCallback(received);
		await backend.addRemoteClient('alice');
		await backend.setRemoteVfoParams('alice', 0, params);
		backend._remoteClients.get('alice').workers[0].onmessage({ data: message });
		expect(received).toHaveBeenCalledWith('alice', 0, params.freq, message);
		const command = { type: 'cw', vfoIndex: 0, freq: params.freq, msg: message };
		expect(isReceiverCommand(command)).toBe(true);
		for (const patch of [{ text: 'x'.repeat(257) }, { text: '\u0007' }, { status: { ...message.status, wpm: 'fast' } }])
			expect(isReceiverCommand({ ...command, msg: { ...message, ...patch } })).toBe(false);
	});
	it('keeps a muted CW decoder supplied with IQ but ignores other modes', () => {
		expect(needsSlice(params)).toBe(true);
		expect(needsSlice({ ...params, mode: 'usb' })).toBe(false);
		const post = vi.fn();
		const stream = new CwStream(post);
		const iq = new Float32Array(600);
		stream.configure({ ...params, mode: 'usb' });
		stream.process({ ...params, mode: 'usb' }, iq, 300, 3000, false);
		expect(post).not.toHaveBeenCalled();
		stream.configure(params);
		stream.process(params, iq, 300, 3000, false);
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'cw', freq: params.freq, text: '' }));
	});
});
