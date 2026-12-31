import type {
	RdsCallback,
	RdsStatusCallback,
	Rtl433Callback,
	DsdCallback,
	AdsbCallback,
	AisCallback,
	RadiosondeCallback,
	RtkCallback,
	BleCallback,
	AcarsCallback,
	AprsCallback,
	HdRadioCallback,
	CwCallback,
} from '@/worker/runtime/callbacks.types';
import { routeHdRadioMessage } from '@/worker/decoders/hd-radio/routing';
import { routeCwMessage } from '@/worker/decoders/cw/routing';
import type { DspOutput } from '@/worker/runtime/dsp-messages.types';
import type { VfoParams, VfoState } from '@/worker/runtime/types';
import type { Backend } from '@/worker/runtime/backend';
import { AUDIO_QUEUE_CAPACITY } from './audio-queue';
import { deviceIqFormat, iqComponentBytes } from '@/radio/iq/format';
import { IqDispatcher } from './iq-dispatch';
const SAB_POOL_SIZE = 64;
export function initializeVfoWorkers(
	backend: Backend,
	centerFreq: number,
	rtl433Callback: Rtl433Callback | null,
	rdsCallback: RdsCallback | null,
	rdsStatusCallback: RdsStatusCallback | null,
	dsdStatusCallback: DsdCallback | null,
	sampleRate: number,
	adsbCallback: AdsbCallback | null = null,
	aisCallback: AisCallback | null = null,
	bleCallback: BleCallback | null = null,
	acarsCallback: AcarsCallback | null = null,
	radiosondeCallback: RadiosondeCallback | null = null,
	rtkCallback: RtkCallback | null = null,
	aprsCallback: AprsCallback | null = null,
	hdRadioCallback: HdRadioCallback | null = null,
	cwCallback?: CwCallback | null,
) {
	// Free any existing DDCs and timers
	if (backend.ddcs)
		backend.ddcs.forEach((d) => {
			try {
				d.free();
			} catch (_) {
				/* Best-effort cleanup or optional capability; retain the current state if unavailable. */
			}
		});
	if (backend._perfInterval) {
		clearInterval(backend._perfInterval);
		backend._perfInterval = undefined;
	}

	// Initialize dynamic VFO arrays (start with one VFO)
	const defaultVfoParams: VfoParams = {
		freq: centerFreq,
		mode: 'wfm',
		enabled: false,
		deEmphasis: '50us',
		squelchEnabled: false,
		squelchLevel: -100.0,
		lowPass: true,
		highPass: false,
		bandwidth: 150000,
		volume: 50,
		pocsag: false,
		rds: false,
		rdsRegion: 'eu',
	};
	backend.vfoParams = [{ ...defaultVfoParams }];

	initializeIqPool(backend);

	const makeVfoState = (): VfoState => ({
		squelchOpen: false,
		squelchDb: -120,
		pocsagDecoder: null,
		rdsDecoder: null,
		audioQueue: new Float32Array(AUDIO_QUEUE_CAPACITY),
		audioQueueLen: 0,
	});
	backend.vfoStates = [makeVfoState()];
	backend.dspWorkers = [];

	const spawnWorker = (index: number, params: VfoParams): Worker => {
		const worker = new globalThis.Worker(new URL('../dsp-worker.ts', import.meta.url), { type: 'module' });
		worker.onmessage = (e: MessageEvent<DspOutput>) =>
			routeLocalWorkerMessage(
				backend,
				worker,
				e.data,
				rtl433Callback,
				rdsCallback,
				rdsStatusCallback,
				dsdStatusCallback,
				adsbCallback,
				aisCallback,
				bleCallback,
				acarsCallback,
				radiosondeCallback,
				rtkCallback,
				aprsCallback,
				hdRadioCallback,
				cwCallback,
			);
		worker.postMessage({
			type: 'init',
			sampleRate: sampleRate,
			centerFreq: centerFreq,
			params: params,
			sabs: typeof SharedArrayBuffer !== 'undefined' ? backend.sharedIqPools : null,
		});
		return worker;
	};
	backend.dspWorkers.push(spawnWorker(0, backend.vfoParams[0]));

	backend._makeVfoState = makeVfoState;
	backend._spawnWorker = spawnWorker;
	backend._sampleRate = sampleRate;
	backend._centerFreq = centerFreq;
	return SAB_POOL_SIZE;
}

export function routeLocalWorkerMessage(
	backend: Backend,
	worker: Worker,
	msg: DspOutput,
	rtl433Callback: Rtl433Callback | null,
	rdsCallback: RdsCallback | null,
	rdsStatusCallback: RdsStatusCallback | null,
	dsdStatusCallback: DsdCallback | null,
	adsbCallback: AdsbCallback | null = null,
	aisCallback: AisCallback | null = null,
	bleCallback: BleCallback | null = null,
	acarsCallback: AcarsCallback | null = null,
	radiosondeCallback: RadiosondeCallback | null = null,
	rtkCallback: RtkCallback | null = null,
	aprsCallback: AprsCallback | null = null,
	hdRadioCallback: HdRadioCallback | null = null,
	cwCallback?: CwCallback | null,
) {
	if (
		routePacketMessage(
			backend,
			worker,
			msg,
			bleCallback,
			aisCallback,
			adsbCallback,
			acarsCallback,
			radiosondeCallback,
			rtkCallback,
			aprsCallback,
		)
	)
		return;
	if (msg.type === 'rtl433_event' || msg.type === 'rtl433_status') {
		routeSensorMessage(backend, worker, msg, rtl433Callback);
		return;
	}
	if (routeHdRadioMessage(backend, worker, msg, hdRadioCallback)) return;
	if (routeCwMessage(backend, worker, msg, cwCallback)) return;
	if (msg.type === 'audio') {
		const currentIndex = backend.dspWorkers!.indexOf(worker);
		if (currentIndex === -1) return;
		backend._handleWorkerAudio!(currentIndex, msg);
		return;
	}
	if (routeRdsMessages(backend, worker, msg, rdsCallback, rdsStatusCallback)) return;
	if (msg.type === 'dsd_status') {
		const currentIndex = backend.dspWorkers!.indexOf(worker);
		if (currentIndex === -1) return;
		if (dsdStatusCallback) dsdStatusCallback(currentIndex, msg.status);
	} else routeWorkerDiagnostics(backend, worker, msg);
}

function routeRdsMessages(
	backend: Backend,
	worker: Worker,
	msg: DspOutput,
	rdsCallback: RdsCallback | null,
	rdsStatusCallback: RdsStatusCallback | null,
): boolean {
	if (msg.type === 'rds') {
		const currentIndex = backend.dspWorkers!.indexOf(worker);
		if (currentIndex === -1) return true;
		const params = backend.vfoParams![currentIndex];
		if (rdsCallback && params) rdsCallback(currentIndex, params.freq, msg.msg);
		return true;
	}
	if (msg.type === 'rds_status') {
		const currentIndex = backend.dspWorkers!.indexOf(worker);
		if (currentIndex === -1) return true;
		const params = backend.vfoParams![currentIndex];
		if (rdsStatusCallback && params) rdsStatusCallback(currentIndex, params.freq, msg.status);
		return true;
	}
	return false;
}

function routeSensorMessage(
	backend: Backend,
	worker: Worker,
	msg: Extract<DspOutput, { type: 'rtl433_event' | 'rtl433_status' }>,
	rtl433Callback: Rtl433Callback | null,
) {
	if (msg.type === 'rtl433_event' || msg.type === 'rtl433_status') {
		const currentIndex = backend.dspWorkers!.indexOf(worker);
		const params = backend.vfoParams![currentIndex];
		if (currentIndex >= 0 && params && params.freq === msg.freq && (msg.type === 'rtl433_status' || params.rtl433)) {
			rtl433Callback?.(currentIndex, params.freq, msg);
		}
		return;
	}
}

function routeAdsbMessage(
	backend: Backend,
	worker: Worker,
	msg: Extract<DspOutput, { type: 'adsb' }>,
	callback: AdsbCallback | null,
): void {
	const index = backend.dspWorkers!.indexOf(worker);
	const params = backend.vfoParams?.[index];
	if (params && params.freq === msg.freq && params.adsb) callback?.(index, params.freq, msg);
}

function routeAisMessage(backend: Backend, worker: Worker, msg: Extract<DspOutput, { type: 'ais' }>, callback: AisCallback | null): void {
	const index = backend.dspWorkers!.indexOf(worker);
	const params = backend.vfoParams?.[index];
	if (params?.ais && params.freq === msg.freq) callback?.(index, params.freq, msg);
}

function routeAcarsMessage(
	backend: Backend,
	worker: Worker,
	msg: Extract<DspOutput, { type: 'acars' }>,
	callback: AcarsCallback | null,
): void {
	const index = backend.dspWorkers!.indexOf(worker);
	const params = backend.vfoParams?.[index];
	if (params?.acars && params.freq === msg.freq) callback?.(index, params.freq, msg);
}

function routePacketMessage(
	backend: Backend,
	worker: Worker,
	msg: DspOutput,
	callback: BleCallback | null,
	aisCallback: AisCallback | null,
	adsbCallback: AdsbCallback | null,
	acarsCallback: AcarsCallback | null,
	radiosondeCallback: RadiosondeCallback | null,
	rtkCallback: RtkCallback | null,
	aprsCallback: AprsCallback | null,
): boolean {
	if (msg.type === 'rtk') return routeToVfo(backend, worker, msg, 'rtk', rtkCallback);
	if (msg.type === 'aprs') return routeToVfo(backend, worker, msg, 'aprs', aprsCallback);
	if (msg.type === 'radiosonde') return routeToVfo(backend, worker, msg, 'radiosonde', radiosondeCallback);
	if (msg.type === 'acars') {
		routeAcarsMessage(backend, worker, msg, acarsCallback);
		return true;
	}
	if (msg.type === 'ais') {
		routeAisMessage(backend, worker, msg, aisCallback);
		return true;
	}
	if (msg.type === 'adsb') {
		routeAdsbMessage(backend, worker, msg, adsbCallback);
		return true;
	}
	if (msg.type !== 'ble') return false;
	return routeToVfo(backend, worker, msg, 'ble', callback);
}

/** Deliver telemetry only while the worker still serves a VFO decoding the reported frequency. */
function routeToVfo<T extends { freq: number }>(
	backend: Backend,
	worker: Worker,
	msg: T,
	decoder: 'aprs' | 'radiosonde' | 'rtk' | 'ble',
	callback: ((index: number, freq: number, msg: T) => void) | null,
): true {
	const index = backend.dspWorkers!.indexOf(worker);
	const params = backend.vfoParams?.[index];
	if (params?.[decoder] && params.freq === msg.freq) callback?.(index, params.freq, msg);
	return true;
}

function routeWorkerDiagnostics(backend: Backend, worker: Worker, msg: DspOutput): void {
	if (msg.type === 'error') {
		console.error(`[DSP Worker ${backend.dspWorkers!.indexOf(worker)}] Error:`, msg.error);
		return;
	}
	if (msg.type !== 'dsp_debug_log') return;
	if (!import.meta.env.DEV) return;
	const currentIndex = backend.dspWorkers!.indexOf(worker);
	if (currentIndex !== -1) console[msg.level](`[DSP VFO ${currentIndex + 1}] ${msg.message}`);
}

function initializeIqPool(backend: Backend) {
	const MAX_USB_SAMPLES = 131072;
	const SHARED_IQ_CAPACITY = MAX_USB_SAMPLES * 2 * iqComponentBytes(deviceIqFormat(backend.device?.sampleFormat));
	backend._iqDispatcher?.dispose();

	backend.sharedIqPools = [];
	backend.sharedIqViews = [];
	for (let i = 0; i < SAB_POOL_SIZE; i++) {
		const pool = typeof SharedArrayBuffer !== 'undefined' ? new SharedArrayBuffer(SHARED_IQ_CAPACITY) : new ArrayBuffer(SHARED_IQ_CAPACITY);
		backend.sharedIqPools.push(pool);
		backend.sharedIqViews.push(new Int8Array(pool));
	}
	backend._iqDispatcher = new IqDispatcher(backend.sharedIqViews);
}
