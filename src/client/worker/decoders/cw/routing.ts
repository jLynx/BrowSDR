import type { Backend } from '@/worker/runtime/backend';
import type { DspOutput } from '@/worker/runtime/dsp-messages.types';
import type { CwCallback, HostCallback } from '@/worker/runtime/callbacks.types';
import type { RemoteClientState } from '@/worker/runtime/types';
import { isCwDecoding } from './types';

export function setRemoteHostCwCallback(this: Backend, callback: HostCallback<Parameters<CwCallback>>): void {
	this._remoteHostCwCb = callback;
}

export function routeCwMessage(backend: Backend, worker: Worker, message: DspOutput, callback?: CwCallback | null): boolean {
	if (message.type !== 'cw') return false;
	const index = backend.dspWorkers!.indexOf(worker);
	const params = backend.vfoParams?.[index];
	if (params && isCwDecoding(params) && params.freq === message.freq) callback?.(index, params.freq, message);
	return true;
}

export function forwardCwMessage(backend: Backend, clientId: string, state: RemoteClientState, index: number, message: DspOutput): boolean {
	if (message.type !== 'cw') return false;
	const params = state.params[index];
	if (params && isCwDecoding(params) && params.freq === message.freq) backend._remoteHostCwCb?.(clientId, index, params.freq, message);
	return true;
}
