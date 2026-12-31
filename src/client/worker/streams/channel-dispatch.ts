import { sampleIqFormat } from '@/radio/iq/format';
import type { IqSamples } from '@/radio/iq/types';
import type { ChannelState, ChannelPlan } from './types';
import type { DspOutput } from '@/worker/runtime/dsp-messages.types';
import { planSharedBands } from './channel-plan';
import type { VfoParams, PerfCounters } from '@/worker/runtime/types';
import type { Backend } from '@/worker/runtime/backend';
import { planIqSlice } from '@/remote/iq/plan';
import type { SliceRequest } from '@/remote/iq/types';
import { REMOTE_IQ_BITS } from '@/remote/iq/types';

export function dispatchIqChunk(
	backend: Backend,
	sampleRate: number,
	centerFreq: number,
	channel: ChannelState,
	perf: PerfCounters,
	signed: IqSamples,
	chunkCounter: number,
) {
	backend.iqCapture.push(signed);
	const iqFormat = sampleIqFormat(signed);
	const targets = collectTargets(backend);
	backend._iqDispatcher!.retain(new Set(targets.map((target) => target.worker)));
	const plannedParams = targets.map((target) => (target.shared ? target.params : disabledDecoders(target.params)));
	const plan = planSharedBands(sampleRate, backend._centerFreq ?? centerFreq, plannedParams, true);
	const nextKey = JSON.stringify([backend._centerFreq ?? centerFreq, plan.ratio, plan.bands.map((band) => band.centerBin)]);
	channel.plan = plan;
	channel.targets = targets;
	channel.key = nextKey;
	backend._sharedChannelStats = {
		bands: plan.bands.length,
		vfos: plan.bands.reduce((count, band) => count + band.vfos.length, 0),
		sampleRate: plan.sampleRate,
	};
	updateRemoteChannelStats(backend, plan, targets);
	if (plan.bands.length) {
		ensureChannelWorker(backend, channel, perf);
		if (channel.pending < sampleRate * 0.1) {
			const buffer = signed.slice().buffer;
			channel.pending += signed.length / 2;
			channel.worker!.postMessage(
				{
					type: 'channelize',
					iqFormat,
					key: channel.key,
					ratio: plan.ratio,
					centers: plan.bands.map((band) => band.centerBin),
					sampleRate: plan.sampleRate,
					chunk: buffer,
					inputSamples: signed.length / 2,
					chunkId: chunkCounter,
				},
				[buffer],
			);
		} else perf.droppedChunks++;
	} else if (channel.worker) {
		backend._disposeChannelization?.();
	}
	const direct = targets.filter(({ params, shared }, index) => (!shared || plan.direct.includes(index)) && needsIq(params));
	const ready = direct.filter(({ worker }) => backend._iqDispatcher!.canSend(worker));
	perf.droppedChunks += direct.length - ready.length;
	const useSab = typeof SharedArrayBuffer !== 'undefined';
	const slot = useSab && ready.length ? backend._iqDispatcher!.reserve(signed) : undefined;
	if (useSab && ready.length && slot === undefined) {
		perf.droppedChunks += ready.length;
		return;
	}
	for (const { worker, params, slice } of ready) {
		if (useSab) {
			backend._iqDispatcher!.send(worker, {
				type: 'process',
				slice,
				params: params,
				sampleRate,
				centerFreq: backend._centerFreq ?? centerFreq,
				iqFormat,
				useSab: true,
				sabIndex: slot,
				chunkLen: signed.length,
				chunkId: chunkCounter,
			});
		} else {
			const cloneBuf = signed.slice().buffer;
			backend._iqDispatcher!.send(
				worker,
				{
					type: 'process',
					slice,
					params: params,
					sampleRate,
					centerFreq: backend._centerFreq ?? centerFreq,
					iqFormat,
					useSab: false,
					chunk: cloneBuf,
					chunkLen: signed.length,
					chunkId: chunkCounter,
				},
				[cloneBuf],
			);
		}
	}
}

function updateRemoteChannelStats(backend: Backend, plan: ChannelPlan, targets: ReturnType<typeof collectTargets>): void {
	for (const client of backend._remoteClients?.values() ?? []) {
		const workers = new Set(client.workers);
		const bands = plan.bands
			.map((band) => band.vfos.filter((index) => workers.has(targets[index].worker)))
			.filter((indices) => indices.length);
		client.channelization = {
			bands: bands.length,
			vfos: bands.reduce((count, indices) => count + indices.length, 0),
			sampleRate: plan.sampleRate,
		};
	}
}

export function ensureChannelWorker(backend: Backend, channel: ChannelState, perf: PerfCounters) {
	if (!channel.worker) {
		channel.worker = new globalThis.Worker(new URL('../dsp-worker.ts', import.meta.url), { type: 'module' });
		const worker = channel.worker;
		let sequence = 0;
		channel.worker.onmessage = ({ data: message }: MessageEvent<DspOutput>) => {
			if (message.type !== 'bands' && message.type !== 'channel_error') return;
			channel.pending -= message.inputSamples || 0;
			if (message.type === 'channel_error') {
				sequence++;
				console.error('Shared channelizer:', message.error);
				perf.droppedChunks++;
				return;
			}
			channel.perf.calls++;
			channel.perf.sum += message.dspTime;
			channel.perf.max = Math.max(channel.perf.max, message.dspTime);
			if (message.discontinuity) sequence++;
			if (message.bands.length || message.dropped) sequence++;
			let consumers = 1;
			const completed = () => {
				if (--consumers === 0 && message.batchId !== undefined) worker.postMessage({ type: 'release_bands', batchId: message.batchId });
			};
			try {
				if (message.key !== channel.key) return;
				if (message.dropped) perf.droppedChunks++;
				for (const result of message.bands) {
					const band = channel.plan?.bands.find((value) => value.centerBin === result.centerBin);
					if (!band) continue;
					for (const index of band.vfos) {
						const target = channel.targets[index];
						if (!target) continue;
						if (!backend._iqDispatcher!.canSend(target.worker, true)) {
							perf.droppedChunks++;
							continue;
						}
						consumers++;
						const sent = backend._iqDispatcher!.send(
							target.worker,
							{
								type: 'process',
								floatIq: true,
								chunk: result.buffer,
								chunkLen: result.length,
								sampleRate: channel.plan!.sampleRate,
								centerFreq: band.centerFreq,
								params: target.params,
								chunkId: message.chunkId,
								sequence,
							},
							[],
							completed,
						);
						if (!sent) {
							completed();
							perf.droppedChunks++;
						}
					}
				}
			} finally {
				completed();
			}
		};
	}
}

function collectTargets(backend: Backend) {
	const targets: Array<{ worker: Worker; params: VfoParams; shared: boolean; slice?: SliceRequest }> = backend.dspWorkers!.map(
		(worker, index) => ({
			worker,
			params: backend.vfoParams![index],
			shared: backend._sharedChannelization,
		}),
	);
	for (const client of backend._remoteClients?.values() ?? []) {
		for (let index = 0; index < client.workers.length; index++) {
			const worker = client.workers[index];
			const params = client.params[index];
			if (!worker || !params) continue;
			if (client.stream === 'iq') {
				const plan = planIqSlice(params, backend._sampleRate!, backend._centerFreq!);
				if (plan)
					targets.push({
						worker,
						params,
						shared: false,
						slice: { ...plan, index, revision: client.revisions?.[index] ?? 0, bits: REMOTE_IQ_BITS },
					});
			} else targets.push({ worker, params, shared: client.sharedChannelization === true });
		}
	}
	return targets;
}

function needsIq(params: VfoParams): boolean {
	return (
		params.enabled ||
		params.mode === 'hdradio' ||
		params.pocsag ||
		params.gsc === true ||
		params.flex === true ||
		(params.rds && params.mode === 'wfm') ||
		params.rtl433 === true ||
		params.adsb === true ||
		params.ais === true ||
		params.radiosonde === true ||
		params.rtk === true ||
		params.ble === true ||
		params.acars === true ||
		params.aprs === true ||
		(params.cw === true && params.mode === 'cw')
	);
}

function disabledDecoders(params: VfoParams): VfoParams {
	return {
		...params,
		mode: params.mode === 'hdradio' ? 'raw' : params.mode,
		enabled: false,
		pocsag: false,
		gsc: false,
		flex: false,
		rds: false,
		rtl433: false,
		adsb: false,
		ais: false,
		radiosonde: false,
		rtk: false,
		ble: false,
		acars: false,
		aprs: false,
		cw: false,
	};
}
