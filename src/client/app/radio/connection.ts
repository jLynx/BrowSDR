import { appPath } from '@/platform/urls';
import { markRaw } from 'vue';
import { restoreDeviceGains } from './gain-settings';
import type { PairedSdr } from './types';
import { errorMessage, errorName } from '@/platform/errors';
import { normalizeFrequencyShiftMhz } from '@/radio/frequency-shift';
import type { AppInstance } from '@/app/core/receiver.types';
import * as Comlink from 'comlink';
import { restoreReplaySettings } from '@/app/replay/connection';
import { clearDecoderSources } from '@/app/core/decoder-state';

/** The six pager-decoder callbacks (POCSAG msg/status, GSC msg/status, FLEX
 * msg/status) as a tuple of individually Comlink-proxied functions, to be
 * SPREAD as top-level arguments into startRxStream. They must stay separate
 * top-level args: Comlink only transfers a callback it sees as a direct
 * argument, so wrapping them in a plain object triggers a structured-clone
 * DataCloneError on postMessage. */
function pagerProxies(app: AppInstance) {
	return [
		Comlink.proxy((vfoIndex: number, freq: number, msg: Parameters<AppInstance['_onPocsagMessage']>[2]) =>
			app._onPocsagMessage(vfoIndex, freq, msg),
		),
		Comlink.proxy((vfoIndex: number, freq: number, status: Parameters<AppInstance['_onPocsagStatus']>[2]) =>
			app._onPocsagStatus(vfoIndex, freq, status),
		),
		Comlink.proxy((vfoIndex: number, freq: number, msg: Parameters<AppInstance['_onGscMessage']>[2]) =>
			app._onGscMessage(vfoIndex, freq, msg),
		),
		Comlink.proxy((vfoIndex: number, freq: number, status: Parameters<AppInstance['_onGscStatus']>[2]) =>
			app._onGscStatus(vfoIndex, freq, status),
		),
		Comlink.proxy((vfoIndex: number, freq: number, msg: Parameters<AppInstance['_onFlexMessage']>[2]) =>
			app._onFlexMessage(vfoIndex, freq, msg),
		),
		Comlink.proxy((vfoIndex: number, freq: number, status: Parameters<AppInstance['_onFlexStatus']>[2]) =>
			app._onFlexStatus(vfoIndex, freq, status),
		),
	] as const;
}
import { getAllCatalogFilters, lookupDevice } from '@/radio/device-catalog';
import { localUsbIssue } from '@/platform/browser-capabilities';

export const connectionMethods = {
	async connect(this: AppInstance) {
		if (this.remoteMode === 'client' || this.workspace?.mode === 'client') return;
		this.usbCapabilityIssue = localUsbIssue();
		if (this.usbCapabilityIssue) {
			this.devicePicker.devices = [];
			this.devicePicker.show = true;
			return;
		}
		if (!this.backend) return;
		this._initAudioCtx(); // create AudioContext within user gesture

		// Get already-paired USB devices and filter to recognized SDR devices
		let allPaired: USBDevice[];
		try {
			allPaired = await navigator.usb.getDevices();
		} catch (error) {
			this.showMsg('USB access failed: ' + errorMessage(error));
			return;
		}
		const sdrDevices: PairedSdr[] = [];
		for (const device of allPaired) {
			const driver = lookupDevice(device);
			if (driver && !this.workspace?.isDeviceConnected(device)) {
				sdrDevices.push({
					device: markRaw(device),
					driverName: driver.name,
					productName: device.productName || '',
					deviceNumber: allPaired.indexOf(device) + 1,
				});
			}
		}

		this.devicePicker.devices = sdrDevices;
		// Keep development receivers reachable without opening a USB prompt first.
		// A slow getDevices() can expire activation; retain the explicit pairing button then.
		if (!import.meta.env.DEV && !sdrDevices.length && navigator.userActivation?.isActive !== false) {
			return this.pairNewDevice();
		}
		this.devicePicker.show = true;
	},

	async pairNewDevice(this: AppInstance) {
		if (this.remoteMode === 'client' || this.workspace?.mode === 'client') return;
		this.usbCapabilityIssue = localUsbIssue();
		if (this.usbCapabilityIssue) {
			this.devicePicker.show = true;
			return;
		}
		this.devicePicker.show = false;
		const device = await navigator.usb
			.requestDevice({
				filters: getAllCatalogFilters(),
			})
			.catch((error: unknown) => {
				if (errorName(error) !== 'NotFoundError') this.showMsg('USB access failed: ' + errorMessage(error));
				return null;
			});
		if (!device) return;
		await this.connectToDevice(device);
	},

	async connectToDevice(this: AppInstance, device: USBDevice) {
		this.devicePicker.show = false;
		if (this.workspace) return this.workspace.connectDevice(this, device);
		return this._connectToDevice(device);
	},
	async _connectToDevice(this: AppInstance, device: USBDevice, deviceIndex?: number) {
		this.connectionIssue = null;
		this.deviceInfoCollapsed = true;
		this.info.device = null;
		this.devicePicker.show = false;
		this.showMsg('Connecting...');
		try {
			const ok = await this.backend.open({
				vendorId: device.vendorId,
				productId: device.productId,
				serialNumber: device.serialNumber,
				deviceIndex,
			});
			if (ok) {
				this.connected = true;
				const info = await this.backend.info();
				this.info.boardName = info.name;
				this.info.device = info;

				// Populate device capabilities for dynamic UI
				const caps = await this.backend.getDeviceCapabilities();
				this.deviceCapabilities = caps;
				let retuned = '';
				if (caps) {
					const saved = !this.gainDeviceType || this.gainDeviceType === caps.deviceType ? this.gains : {};
					this.gains = restoreDeviceGains(caps, saved);
					this.gainDeviceType = caps.deviceType;

					// If current sample rate isn't in the device's supported list, pick the closest
					if (!caps.sampleRates.includes(this.radio.sampleRate)) {
						this.radio.sampleRate = caps.sampleRates[caps.sampleRates.length - 1];
					}
					retuned = fitTuningToDevice(this, caps.frequencyRange);
				}

				this.showMsg('Connected to ' + this.info.boardName + retuned);
				await this.startStream();
			} else {
				this.connectionIssue = { title: 'Unable to connect', message: 'Failed to open device.', href: '', linkLabel: '' };
				this.showMsg('Failed to open device.');
			}
		} catch (e) {
			const message = errorMessage(e);
			this.connectionIssue = {
				title: 'Unable to connect',
				message,
				href: lookupDevice(device)?.type === 'plutosdr' && message.includes('WinUSB') ? 'https://zadig.akeo.ie/' : '',
				linkLabel: 'Open Zadig driver installer',
			};
			console.error('SDR connection failed:', message);
			this.showMsg('Connect Error: ' + message);
		}
	},

	async connectMock(this: AppInstance) {
		if (!import.meta.env.DEV) return;
		this.devicePicker.show = false;
		if (this.workspace) return this.workspace.connectDevice(this, 'mock');
		return this._connectMock();
	},
	async _connectMock(this: AppInstance) {
		this.connectionIssue = null;
		this.deviceInfoCollapsed = true;
		this.info.device = null;
		if (!import.meta.env.DEV || !this.backend) return;
		this._initAudioCtx(); // create AudioContext within user gesture
		this.showMsg('Connecting Mock SDR...');
		try {
			const ok = await this.backend.open('mock');
			if (ok) {
				this.connected = true;
				const info = await this.backend.info();
				this.info.boardName = info.name;
				this.info.device = info;

				const caps = await this.backend.getDeviceCapabilities();
				this.deviceCapabilities = caps;
				if (caps) {
					const saved = this.gainDeviceType === caps.deviceType ? this.gains : {};
					this.gains = restoreDeviceGains(caps, saved);
					this.gainDeviceType = caps.deviceType;
				}

				this.showMsg('Connected to Mock SDR');
				await this.startStream();
			} else {
				this.showMsg('Failed to open Mock SDR.');
			}
		} catch (e) {
			this.showMsg('Mock Connect Error: ' + errorMessage(e));
		}
	},
	async disconnect(this: AppInstance) {
		if (this.workspace) {
			if (this.remoteMode === 'client') return this.workspace.disconnectRemote();
			return this.workspace.removeReceiver(this.receiverId);
		}
		return this._disconnectReceiver();
	},
	async _disconnectReceiver(this: AppInstance) {
		this.connectionIssue = null;
		this.deviceInfoCollapsed = true;
		this.info.device = null;
		this.stopBleScan();
		if (this.autoGain.active) this.cancelAutoGain();
		if (this.workspace) {
			this.stopWhisper();
			this._receiverTransport = this._webrtc = null;
			this.remoteMode = 'none';
			if (this.running) await this.togglePlay();
			await this.backend.close();
			restoreReplaySettings(this);
			this.connected = false;
			return;
		}
		if (this.remoteMode === 'client' && this._webrtc) {
			this._webrtc.close();
			this._webrtc = null;
			this.remoteMode = 'none';
			if (this.running) await this.togglePlay();
			this.connected = false;
			this.deviceCapabilities = null;
			this.showMsg('Disconnected from remote device');
			// Clear the URL
			window.history.replaceState({}, document.title, '/');
			return;
		}

		if (this.remoteMode === 'host' && this._webrtc) {
			this._webrtc.close();
			this._webrtc = null;
			this.remoteMode = 'none';
			this.remoteClients = [];
			this.showRemoteClientsDialog = false;
			this.showMsg('Remote sharing stopped');
		}

		if (this.running) await this.togglePlay();
		await this.backend.close();
		restoreReplaySettings(this);
		this.connected = false;
		this.deviceCapabilities = null;
		this.showMsg('Disconnected');
	},
	_releaseWakeLock(this: AppInstance) {
		if (this._wakeLock) {
			this._wakeLock.release().catch(() => {});
			this._wakeLock = null;
		}
	},
	async _acquireWakeLock(this: AppInstance) {
		if ('wakeLock' in navigator) {
			try {
				this._wakeLock = await navigator.wakeLock.request('screen');
			} catch (_) {
				/* Best-effort cleanup or optional capability; retain the current state if unavailable. */
			}
		}
	},
	async togglePlay(this: AppInstance, isRestart = false) {
		if (this._playChanging) return;
		this._playChanging = true;
		try {
			await this._togglePlay(isRestart);
		} finally {
			this._playChanging = false;
		}
	},
	async _togglePlay(this: AppInstance, isRestart = false) {
		if (this.running) {
			if (this.autoGain.active) this.cancelAutoGain();
			this.stopBleScan();
			await this.backend.stopRx();
			if (this.iqReplay) this.iqReplay.progress = (await this.backend.getIqReplayProgress()) ?? this.iqReplay.progress;
			this.running = false;
			if (this._statsTimer) {
				clearInterval(this._statsTimer);
				this._statsTimer = null;
			}
			this.dspStats = null;
			this._disposeAudioWorklet();
			if (this._mediaAudioEl) {
				this._mediaAudioEl.pause();
				if (this._mediaSource && this._mediaSource.readyState === 'open') {
					try {
						this._mediaSource.endOfStream();
					} catch (_) {
						/* Best-effort cleanup or optional capability; retain the current state if unavailable. */
					}
				}
				this._mediaSource = null;
				this._silentMp3Data = null;
				this._mediaAudioEl.src = '';
				this._mediaAudioEl.remove();
				this._mediaAudioEl = null;
			}
			if (this.audioCtx) {
				try {
					await this.audioCtx.close();
				} catch (_) {
					/* Best-effort cleanup or optional capability; retain the current state if unavailable. */
				}
				this.audioCtx = null;
				this.gainNode = null;
			}
			this._releaseWakeLock();
			if (this.workspace) this.workspace.updateMediaSession();
			else if ('mediaSession' in navigator) {
				navigator.mediaSession.playbackState = 'paused';
				navigator.mediaSession.setActionHandler('play', null);
				navigator.mediaSession.setActionHandler('pause', null);
				navigator.mediaSession.setActionHandler('stop', null);
			}
		} else {
			await this.startStream(isRestart);
		}
	},
	async startStream(this: AppInstance, _isRestart = false) {
		if (this.running) return;
		clearDecoderSources(this);
		const usbOnly = isUsbOnlyDiagnostic(this);
		this._initAudioCtx();
		this._resetAudioPlayback(true);

		this.initCanvas();
		if (usbOnly) this.fps = 0;

		// Set running=true synchronously so drawSpectrum() isn't blocked by the
		// `if (!this.running)` guard while we're awaiting startRxStream(). For
		// remote clients, WebRTC FFT chunks can arrive before that await resolves.
		this.running = true;

		const opts = {
			centerFreq: this.radio.centerFreq,
			frequencyShift: this.radio.frequencyShift,
			sampleRate: this.radio.sampleRate,
			fftSize: this.radio.fftSize,
			spectrumFps: this.display.spectrumFps,
			sharedChannelization: this.display.sharedChannelization,
			whisperEnabled: this.whisper.active && this.whisper.status === 'ready',
			gains: { ...this.gains },
		};

		try {
			await prepareReceiverAudio(this, usbOnly);
			await this.backend.startRxStream(
				opts,
				Comlink.proxy((spectrumData: Float32Array) => this.drawSpectrum(spectrumData)),
				Comlink.proxy((audioSamples: Float32Array, channels: 1 | 2 = 1) => this.playAudio(audioSamples, channels)),
				Comlink.proxy((vfoIndex: number, freq: number, samples: Float32Array) => this._feedWhisperVfo(vfoIndex, freq, samples)),
				...pagerProxies(this),
				Comlink.proxy((vfoIndex: number, freq: number, msg: Parameters<AppInstance['_onRdsMessage']>[2]) =>
					this._onRdsMessage(vfoIndex, freq, msg),
				),
				Comlink.proxy((vfoIndex: number, freq: number, status: Parameters<AppInstance['_onRdsStatus']>[2]) =>
					this._onRdsStatus(vfoIndex, freq, status),
				),
				Comlink.proxy((vfoIndex: number, status: Parameters<AppInstance['_onDsdStatus']>[1]) => this._onDsdStatus(vfoIndex, status)),
				Comlink.proxy((vfoIndex: number, freq: number, msg: Parameters<AppInstance['_onRtl433Message']>[2]) =>
					this._onRtl433Message(vfoIndex, freq, msg),
				),
				Comlink.proxy((index: number, freq: number, msg: Parameters<AppInstance['_onAdsbMessage']>[2]) =>
					this._onAdsbMessage(index, freq, msg),
				),
				Comlink.proxy((index: number, freq: number, msg: Parameters<AppInstance['_onAisMessage']>[2]) =>
					this._onAisMessage(index, freq, msg),
				),
				Comlink.proxy(this._onBleMessage.bind(this)),
				Comlink.proxy(this._onAcarsMessage.bind(this)),
				Comlink.proxy(this._onRadiosondeMessage.bind(this)),
				Comlink.proxy(this._onRtkMessage.bind(this)),
				Comlink.proxy(this._onAprsMessage.bind(this)),
				Comlink.proxy(this._onHdRadioMessage.bind(this)),
				Comlink.proxy(this._onCwMessage.bind(this)),
			);
		} catch (e) {
			console.error('Error starting RX stream:', e);
			try {
				await this.backend.stopRx();
			} catch {
				/* Best-effort cleanup or optional capability; retain the current state if unavailable. */
			}
			this.running = false;
			restoreStartupTuning(this, opts, e);
			return;
		}

		startReceiverStatsPolling.call(this, opts);

		await this._acquireWakeLock();
		if (usbOnly) return;
		if (this.workspace) this.workspace.updateMediaSession();
		else if ('mediaSession' in navigator) {
			navigator.mediaSession.metadata = new MediaMetadata({
				title: 'BrowSDR',
				artist: 'Receiving',
				artwork: [
					{ src: appPath('icon-96.png'), sizes: '96x96', type: 'image/png' },
					{ src: appPath('icon-192.png'), sizes: '192x192', type: 'image/png' },
					{ src: appPath('icon-512.png'), sizes: '512x512', type: 'image/png' },
				],
			});
			navigator.mediaSession.playbackState = 'playing';
			// Action handlers are REQUIRED for Chrome on Android to show the media notification.
			// Without at least play+pause registered, the notification never appears.
			navigator.mediaSession.setActionHandler('play', () => {
				if (this._mediaAudioEl) this._mediaAudioEl.play().catch(() => {});
				if (this.audioCtx?.state === 'suspended') this.audioCtx.resume().catch(() => {});
				navigator.mediaSession.playbackState = 'playing';
			});
			navigator.mediaSession.setActionHandler('pause', () => {
				// Don't actually pause — just keep showing the notification (user can stop from the UI)
				navigator.mediaSession.playbackState = 'playing';
			});
			navigator.mediaSession.setActionHandler('stop', () => {
				Promise.resolve(this.togglePlay()).catch((error: unknown) => console.error(error));
			});
		}

		await initializeStreamVfos(this);
	},
};

/** Allocate matching host/client slots after the stream creates its default VFO. */
async function initializeStreamVfos(receiver: AppInstance) {
	if (receiver.remoteMode === 'client') receiver._webrtc?.sendCommand({ type: 'resetRemoteVfos' });
	for (let i = 1; i < receiver.vfos.length; i++) {
		if (receiver.remoteMode === 'client') receiver._webrtc?.sendCommand({ type: 'addRemoteVfo' });
		await receiver.backend.addVfo();
	}
	receiver.toggleVfoCheckbox(0);
	for (let i = 0; i < receiver.vfos.length; i++) receiver.updateBackendVfoParams(i);
	if (receiver.remoteIqSupported) await receiver.applyRemoteDecoding();
}

function restoreStartupTuning(receiver: AppInstance, requested: { centerFreq: number; frequencyShift: number }, error: unknown) {
	const previous = receiver._confirmedTuning;
	let restored = false;
	if (previous && (previous.centerFreq !== requested.centerFreq || previous.frequencyShift !== requested.frequencyShift)) {
		Object.assign(receiver.radio, previous);
		receiver.applyZoomToEngine();
		receiver.saveSetting();
		restored = true;
	}
	receiver.showMsg('Error starting stream: ' + errorMessage(error) + (restored ? '. Restored the previous frequency.' : ''));
}

/**
 * Start a new connection inside the receiver's tunable range, moving the VFOs with the
 * center so they stay in band. Supported saved frequencies are kept.
 */
function fitTuningToDevice(receiver: AppInstance, range: [number, number] | undefined): string {
	if (!range) return '';
	const shift = normalizeFrequencyShiftMhz(receiver.radio.frequencyShift);
	const tuned = receiver.radio.centerFreq - shift;
	if (tuned >= range[0] / 1e6 && tuned <= range[1] / 1e6) return '';
	const [min, max] = [Math.ceil(range[0] / 1e6), Math.floor(range[1] / 1e6)];
	const delta = Math.min(max, Math.max(min, tuned)) - tuned;
	const move = (mhz: number) => Math.round((mhz + delta) * 1e6) / 1e6;
	receiver.radio.centerFreq = move(receiver.radio.centerFreq);
	for (const vfo of receiver.vfos) {
		vfo.freq = move(vfo.freq);
		vfo.displayFreq = receiver.formatFreq(vfo.freq);
	}
	return `; tuned to ${receiver.radio.centerFreq} MHz, inside its ${min}-${max} MHz range`;
}

function isUsbOnlyDiagnostic(receiver: AppInstance) {
	return receiver.deviceCapabilities?.deviceType === 'limesdr' && receiver.gains['Receive Mode'] === 1;
}

function startReceiverStatsPolling(this: AppInstance, tuning: { centerFreq: number; frequencyShift: number }) {
	this._confirmedTuning = { centerFreq: tuning.centerFreq, frequencyShift: tuning.frequencyShift };
	this._statsTimer = setInterval(() => {
		(async () => {
			if (this.backend && this.running) {
				// Remote clients receive squelch state via WebRTC 'squelchState'
				// commands (see remote.ts). Skip local polling so the host-provided
				// data isn't overwritten with stale all-false values from the mock backend.
				if (this.remoteMode === 'client' && !this.remoteIqActive) return;
				const stats = await this.backend.getDspStats();
				if (!this.running) return;
				this.dspStats = stats;
				if (this.dspStats && this.dspStats.squelchOpen) {
					const now = Date.now();
					const squelchStates = this.dspStats.squelchOpen.slice();
					for (let i = 0; i < squelchStates.length; i++) {
						if (squelchStates[i]) {
							this.vfoSquelchHangUntil[i] = now + 1000;
						} else if (this.vfoSquelchHangUntil[i] && now < this.vfoSquelchHangUntil[i]) {
							squelchStates[i] = true;
						}
					}
					this.vfoSquelchOpen = squelchStates;
					// ── Frequency activity tracker ──
					// Uses pre-hang squelch states for analog, decoded voice playback for DSD.
					updateReceiverActivity.call(this, now);
				}
				// ── Auto-squelch sample collection ──
				if (this.dspStats && this.dspStats.squelchDb) {
					for (let i = 0; i < this.dspStats.squelchDb.length; i++) {
						if (this.autoSquelchActive[i] && this.autoSquelchSamples[i]) {
							this.autoSquelchSamples[i].push(this.dspStats.squelchDb[i]);
						}
					}
				}
			}
		})().catch((error: unknown) => console.error(error));
	}, 500);
}

function updateReceiverActivity(this: AppInstance, now: number) {
	const rawOpen = this.dspStats?.squelchOpen ?? [];
	for (let i = 0; i < rawOpen.length; i++) {
		if (!this.vfoActivityStats[i]) {
			this.vfoActivityStats[i] = { count: 0, totalMs: 0, squelchOpenSince: null };
		}
		const stat = this.vfoActivityStats[i];
		// Only track activity for VFOs that are not muted
		if (rawOpen[i] && this.vfos[i]?.enabled) {
			if (stat.squelchOpenSince === null) {
				// Squelch just opened – start a new event
				stat.squelchOpenSince = now;
				stat.count++;
			}
		} else {
			if (stat.squelchOpenSince !== null) {
				// Squelch just closed – accumulate duration
				stat.totalMs += now - stat.squelchOpenSince;
				stat.squelchOpenSince = null;
			}
		}
	}
	// Bump reactive tick so sortedVfoActivity recomputes
	this.activityNow = now;
}

async function prepareReceiverAudio(receiver: AppInstance, usbOnly: boolean): Promise<void> {
	if (!usbOnly) await receiver._prepareAudioWorklet();
	receiver._resetAudioPlayback(true);
}
