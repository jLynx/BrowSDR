import { HdRadioStream } from './decoders/hd-radio/stream';
import { BleStream } from './decoders/ble/stream';
import { AisStream } from './decoders/ais';
import { RadiosondeStream } from './decoders/radiosonde';
import { RtkStream } from './decoders/rtk/stream';
import { AcarsStream } from './decoders/acars';
import { AprsStream } from './decoders/aprs';
import { CwStream } from './decoders/cw/stream';
import { isCwDecoding } from './decoders/cw/types';
import { SharedBandPool } from './streams/shared-band-pool';
import { errorMessage } from '@/platform/errors';
import init, {
	DspProcessor as RawDspProcessor,
	SharedChannelizer,
	set_panic_hook,
	alloc_iq_buffer,
	alloc_float_buffer,
} from '/wasm/dsp/browsdr_dsp.js';
import { RationalResampler } from './streams/dsp-pipeline';
import { sidebandOffsetHz } from './decoders/ssb';
import { measureSquelch, demodulateAnalogAudio } from './streams/analog-demod';
import { DSDStream } from './decoders/dsd/dsd-stream';
import type { DSDStatus } from './decoders/dsd/types';
import { RDSDecoder } from './decoders/rds';
import type { RdsStatus } from './decoders/types';
import { LatestStatus } from './runtime/latest-status';
import { AdsbStream } from './decoders/adsb';
import { Rtl433Stream } from './decoders/rtl433';
import type { InitOutput } from '/wasm/dsp/browsdr_dsp.js';
import type { DspInput } from './runtime/dsp-messages.types';
import type { VfoParams } from './runtime/types';
import { PagerLegs } from './streams/pager-legs';
import { IqSliceExtractor, emitIqSlice } from '@/remote/iq/extractor';
import { IF_RATES, AUDIO_RATE } from './runtime/constants';
import { needsSlice as needsVfoInput } from '@/remote/iq/plan';
import { createInputProcessor } from './streams/input/processor';
import { copyInputPayload } from './streams/input/payload';

const inputDsp = createInputProcessor(RawDspProcessor);
const { Processor: DspProcessor } = inputDsp;

if (import.meta.env.DEV) {
	for (const level of ['log', 'warn', 'error'] as const) {
		const original = console[level].bind(console);
		console[level] = (...values: unknown[]) => {
			original(...values);
			self.postMessage({ type: 'dsp_debug_log', level, message: values.map(String).join(' ') });
		};
	}
}

// --- Worker State ---
let wasmInitPromise: Promise<void> | null = null;
let _wasm: InitOutput;
let ddc: RawDspProcessor;
let vfoState: {
	dcAvg: number;
	carrierAgcGain: number;
	deemphPrev: number;
	deemphRight: number;
	stereo?: boolean;
	deEmphasis?: string;
	agcGain: number;
	ssbPhase: number;
	audioResampler: RationalResampler | null;
	currentIfRate: number;
	scratchBuf: Float32Array;
	audioTarget: Float32Array;
	squelchOpen: boolean;
	squelchDb?: number;
	lastMode?: string;
};
let sharedIqPtr = 0;
let sharedSabViews: Int8Array[] | null = null;
let rdsDdc: RawDspProcessor | null = null;
let rdsPrevPhase = 0;
let rdsDecoder: InstanceType<typeof RDSDecoder> | null = null;
/**
 * Independent FM channel legs, one per enabled pager protocol, each a DDC at
 * that protocol's own RX bandwidth so POCSAG/GSC/FLEX are each filtered to the
 * width their modulation needs instead of sharing the main VFO bandwidth.
 * Initialized once the WASM module is ready (needs the DspProcessor class).
 */
let pagerLegs: PagerLegs | null = null;
let sharedFloatPtr = 0;
let inputIsFloat = false;
let inputUsesBandCenter = false;
let inputCenterFreq = 100;
let channelizer: SharedChannelizer | undefined;
let channelKey = '';
let channelChunkId: number | undefined;
let configuredParams = '';
const bandPool = typeof SharedArrayBuffer === 'undefined' ? undefined : new SharedBandPool();
let hdRadio: HdRadioStream;
let rtl433: Rtl433Stream;
let adsb: AdsbStream;
let ais: AisStream;
let radiosonde: RadiosondeStream;
let rtk: RtkStream;
let ble: BleStream;
let acars: AcarsStream;
let aprs: AprsStream;
let sliceExtractor: IqSliceExtractor;
const cw = new CwStream((message) => self.postMessage(message));

async function startup(): Promise<void> {
	if (!wasmInitPromise) {
		wasmInitPromise = init()
			.then((w) => {
				_wasm = w;
				sliceExtractor = new IqSliceExtractor(RawDspProcessor, w.memory);
				hdRadio = new HdRadioStream(DspProcessor, _wasm.memory, (message) => self.postMessage(message));
				rtl433 = new Rtl433Stream(DspProcessor, _wasm.memory, (message) => self.postMessage(message));
				adsb = new AdsbStream(DspProcessor, _wasm.memory, (message) => self.postMessage(message));
				ble = new BleStream(DspProcessor, _wasm.memory, (message) => self.postMessage(message));
				ais = new AisStream(DspProcessor, _wasm.memory, (message) => self.postMessage(message));
				radiosonde = new RadiosondeStream(DspProcessor, _wasm.memory, (message) => self.postMessage(message));
				rtk = new RtkStream(DspProcessor, _wasm.memory, (message) => self.postMessage(message));
				acars = new AcarsStream(DspProcessor, _wasm.memory, (message) => self.postMessage(message));
				aprs = new AprsStream(DspProcessor, _wasm.memory, (message) => self.postMessage(message));
				set_panic_hook();
				pagerLegs = new PagerLegs(DspProcessor, IF_RATES.nfm, {
					inputIsFloat: () => inputIsFloat,
					floatPtr: () => sharedFloatPtr,
					iqPtr: () => sharedIqPtr,
					wasmMemory: () => _wasm.memory.buffer,
					post: (message, transfer) => self.postMessage(message, { transfer }),
					onError: (error, chunkId) => self.postMessage({ type: 'error', error, chunkId }),
				});

				// Allocate Wasm memory for this sub-module
				const MAX_USB_SAMPLES = 131072;
				sharedIqPtr = alloc_iq_buffer(MAX_USB_SAMPLES * 4);
				sharedFloatPtr = alloc_float_buffer(MAX_USB_SAMPLES * 2);
				console.log('DSP Worker: Wasm Initialized. IQ Buffer Ptr:', sharedIqPtr);
			})
			.catch((err: unknown) => {
				console.error('DSP Worker: Wasm Init Failed:', err);
			});
	}
	await wasmInitPromise;
}

let systemSampleRate = 2000000;

// DSD decoder state (per-worker, one DSD decoder per VFO)
let dsdStream: DSDStream | null = null;
const dsdStatus = new LatestStatus<DSDStatus>((status) => self.postMessage({ type: 'dsd_status', status }));
const rdsStatusThrottle = new LatestStatus<RdsStatus>((status) => self.postMessage({ type: 'rds_status', status }), 500);

self.onmessage = async (e: MessageEvent<DspInput>) => {
	const msg = e.data;
	await startup();

	switch (msg.type) {
		case 'rtk_candidates':
			rtk.offerCandidates(msg.frequenciesMHz, msg.sampleRate, msg.centerFreq);
			break;
		case 'release_bands':
			bandPool?.release(msg.batchId);
			break;
		case 'channelize':
			handleDspChannelize(msg);
			break;
		case 'init':
			handleDspInit(msg);
			await hdRadio.ready;
			self.postMessage({ type: 'init_done' });
			break;
		case 'configure':
			handleDspConfigure(msg);
			break;
		case 'process':
			try {
				handleDspProcess(msg);
			} catch (err) {
				self.postMessage({ type: 'error', error: errorMessage(err), chunkId: msg.chunkId });
			}
			break;
	}
};

function decodeRdsChunk(msg: Extract<DspInput, { type: 'process' }>) {
	if (rdsDdc && rdsDecoder && msg.params.rds && msg.params.mode === 'wfm') {
		const chunkLen = msg.chunkLen;
		if (chunkLen > 0) {
			const iqPtr = inputIsFloat
				? rdsDdc.process_iq_only_f32_ptr(sharedFloatPtr, chunkLen)
				: rdsDdc.process_iq_only_ptr(sharedIqPtr, chunkLen);
			const iqLen = rdsDdc.get_iq_output_len();
			if (iqLen > 0) {
				const iqView = new Float32Array(_wasm.memory.buffer, iqPtr, iqLen);
				const numSamples = iqLen / 2;
				const mpxOut = new Float32Array(numSamples);
				for (let i = 0; i < numSamples; i++) {
					const ph = Math.atan2(iqView[i * 2 + 1], iqView[i * 2]);
					let diff = ph - rdsPrevPhase;
					if (diff > Math.PI) diff -= 2 * Math.PI;
					else if (diff < -Math.PI) diff += 2 * Math.PI;
					mpxOut[i] = diff;
					rdsPrevPhase = ph;
				}
				// Decode RDS in this worker thread — decoded messages sent via callback
				rdsDecoder.process(mpxOut);
			}
		}
	}
}

function configureDDC(params: VfoParams, systemCenterFreq: number): void {
	configuredParams = JSON.stringify(params);
	configurePacketDecoders(params, systemCenterFreq);
	if (params.mode === 'hdradio') {
		configureHdAudioMode(params);
		return;
	}
	const ifRate = IF_RATES[params.mode];
	if (ifRate === undefined) {
		console.error(`[DSP Worker] Unknown mode "${params.mode}" — no IF rate defined. Skipping DDC config.`);
		return;
	}
	const modeChanged = vfoState.lastMode !== params.mode;
	if (modeChanged) dsdStatus.reset();
	if (vfoState.currentIfRate !== ifRate || modeChanged) {
		vfoState.audioResampler = new RationalResampler(ifRate, AUDIO_RATE);
		if (vfoState.currentIfRate === ifRate) ddc.reset();
		vfoState.currentIfRate = ifRate;
		ddc.set_if_sample_rate(ifRate);
		vfoState.lastMode = params.mode;
		vfoState.ssbPhase = 0;
		vfoState.dcAvg = 0;
		vfoState.deemphPrev = 0;
		vfoState.deemphRight = 0;
		vfoState.agcGain = 1;
	}

	const offsetFreq = (params.freq - systemCenterFreq) * 1e6;
	// The UI frequency is the suppressed carrier; the channel FIR must be
	// centered half a bandwidth above it for USB, or below it for LSB.
	ddc.set_shift(systemSampleRate, offsetFreq + sidebandOffsetHz(params.mode, params.bandwidth));
	ddc.set_bandwidth(params.bandwidth);
	ddc.set_squelch(params.squelchLevel, params.squelchEnabled);
	configureStereo(params);
	if (params.mode === 'wfm') {
		ddc.set_wfm_mode(true);
	} else {
		ddc.set_wfm_mode(false);
	}

	configureDsd(params);

	// Apply UI audio filters (High Pass 300Hz, Low Pass BW/2)
	ddc.set_audio_filters(params.lowPass || false, params.highPass || false);

	// RDS: second DspProcessor for MPX extraction + in-worker RDS decoder
	if (params.rds && params.mode === 'wfm') {
		if (!rdsDdc) {
			rdsDdc = new DspProcessor(systemSampleRate, 0.0, 250000);
			rdsDdc.set_if_sample_rate(250000);
			rdsPrevPhase = 0;
		}
		if (!rdsDecoder) {
			rdsDecoder = new RDSDecoder(
				250000,
				(rmsg) => {
					self.postMessage({ type: 'rds', msg: rmsg });
				},
				params.rdsRegion || 'eu',
			);
		}
		rdsDecoder.setRegion(params.rdsRegion || 'eu');
		rdsDdc.set_shift(systemSampleRate, offsetFreq);
	} else {
		if (rdsDdc) {
			rdsDdc.free();
			rdsDdc = null;
		}
		rdsDecoder = null;
	}

	pagerLegs?.configure(params, systemSampleRate, offsetFreq);
}

function configureHdAudioMode(params: VfoParams): void {
	vfoState.audioResampler = null;
	vfoState.currentIfRate = 0;
	vfoState.lastMode = 'hdradio';
	rdsDdc?.free();
	rdsDdc = null;
	rdsDecoder = null;
	dsdStream?.reset();
	dsdStream = null;
	pagerLegs?.freeAll();
	vfoState.squelchOpen = false;
	vfoState.squelchDb = -120;
	ddc.set_shift(systemSampleRate, (params.freq - inputCenterFreq) * 1e6);
}

function configureDsd(params: VfoParams): void {
	// Initialize or destroy DSD decoder based on mode
	if (params.mode === 'dsd') {
		if (!dsdStream) {
			dsdStream = new DSDStream((status: DSDStatus) => {
				// Post DSD status to main thread
				dsdStatus.push(status);
			});
		}
		dsdStream.configure(params.freq, params.bandwidth, params.enabled, systemSampleRate);
	} else {
		if (dsdStream) {
			dsdStream.reset();
			dsdStream = null;
		}
	}
}

function configureStereo(params: VfoParams) {
	const stereo = params.mode === 'wfm' && !!params.stereo;
	if (vfoState.stereo !== stereo || vfoState.deEmphasis !== params.deEmphasis) {
		vfoState.deemphPrev = 0;
		vfoState.deemphRight = 0;
		vfoState.stereo = stereo;
		vfoState.deEmphasis = params.deEmphasis;
	}
	ddc.set_stereo(stereo);
}

function processVfoAudio(chunkLenBytes: number, params: VfoParams): Float32Array | null {
	if (!vfoState.audioResampler) return null;
	const mode = params.mode;
	const bw = params.bandwidth;

	if (mode === 'nfm' || mode === 'wfm') {
		return processFmAudio(chunkLenBytes, params);
	} else {
		// Non-FM Path
		const outPtr = inputIsFloat
			? ddc.process_iq_only_f32_ptr(sharedFloatPtr, chunkLenBytes)
			: ddc.process_iq_only_ptr(sharedIqPtr, chunkLenBytes);
		const numOutValues = ddc.get_iq_output_len();
		const numDemodSamples = numOutValues / 2;
		if (numDemodSamples === 0) return null;

		const _ddcOut = new Float32Array(_wasm.memory.buffer, outPtr, numOutValues);

		const squelchDb = measureSquelch(numDemodSamples, _ddcOut, vfoState);
		const rfSquelched = params.squelchEnabled && squelchDb < params.squelchLevel;
		cw.process(params, _ddcOut, numDemodSamples, vfoState.currentIfRate, rfSquelched);

		if (numDemodSamples > vfoState.scratchBuf.length) {
			vfoState.scratchBuf = new Float32Array(numDemodSamples + 128);
		}
		const audioDemodRateSamples = vfoState.scratchBuf.subarray(0, numDemodSamples);

		if (mode === 'dsd') {
			const audio = decodeDigitalAudio(_ddcOut, rfSquelched, numDemodSamples);
			// DSD emits paced silence while scanning or receiving data. An open
			// RF squelch alone is not evidence of decoded voice playback.
			vfoState.squelchOpen = dsdStream?.audioActive ?? false;
			return audio;
		}

		if (rfSquelched) {
			vfoState.squelchOpen = false;
			audioDemodRateSamples.fill(0);
			const result = vfoState.audioResampler.process(audioDemodRateSamples);
			return result.length > 0 ? result : null;
		}

		vfoState.squelchOpen = params.squelchEnabled && squelchDb >= params.squelchLevel;
		const ifRate = vfoState.currentIfRate;

		demodulateAnalogAudio(mode, numDemodSamples, _ddcOut, ifRate, audioDemodRateSamples, bw, vfoState);

		const result = vfoState.audioResampler.process(audioDemodRateSamples);
		if (result.length === 0) return null;

		for (let i = 0; i < result.length; i++) {
			if (result[i] > 1.0) result[i] = 1.0;
			else if (result[i] < -1.0) result[i] = -1.0;
		}

		return result.slice();
	}
}

function processFmAudio(chunkLenBytes: number, params: VfoParams): Float32Array | null {
	let outPtr: number;
	try {
		outPtr = inputIsFloat ? ddc.process_f32_ptr(sharedFloatPtr, chunkLenBytes) : ddc.process_ptr(sharedIqPtr, chunkLenBytes);
	} catch (e) {
		console.error('DEBUG process_ptr crashed:', e);
		throw e;
	}

	const numAudioSamples = ddc.get_output_len();

	let isSquelched = false;
	if (params.squelchEnabled && numAudioSamples > 0) {
		isSquelched =
			ddc.get_output_len() > 0 && new Float32Array(_wasm.memory.buffer, outPtr, numAudioSamples)[Math.floor(numAudioSamples / 2)] === 0.0;
	}
	vfoState.squelchOpen = !isSquelched;
	vfoState.squelchDb = ddc.get_squelch_db();

	if (numAudioSamples === 0) return null;

	const result = new Float32Array(_wasm.memory.buffer, outPtr, numAudioSamples);

	// De-emphasis
	if (params.deEmphasis !== 'none') {
		let tau = 0;
		if (params.deEmphasis === '22us') tau = 22e-6;
		else if (params.deEmphasis === '50us') tau = 50e-6;
		else if (params.deEmphasis === '75us') tau = 75e-6;

		const alpha = 1.0 / (1.0 + tau * AUDIO_RATE);
		const oneMinusAlpha = 1.0 - alpha;

		const channels = ddc.get_output_channels();
		const history = [vfoState.deemphPrev, vfoState.deemphRight];
		for (let i = 0; i < numAudioSamples; i++) {
			const channel = i % channels;
			const value = alpha * result[i] + oneMinusAlpha * history[channel];
			history[channel] = value;
			result[i] = Math.max(-1, Math.min(1, value));
		}
		vfoState.deemphPrev = history[0];
		vfoState.deemphRight = history[1];
	} else {
		for (let i = 0; i < numAudioSamples; i++) {
			if (result[i] > 1.0) result[i] = 1.0;
			else if (result[i] < -1.0) result[i] = -1.0;
		}
	}

	if (numAudioSamples > vfoState.audioTarget.length) {
		vfoState.audioTarget = new Float32Array(numAudioSamples + 1024);
	}
	const outView = vfoState.audioTarget.subarray(0, numAudioSamples);
	outView.set(result);
	return outView;
}

function handleDspChannelize(msg: Extract<DspInput, { type: 'channelize' }>) {
	const started = performance.now();
	try {
		if (channelKey !== msg.key || (channelChunkId !== undefined && msg.chunkId !== channelChunkId + 1)) {
			channelizer?.free();
			channelizer = new SharedChannelizer(msg.ratio, new Int32Array(msg.centers));
			channelizer.set_batch_samples(Math.min(65536, Math.round(msg.sampleRate * 0.01)));
			channelKey = msg.key;
		}
		const discontinuity = channelChunkId !== undefined && msg.chunkId !== channelChunkId + 1;
		channelChunkId = msg.chunkId;
		if (msg.iqFormat === 'float32') channelizer!.process_f32(new Float32Array(msg.chunk));
		else if (msg.iqFormat === 'int16') channelizer!.process_i16(new Int16Array(msg.chunk));
		else channelizer!.process(new Int8Array(msg.chunk));
		const sources = msg.centers
			.map((centerBin: number, index: number) => {
				const length = channelizer!.output_len(index);
				if (!length) return null;
				const samples = new Float32Array(_wasm.memory.buffer, channelizer!.output_ptr(index), length);
				return { centerBin, samples };
			})
			.filter((value) => value !== null);
		const output =
			sources.length && bandPool
				? bandPool.copy(sources)
				: {
						bands: sources.map(({ centerBin, samples }) => ({ centerBin, buffer: samples.slice().buffer, length: samples.length })),
					};
		self.postMessage(
			{
				type: 'bands',
				discontinuity,
				...output,
				key: msg.key,
				chunkId: msg.chunkId,
				inputSamples: msg.inputSamples,
				dspTime: performance.now() - started,
			},
			{ transfer: output.bands.flatMap(({ buffer }) => (buffer instanceof ArrayBuffer ? [buffer] : [])) },
		);
	} catch (error) {
		self.postMessage({ type: 'channel_error', error: errorMessage(error), inputSamples: msg.inputSamples });
	}
}

function handleDspInit(msg: Extract<DspInput, { type: 'init' }>) {
	inputDsp.setPreserveDc(msg.preserveDc === true);
	sliceExtractor.reset();
	if (msg.extractOnly) {
		sharedSabViews = msg.sabs ? msg.sabs.map((s) => new Int8Array(s)) : null;
		self.postMessage({ type: 'init_done' });
		return;
	}
	for (const decoder of [hdRadio, rtl433, adsb, ais, radiosonde, rtk, ble, acars, aprs, cw]) decoder.reset();
	rdsDdc?.free();
	rdsDdc = null;
	rdsDecoder = null;
	pagerLegs?.freeAll();
	inputIsFloat = false;
	inputUsesBandCenter = false;
	dsdStatus.reset();
	dsdStream?.reset();
	systemSampleRate = msg.sampleRate;
	inputCenterFreq = msg.centerFreq;
	// Initialize the DDC and VFO state
	if (ddc) {
		ddc.free();
	}
	ddc = new DspProcessor(msg.sampleRate, 0.0, msg.params.bandwidth || 150000);

	vfoState = {
		dcAvg: 0,
		carrierAgcGain: 1.0,
		deemphPrev: 0,
		deemphRight: 0,
		agcGain: 1.0,
		ssbPhase: 0.0,
		audioResampler: null as RationalResampler | null,
		currentIfRate: 0,
		scratchBuf: new Float32Array(512),
		audioTarget: new Float32Array(2048),
		squelchOpen: false,
	};
	sharedSabViews = msg.sabs ? msg.sabs.map((s: SharedArrayBuffer) => new Int8Array(s)) : null;

	configureDDC(msg.params, msg.centerFreq);
}

function handleDspConfigure(msg: Extract<DspInput, { type: 'configure' }>) {
	if (!inputUsesBandCenter) inputCenterFreq = msg.centerFreq;
	configureDDC(msg.params, inputCenterFreq);
	self.postMessage({ type: 'config_done' });
}
function handleDspProcess(msg: Extract<DspInput, { type: 'process' }>) {
	if (msg.slice) {
		inputIsFloat = isFloatInput(msg);
		if (copyInputPayload(msg, _wasm.memory, sharedIqPtr, sharedFloatPtr, sharedSabViews))
			emitIqSlice(sliceExtractor, msg, inputIsFloat ? sharedFloatPtr : sharedIqPtr, inputIsFloat, (message, transfer = []) =>
				self.postMessage(message, { transfer }),
			);
		else self.postMessage({ type: 'processed', chunkId: msg.chunkId });
		return;
	}
	if (inputDsp.setPreserveDc(msg.preserveDc === true) || msg.discontinuity)
		handleDspInit({
			type: 'init',
			sampleRate: msg.sampleRate!,
			centerFreq: msg.centerFreq!,
			params: msg.params,
			preserveDc: msg.preserveDc,
		});
	if (!ddc || !vfoState) {
		console.log('DSP Worker: ddc/vfoState unavailable');
		self.postMessage({ type: 'processed', chunkId: msg.chunkId });
		return;
	}

	configureInputRate(msg);
	configureInputParams(msg.params);
	inputIsFloat = isFloatInput(msg);
	inputUsesBandCenter = msg.floatIq === true;
	configurePacketDecoders(msg.params, inputCenterFreq);
	// Audio mute does not stop independent RDS or pager decoding.
	if (!needsVfoInput(msg.params) || !copyInputPayload(msg, _wasm.memory, sharedIqPtr, sharedFloatPtr, sharedSabViews)) {
		self.postMessage({ type: 'processed', chunkId: msg.chunkId });
		return;
	}
	try {
		const processStart = performance.now();
		const input = inputIsFloat ? sharedFloatPtr : sharedIqPtr;
		rtl433.process(input, msg.chunkLen, inputIsFloat);
		const sequence = msg.sequence ?? msg.chunkId;
		for (const decoder of [adsb, ais, radiosonde, rtk, ble, acars, aprs]) decoder.process(input, msg.chunkLen, inputIsFloat, sequence);
		const audioOut = processReceiveAudio(input, msg, sequence);
		// Complete decoder work before acknowledging the input. Otherwise replies
		// let the sender queue more input while RDS is still using this worker.
		decodeRdsChunk(msg);
		if (rdsDecoder) rdsStatusThrottle.push(rdsDecoder.getStatus());
		pagerLegs?.process(msg.chunkLen, msg.chunkId);
		const processEnd = performance.now();
		const dspTime = processEnd - processStart;

		if (audioOut) {
			// We MUST slice/copy to isolate it from WASM before transferring
			const cloneOut = audioOut.slice();
			self.postMessage(
				{
					type: 'audio',
					samples: cloneOut.buffer,
					channels: vfoAudioChannels(msg.params),
					chunkId: msg.chunkId,
					squelchOpen: vfoState.squelchOpen,
					squelchDb: vfoState.squelchDb ?? -120,
					dspTime: dspTime,
				},
				{ transfer: [cloneOut.buffer] },
			);
		} else {
			self.postMessage({
				type: 'audio',
				samples: null,
				chunkId: msg.chunkId,
				squelchOpen: vfoState.squelchOpen,
				squelchDb: vfoState.squelchDb ?? -120,
				dspTime: dspTime,
			});
		}
	} catch (err) {
		self.postMessage({ type: 'error', error: errorMessage(err), chunkId: msg.chunkId });
	}
}

function configureInputRate(msg: Extract<DspInput, { type: 'process' }>) {
	const nextRate = msg.sampleRate ?? systemSampleRate;
	const nextCenter = msg.centerFreq ?? inputCenterFreq;
	if (nextRate !== systemSampleRate) {
		ddc.free();
		if (rdsDdc) {
			rdsDdc.free();
			rdsDdc = null;
		}
		rdsDecoder = null;
		pagerLegs?.freeAll();
		systemSampleRate = nextRate;
		inputCenterFreq = nextCenter;
		ddc = new DspProcessor(nextRate, 0, msg.params.bandwidth || 150000);
		vfoState.currentIfRate = 0;
		vfoState.dcAvg = 0;
		vfoState.deemphPrev = 0;
		vfoState.deemphRight = 0;
		vfoState.agcGain = 1;
		vfoState.ssbPhase = 0;
		configureDDC(msg.params, nextCenter);
	} else if (nextCenter !== inputCenterFreq) {
		inputCenterFreq = nextCenter;
		ddc.set_shift(nextRate, (msg.params.freq - nextCenter) * 1e6 + sidebandOffsetHz(msg.params.mode, msg.params.bandwidth));
		rdsDdc?.set_shift(nextRate, (msg.params.freq - nextCenter) * 1e6);
		pagerLegs?.setShift(nextRate, (msg.params.freq - nextCenter) * 1e6);
	}
}

function configureInputParams(params: VfoParams): void {
	// A configure event can overtake a queued channelizer result. Match the
	// demodulator and squelch to this chunk's parameter snapshot before use.
	if (JSON.stringify(params) !== configuredParams) configureDDC(params, inputCenterFreq);
}

function decodeDigitalAudio(iq: Float32Array, squelched: boolean, count: number) {
	return dsdStream?.process(iq, squelched) ?? new Float32Array(count);
}

function isFloatInput(msg: Extract<DspInput, { type: 'process' }>): boolean {
	return msg.floatIq === true || msg.iqFormat === 'int16' || msg.iqFormat === 'float32';
}

function configurePacketDecoders(params: VfoParams, center: number): void {
	for (const decoder of [hdRadio, rtl433, adsb, ais, radiosonde, rtk, ble, acars, aprs])
		decoder.configure(params, systemSampleRate, center);
	cw.configure(params);
}

function processReceiveAudio(input: number, msg: Extract<DspInput, { type: 'process' }>, sequence: number): Float32Array | null {
	const audio = hdRadio.process(input, msg.chunkLen, inputIsFloat, sequence);
	if (msg.params.mode !== 'hdradio') return decodeVfoAudio(msg.chunkLen, msg.params);
	vfoState.squelchOpen = hdRadio.audioActive;
	return msg.params.enabled ? audio : null;
}

function vfoAudioChannels(params: VfoParams): 1 | 2 {
	return params.mode === 'hdradio' || (params.mode === 'wfm' && params.stereo) ? 2 : 1;
}

function decodeVfoAudio(length: number, params: VfoParams): Float32Array | null {
	return params.enabled || params.pocsag || params.gsc || params.flex || params.rds || isCwDecoding(params)
		? processVfoAudio(length, params)
		: null;
}
