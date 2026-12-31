import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { textToMorse } from '@/worker/decoders/cw/morse';

const binary = readFileSync(new URL('../../../wasm/dsp/pkg/browsdr_dsp_bg.wasm', import.meta.url));
vi.mock('/wasm/dsp/browsdr_dsp.js', async () => {
	const dsp = await vi.importActual('../../../wasm/dsp/pkg/browsdr_dsp.js');
	const wasm = dsp.initSync({ module: binary });
	return { ...dsp, default: async () => wasm };
});
afterEach(() => vi.unstubAllGlobals());

const RATE = 1e6;
const CENTER = 7.0;

/** Wideband IQ with a carrier at `freq` MHz keyed with `text` at `wpm`, plus a little noise. */
function keyedCarrier(text, freq, wpm = 20) {
	const dit = 1.2 / wpm;
	const units = [[false, 0.5 / dit]];
	for (const word of text.split(' ')) {
		for (const char of word) {
			for (const element of textToMorse(char)) units.push([true, element === '.' ? 1 : 3], [false, 1]);
			units[units.length - 1][1] = 3;
		}
		units[units.length - 1][1] = 7;
	}
	units.push([false, 1 / dit]);
	const total = Math.round(units.reduce((sum, [, d]) => sum + d * dit * RATE, 0));
	const iq = new Float32Array(total * 2);
	const step = (2 * Math.PI * (freq - CENTER) * 1e6) / RATE;
	let state = 1;
	const noise = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5) * 0.02;
	let n = 0;
	let envelope = 0;
	for (const [on, d] of units) {
		for (const end = n + Math.round(d * dit * RATE); n < end && n < total; n++) {
			envelope += ((on ? 0.1 : 0) - envelope) * 0.0014;
			iq[2 * n] = envelope * Math.cos(step * n) + noise();
			iq[2 * n + 1] = envelope * Math.sin(step * n) + noise();
		}
	}
	return iq;
}

describe('CW decoding in the DSP worker with real WASM', () => {
	it('decodes a keyed carrier from the muted CW VFO channel and ignores an adjacent one', async () => {
		vi.resetModules();
		const messages = [];
		vi.stubGlobal('self', { postMessage: (message) => messages.push(message) });
		await import('@/worker/dsp-worker');
		const send = (data) => self.onmessage({ data });
		const params = { freq: 7.03, mode: 'cw', bandwidth: 200, enabled: false, squelchEnabled: false, cw: true };
		await send({ type: 'init', sampleRate: RATE, centerFreq: CENTER, params });
		const iq = keyedCarrier('CQ TEST', 7.03);
		const adjacent = keyedCarrier('5555 5555', 7.0308, 30);
		for (let i = 0; i < iq.length; i++) iq[i] += adjacent[i] ?? 0;
		const chunk = 131072;
		for (let offset = 0, chunkId = 0; offset < iq.length; offset += chunk, chunkId++) {
			const samples = iq.slice(offset, offset + chunk);
			await send({ type: 'process', params, iqFormat: 'float32', chunkLen: samples.length, chunk: samples.buffer, chunkId });
		}
		const cw = messages.filter((message) => message.type === 'cw');
		expect(cw.every((message) => message.freq === params.freq)).toBe(true);
		expect(
			cw
				.map((message) => message.text)
				.join('')
				.trim(),
		).toBe('CQ TEST');
		expect(cw.at(-1).status.wpm).toBeCloseTo(20, -1);
	}, 30000);
});
