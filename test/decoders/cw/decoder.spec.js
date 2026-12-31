import { describe, expect, it } from 'vitest';
import { CwDecoder } from '@/worker/decoders/cw/decoder';
import { textToMorse } from '@/worker/decoders/cw/morse';

const RATE = 3000;

/** Seeded PRNG so noisy cases are repeatable. */
function random(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

/** Key text as on/off durations in dits, with standard (or Farnsworth) spacing. */
function keying(text, charGap = 3, wordGap = 7) {
	const units = [];
	for (const word of text.split(' ').filter(Boolean)) {
		for (const char of word.match(/<[A-Z]+>|./g)) {
			// '_' is a beacon's long steady carrier.
			if (char === '_') units.push([true, 100], [false, 1]);
			else for (const element of textToMorse(char)) units.push([true, element === '.' ? 1 : 3], [false, 1]);
			units[units.length - 1][1] = charGap;
		}
		units[units.length - 1][1] = wordGap;
	}
	return units;
}

/** Complex baseband of a keyed carrier at `offset` Hz plus noise band-limited like the
 * VFO's 200 Hz CW filter; `snrDb` is carrier power over noise power in that channel. */
function cwIq(text, { wpm = 20, offset = 30, snrDb = 40, seed = 1, charGap, wordGap, lead = 0.5 } = {}) {
	const dit = 1.2 / wpm;
	const units = [[false, lead / dit], ...keying(text, charGap, wordGap), [false, 2 / dit]];
	const total = Math.round(units.reduce((sum, [, d]) => sum + d * dit * RATE, 0));
	const iq = new Float32Array(total * 2);
	const noise = bandNoise(total, seed, 10 ** (-snrDb / 20));
	let n = 0;
	let envelope = 0;
	for (const [on, d] of units) {
		const end = n + Math.round(d * dit * RATE);
		for (; n < end && n < total; n++) {
			// 5 ms raised edges, as from a shaped transmitter keying filter.
			envelope += ((on ? 1 : 0) - envelope) * 0.07;
			const phase = (2 * Math.PI * offset * n) / RATE;
			iq[2 * n] = envelope * Math.cos(phase) + noise[2 * n];
			iq[2 * n + 1] = envelope * Math.sin(phase) + noise[2 * n + 1];
		}
	}
	return iq;
}

/** Complex Gaussian noise through four one-pole 100 Hz low-pass stages, scaled to `rms`. */
function bandNoise(count, seed, rms) {
	const rand = random(seed);
	const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
	const alpha = 1 - Math.exp((-2 * Math.PI * 100) / RATE);
	const stages = new Float64Array(8);
	const out = new Float32Array(count * 2);
	let power = 0;
	for (let n = 0; n < count; n++) {
		for (let c = 0; c < 2; c++) {
			let value = gauss();
			for (let s = 0; s < 4; s++) value = stages[c * 4 + s] += (value - stages[c * 4 + s]) * alpha;
			out[2 * n + c] = value;
			power += value * value;
		}
	}
	const scale = rms / Math.sqrt(power / count || 1);
	for (let i = 0; i < out.length; i++) out[i] *= scale;
	return out;
}

function decode(iq, chunk = 256) {
	const decoder = new CwDecoder();
	let text = '';
	for (let i = 0; i < iq.length / 2; i += chunk) {
		const part = iq.subarray(i * 2, Math.min(iq.length, (i + chunk) * 2));
		decoder.process(part, part.length / 2, RATE);
		text += decoder.takeText();
	}
	return { text: text.trim(), decoder };
}

const MESSAGE = 'CQ CQ DE N0CALL N0CALL K';

describe('CW decoder', () => {
	it.each([5, 12, 20, 30, 45, 60])('decodes %i WPM and learns the speed', (wpm) => {
		const { text, decoder } = decode(cwIq(`${MESSAGE} ${MESSAGE}`, { wpm }));
		expect(text).toContain(MESSAGE);
		expect(decoder.getStatus().wpm).toBeGreaterThanOrEqual(wpm * 0.85);
		expect(decoder.getStatus().wpm).toBeLessThanOrEqual(wpm * 1.15);
	});

	it('decodes digits, punctuation and prosigns', () => {
		expect(decode(cwIq('RST 599 5NN QTH PARIS, FB? 73 = <SK>', { wpm: 25 })).text).toBe('RST 599 5NN QTH PARIS, FB? 73 = <SK>');
	});

	it('decodes a weak noisy signal anywhere in the CW passband', () => {
		for (const offset of [-90, 0, 90]) {
			expect(decode(cwIq(MESSAGE, { wpm: 18, offset, snrDb: 12, seed: offset + 100 })).text).toBe(MESSAGE);
		}
	});

	it('produces no text from noise alone', () => {
		for (const seed of [1, 2, 3]) expect(decode(cwIq('', { snrDb: 0, seed, lead: 20 })).text).toBe('');
	});

	it('is independent of chunk boundaries', () => {
		const iq = cwIq(MESSAGE, { wpm: 28, snrDb: 20 });
		expect(decode(iq, 7).text).toBe(decode(iq, 4096).text);
	});

	it('follows a speed change and keeps Farnsworth spacing as single spaces', () => {
		const slow = cwIq('VVV TEST', { wpm: 15 });
		const fast = cwIq('PARIS PARIS', { wpm: 35, lead: 0 });
		const joined = new Float32Array(slow.length + fast.length);
		joined.set(slow);
		joined.set(fast, slow.length);
		expect(decode(joined).text).toBe('VVV TEST PARIS PARIS');
		expect(decode(cwIq('PARIS QTH', { wpm: 20, charGap: 5, wordGap: 12 })).text).toBe('PARIS QTH');
	});

	it('decodes a beacon that holds its carrier between identifications', () => {
		// ZL1VHF style: long carrier, identification, long carrier; starts mid-carrier.
		expect(decode(cwIq('_ZL1VHF_ZL1VHF_ZL1VHF_', { wpm: 9, lead: 0, snrDb: 25 })).text).toBe('ZL1VHF ZL1VHF ZL1VHF');
	});

	it('suppresses keying while gated by squelch', () => {
		const decoder = new CwDecoder();
		const iq = cwIq(MESSAGE);
		decoder.process(iq, iq.length / 2, RATE, true);
		expect(decoder.takeText()).toBe('');
	});
});
