import type { AppInstance } from '@/app/core/receiver.types';
import type { Vfo } from '@/app/core/types';
import { makeDefaultVfo, MODE_DEFAULTS } from '@/app/core/constants';
import { isValidDisplayFrequencyMhz, minimumDisplayFrequencyMhz } from '@/radio/frequency-shift';
import { resetDiscoveryFollowers } from '@/app/decoders/rtk/discovery/followers';

function rtkEnabled(vfo: Vfo, inBandwidth: boolean): boolean {
	return !!vfo.rtk && (vfo.rtkProfile === 'scan' || inBandwidth);
}

export const vfoMethods = {
	clearInactiveSoloAudio(this: AppInstance) {
		if (this.soloAudioVfo && !this.activeAudioVfos.some((item) => item.vfo === this.soloAudioVfo)) {
			this.soloAudioVfo = null;
			this.updateAllBackendVfoParams();
		}
	},
	toggleSoloAudio(this: AppInstance, index: number) {
		const vfo = this.vfos[index];
		if (!vfo?.enabled) return;
		this.soloAudioVfo = this.soloAudioVfo === vfo ? null : vfo;
		this.updateAllBackendVfoParams();
	},
	toggleVfoCheckbox(this: AppInstance, index: number) {
		if (!this.vfos[index].enabled && this.soloAudioVfo === this.vfos[index]) {
			this.soloAudioVfo = null;
			this.updateAllBackendVfoParams();
		}
		const anyEnabled = this.vfos.some((v) => v.enabled);
		if (anyEnabled) {
			this._initAudioCtx();
		} else {
			// Intentional silence must not become a playback gap on unmute.
			this._resetAudioPlayback();
		}
		// When muting a VFO, flush any partially-filled whisper buffer so the
		// recording doesn't hang waiting for samples that will never arrive.
		if (!this.vfos[index].enabled && this._whisperVfoStates?.[index]?.bufLen > 0) {
			this._flushWhisperVfoBuf(index);
		}
		this.updateBackendVfoParams(index);
	},
	applyVfoFreq(this: AppInstance, e: Event, index: number) {
		const vfo = this.vfos[index];
		vfo.focused = false;
		const val = parseFloat(vfo.displayFreq);
		if (!isNaN(val)) {
			this.validateAndApplyVfoFreq(index, val);
		} else {
			vfo.displayFreq = this.formatFreq(vfo.freq);
		}
		(e.target as HTMLElement).blur();
	},
	applyModeDefaults(this: AppInstance, index: number) {
		const vfo = this.vfos[index];
		const d = MODE_DEFAULTS[vfo.mode] || MODE_DEFAULTS.nfm;
		if (vfo.mode === 'raw') {
			vfo.bandwidth = this.radio.sampleRate;
		} else {
			vfo.bandwidth = d.bandwidth;
		}
		vfo.snapInterval = d.snapInterval;
		vfo.deEmphasis = d.deEmphasis;
		vfo.squelchEnabled = false;
		vfo.squelchLevel = -100.0;
		vfo.noiseReduction = false;
		vfo.stereo = false;
		vfo.lowPass = d.lowPass;
		vfo.highPass = false;
	},
	updateBackendVfoParams(this: AppInstance, index: number) {
		const vfo = this.vfos[index];
		if (!vfo) return;
		// Disabling the scout ends its allocation session, including while reception is stopped.
		if (!vfo.rtk || vfo.rtkProfile !== 'scan') resetDiscoveryFollowers(this, vfo);
		if (this.backend && this.running) {
			// Force-disable VFOs that are outside the tunable bandwidth
			// to prevent the DSP from processing out-of-range frequencies
			const inBandwidth = this.isFreqInBandwidth(vfo.freq);
			const params = {
				freq: vfo.freq,
				mode: vfo.mode,
				hdProgram: vfo.hdProgram,
				enabled: vfo.enabled && inBandwidth,
				bandwidth: vfo.bandwidth,
				deEmphasis: vfo.deEmphasis,
				squelchEnabled: vfo.squelchEnabled,
				squelchLevel: vfo.squelchLevel,
				noiseReduction: vfo.noiseReduction,
				stereo: vfo.stereo,
				lowPass: vfo.lowPass,
				highPass: vfo.highPass,
				rds: vfo.rds && inBandwidth,
				rdsRegion: vfo.rdsRegion,
				volume: vfo.volume,
				audioMuted: !!this.soloAudioVfo && this.soloAudioVfo !== vfo,
				pocsag: vfo.pocsag,
				// Plain clone: vfo.pocsagCharset is a Vue reactive proxy, which
				// cannot be structured-cloned by Comlink's postMessage (throws
				// DataCloneError and aborts the whole params update → no audio).
				pocsagCharset: vfo.pocsagCharset ? { ...vfo.pocsagCharset } : undefined,
				pocsagMode: vfo.pocsagMode,
				pocsagSecondGuess: vfo.pocsagSecondGuess,
				gsc: vfo.gsc,
				gscSecondGuess: vfo.gscSecondGuess,
				flex: vfo.flex,
				// Plain clone (same reactive-proxy reason as pocsagCharset above).
				flexCharset: vfo.flexCharset ? { ...vfo.flexCharset } : undefined,
				adsb: vfo.adsb && inBandwidth,
				ais: vfo.ais && inBandwidth,
				radiosonde: vfo.radiosonde && inBandwidth,
				rtk: rtkEnabled(vfo, inBandwidth),
				rtkProfile: vfo.rtkProfile,
				rtkClockPpm: vfo.rtkClockPpm,
				rtkFollowHops: vfo.rtkFollowHops,
				rtkFollowSource: vfo.rtkFollowSource,
				rtkScanStart: vfo.rtkScanStart,
				rtkScanEnd: vfo.rtkScanEnd,
				ble: vfo.ble && inBandwidth,
				acars: vfo.acars && inBandwidth,
				aprs: vfo.aprs && inBandwidth,
				cw: vfo.cw,
				rtl433: vfo.rtl433 && inBandwidth,
				rtl433SampleRate: vfo.rtl433SampleRate,
				rtl433Protocols: vfo.rtl433Protocols,
			};

			if (this.remoteMode === 'client' && this._webrtc) {
				// Keep the client decoder and the host's matching stream slot in sync.
				this.sendRemoteVfo(index, params);
			} else {
				Promise.resolve(this.backend.setVfoParams(index, params)).catch((error: unknown) => console.error(error));
			}
		}
	},
	async addVfo(this: AppInstance) {
		const newVfo = makeDefaultVfo(this.radio.centerFreq);
		await appendVfo(this, newVfo, true);
	},
	async addRtkTrackingVfo(this: AppInstance, frequency: number, source: string) {
		const vfo = {
			...makeDefaultVfo(frequency),
			mode: 'nfm',
			bandwidth: 12500,
			snapInterval: 0,
			deEmphasis: 'none',
			rtk: true,
			rtkProfile: 'auto' as const,
			rtkFollowSource: source,
		};
		await appendVfo(this, vfo, false);
	},
	isFreqInBandwidth(this: AppInstance, freq: number): boolean {
		const halfBw = this.radio.sampleRate / 2e6;
		return (
			isValidDisplayFrequencyMhz(freq, this.radio.frequencyShift) &&
			freq >= this.radio.centerFreq - halfBw &&
			freq <= this.radio.centerFreq + halfBw
		);
	},

	findCenterForAllVfos(this: AppInstance, newFreq: number, vfoIndex: number): number | null {
		const freqs: number[] = [];
		for (let i = 0; i < this.vfos.length; i++) {
			freqs.push(i === vfoIndex ? newFreq : this.vfos[i].freq);
		}
		const min = Math.min(...freqs);
		const max = Math.max(...freqs);
		const span = this.radio.sampleRate / 1e6;
		if (max - min <= span) {
			return (max + min) / 2;
		}
		return null;
	},

	findBestCenterForSubset(
		this: AppInstance,
		newFreq: number,
		vfoIndex: number,
	): { centerFreq: number; included: number[]; excluded: number[] } {
		const span = this.radio.sampleRate / 1e6;
		const entries: Array<{ index: number; freq: number }> = [];
		for (let i = 0; i < this.vfos.length; i++) {
			entries.push({ index: i, freq: i === vfoIndex ? newFreq : this.vfos[i].freq });
		}
		entries.sort((a, b) => a.freq - b.freq);

		let bestIncluded: number[] = [];
		let bestCenter = newFreq;

		// Try every possible window that includes newFreq
		for (let i = 0; i < entries.length; i++) {
			// Window starts at entries[i].freq - small epsilon
			const windowMin = entries[i].freq;
			const windowMax = windowMin + span;
			// Check if newFreq is in this window
			if (newFreq < windowMin || newFreq > windowMax) continue;
			const included: number[] = [];
			for (const e of entries) {
				if (e.freq >= windowMin && e.freq <= windowMax) {
					included.push(e.index);
				}
			}
			if (included.length > bestIncluded.length) {
				bestIncluded = included;
				// Center the window on the actual VFOs that fit
				const incFreqs = included.map((idx) => entries.find((e) => e.index === idx)!.freq);
				bestCenter = (Math.min(...incFreqs) + Math.max(...incFreqs)) / 2;
			}
		}

		const excluded = entries.map((e) => e.index).filter((i) => !bestIncluded.includes(i));
		return { centerFreq: bestCenter, included: bestIncluded, excluded };
	},

	validateAndApplyVfoFreq(this: AppInstance, index: number, newFreq: number) {
		const vfo = this.vfos[index];
		const previousFreq = vfo.freq;
		if (!isValidDisplayFrequencyMhz(newFreq, this.radio.frequencyShift)) {
			vfo.displayFreq = this.formatFreq(previousFreq);
			this.showMsg('Frequency must be at or above ' + minimumDisplayFrequencyMhz(this.radio.frequencyShift) + ' MHz');
			return;
		}

		// Case 1: Already within bandwidth — apply directly
		if (this.isFreqInBandwidth(newFreq)) {
			vfo.freq = newFreq;
			vfo.displayFreq = this.formatFreq(newFreq);
			this.updateBackendVfoParams(index);
			return;
		}

		// Case 2: Client mode with locked center frequency — clamp and warn
		if (this.remoteMode === 'client' && this.locks.centerFreq) {
			const halfBw = this.radio.sampleRate / 2e6;
			const minBw = Math.max(minimumDisplayFrequencyMhz(this.radio.frequencyShift), this.radio.centerFreq - halfBw);
			const maxBw = this.radio.centerFreq + halfBw;
			const clamped = Math.max(minBw, Math.min(maxBw, newFreq));
			vfo.freq = clamped;
			vfo.displayFreq = this.formatFreq(clamped);
			this.updateBackendVfoParams(index);
			this.showMsg('VFO frequency clamped — center frequency is locked by host');
			return;
		}

		// Case 3: Try to fit all VFOs by adjusting center frequency
		const newCenter = this.findCenterForAllVfos(newFreq, index);
		if (newCenter !== null) {
			vfo.freq = newFreq;
			vfo.displayFreq = this.formatFreq(newFreq);
			this.radio.centerFreq = newCenter;
			this.updateAllBackendVfoParams();
			return;
		}

		// Case 4: Can't fit all VFOs — show conflict dialog
		const bestSubset = this.findBestCenterForSubset(newFreq, index);

		const optionA = {
			centerFreq: bestSubset.centerFreq,
			description: `Includes ${bestSubset.included.length} of ${this.vfos.length} VFOs (VFO ${bestSubset.excluded.map((i: number) => i + 1).join(', ')} outside bandwidth)`,
		};

		// Option B: center on just this VFO — only offer if different from option A
		const allOthersExcluded = bestSubset.included.length === 1 && bestSubset.included[0] === index;
		const optionB = allOthersExcluded
			? null
			: {
					centerFreq: newFreq,
					description: `Only VFO ${index + 1} in bandwidth`,
					excludedVfos: this.vfos.map((_, i) => i).filter((i: number) => i !== index),
				};

		this.vfoConflictDialog = {
			show: true,
			vfoIndex: index,
			requestedFreq: newFreq,
			previousFreq,
			optionA,
			optionB,
		};
	},

	updateAllBackendVfoParams(this: AppInstance) {
		for (let i = 0; i < this.vfos.length; i++) {
			this.updateBackendVfoParams(i);
		}
	},

	resolveVfoConflict(this: AppInstance, choice: 'a' | 'b' | 'cancel') {
		const d = this.vfoConflictDialog;
		if (choice === 'a' && d.optionA) {
			const vfo = this.vfos[d.vfoIndex];
			vfo.freq = d.requestedFreq;
			vfo.displayFreq = this.formatFreq(d.requestedFreq);
			this.radio.centerFreq = d.optionA.centerFreq;
			this.updateAllBackendVfoParams();
		} else if (choice === 'b' && d.optionB) {
			const vfo = this.vfos[d.vfoIndex];
			vfo.freq = d.requestedFreq;
			vfo.displayFreq = this.formatFreq(d.requestedFreq);
			this.radio.centerFreq = d.optionB.centerFreq;
			this.updateAllBackendVfoParams();
		} else {
			// Cancel — revert displayFreq
			const vfo = this.vfos[d.vfoIndex];
			vfo.displayFreq = this.formatFreq(d.previousFreq);
		}
		d.show = false;
	},

	autoSquelch(this: AppInstance, index: number) {
		if (!this.running || index < 0 || index >= this.vfos.length) return;

		// Start collecting squelchDb samples
		this.autoSquelchActive[index] = true;
		this.autoSquelchSamples[index] = [];

		this.showMsg('Sampling noise floor...');

		// Collect for ~1.5 seconds (stats poll is 500ms, so we get ~3 samples)
		setTimeout(() => {
			this.autoSquelchActive[index] = false;
			const samples = this.autoSquelchSamples[index];
			if (!samples || samples.length === 0) {
				this.showMsg('Auto squelch failed — no samples collected');
				return;
			}

			// Use median for robustness against brief signal spikes
			samples.sort((a: number, b: number) => a - b);
			const median = samples[Math.floor(samples.length / 2)];

			// Set squelch level 6 dB above noise floor
			const level = Math.min(0, Math.max(-100, median + 6));

			const vfo = this.vfos[index];
			vfo.squelchLevel = Math.round(level * 10) / 10; // round to 0.1 dB
			vfo.squelchEnabled = true;
			this.updateBackendVfoParams(index);

			this.showMsg(`Squelch set to ${vfo.squelchLevel.toFixed(1)} dB (noise floor: ${median.toFixed(1)} dB)`);
		}, 1500);
	},

	async removeVfo(this: AppInstance, index: number) {
		if (this.vfos.length <= 1) return;
		const removedSolo = this.soloAudioVfo === this.vfos[index];
		if (removedSolo) this.soloAudioVfo = null;
		this.vfos.splice(index, 1);
		removeDecoderState(this, index);
		if (this.backend && this.running) {
			if (this.remoteMode === 'client' && this._webrtc) {
				this._webrtc.sendCommand({ type: 'removeRemoteVfo', index });
				await this.backend.removeVfo(index);
				this.remoteIqKeys = [];
				this.remoteIqRevisions = [];
				this.updateAllBackendVfoParams();
			} else {
				await this.backend.removeVfo(index);
			}
		}
		if (this.activeVfoIndex >= this.vfos.length) {
			this.activeVfoIndex = this.vfos.length - 1;
		}
		if (removedSolo) this.updateAllBackendVfoParams();
	},
};

async function appendVfo(receiver: AppInstance, vfo: ReturnType<typeof makeDefaultVfo>, select: boolean): Promise<void> {
	receiver.vfos.push(vfo);
	if (receiver.backend && receiver.running) {
		if (receiver.remoteMode === 'client' && receiver._webrtc) {
			receiver._webrtc.sendCommand({ type: 'addRemoteVfo' });
			await receiver.backend.addVfo();
		} else {
			try {
				await receiver.backend.addVfo();
			} catch (error) {
				const index = receiver.vfos.indexOf(vfo);
				if (index >= 0) receiver.vfos.splice(index, 1);
				throw error;
			}
		}
		const index = receiver.vfos.indexOf(vfo);
		if (index >= 0) receiver.updateBackendVfoParams(index);
	}
	if (select) receiver.activeVfoIndex = receiver.vfos.indexOf(vfo);
	if (receiver.vfos.length >= 5 && !receiver.view.locked && !receiver.view.autoLockDisabled) {
		receiver.view.locked = true;
		receiver.showMsg('Display auto-locked (5 or more VFOs)');
	}
}

/** Per-VFO decoder telemetry is index-aligned with `vfos`. */
function removeDecoderState(receiver: AppInstance, index: number): void {
	receiver.hdRadioStatus?.splice(index, 1);
	receiver.cw?.status.splice(index, 1);
	receiver.cw?.text.splice(index, 1);
	receiver.rtl433?.status.splice(index, 1);
	receiver.ble?.status.splice(index, 1);
	receiver.rtk.frames.splice(index, 1);
	receiver.rtk.frequencies.splice(index, 1);
	for (const decoder of [receiver.adsb, receiver.ais, receiver.radiosonde, receiver.rtk, receiver.acars, receiver.aprs]) {
		decoder?.status.splice(index, 1);
		decoder?.sources.splice(index, 1);
	}
}
