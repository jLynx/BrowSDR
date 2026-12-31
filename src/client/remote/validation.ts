import { validBleMessage } from '@/worker/decoders/ble/validation';
import { validAisMessage } from '@/worker/decoders/ais/validation';
import { validRadiosondeMessage } from '@/worker/decoders/radiosonde/validation';
import { validAcarsMessage } from '@/worker/decoders/acars/validation';
import { validAprsMessage } from '@/worker/decoders/aprs/validation';
import { validAdsbMessage } from '@/worker/decoders/adsb/validation';
import { validCwMessage } from '@/worker/decoders/cw/validation';
import { isRecord, primitiveMap } from '@/platform/data';
import type { ReceiverCommand } from './types';

function numbers(value: unknown, fields: string[]): boolean {
	return isRecord(value) && fields.every((key) => typeof value[key] === 'number' && Number.isFinite(value[key]));
}

/** PeerJS data is untrusted until the command discriminator and payload agree. */
export function isReceiverCommand(value: unknown): value is ReceiverCommand {
	if (!isRecord(value) || (value.receiverId !== undefined && typeof value.receiverId !== 'string')) return false;
	return typeof value.type === 'string' && (validators[value.type]?.(value) ?? false);
}

const validators: Record<string, (value: Record<string, unknown>) => boolean> = {
	streamCapabilities: (value) => value.iqSlices === true,
	clientStream: (value) => ['audio', 'iq'].includes(String(value.stream)) && (value.bits === 8 || value.bits === 16),
	resetRemoteVfos: (_value: Record<string, unknown>) => true,
	addRemoteVfo: (_value: Record<string, unknown>) => true,
	removeRemoteVfo: (value: Record<string, unknown>) => validIndex(value.index),
	requestChange: (value: Record<string, unknown>) =>
		typeof value.target === 'string' && typeof value.property === 'string' && numbers(value, ['value']),
	clientInfo: (value: Record<string, unknown>) =>
		(value.country === undefined || typeof value.country === 'string') &&
		(value.deviceId === undefined || typeof value.deviceId === 'string'),
	clientDisplay: (value: Record<string, unknown>) => typeof value.sharedChannelization === 'boolean',
	squelchState: (value: Record<string, unknown>) =>
		Array.isArray(value.squelchOpen) && value.squelchOpen.every((item: unknown) => typeof item === 'boolean'),
	sync: (value: Record<string, unknown>) =>
		(value.radio === undefined || validRadio(value.radio)) &&
		(value.gains === undefined || primitiveMap<number>(value.gains, 'number')) &&
		(value.locks === undefined || primitiveMap<boolean>(value.locks, 'boolean')) &&
		validCapabilities(value.capabilities),
	receivers: (value: Record<string, unknown>) =>
		Array.isArray(value.receivers) &&
		value.receivers.every(
			(item: unknown) =>
				isRecord(item) &&
				typeof item.id === 'string' &&
				typeof item.name === 'string' &&
				typeof item.running === 'boolean' &&
				validRadio(item.radio) &&
				primitiveMap<number>(item.gains, 'number') &&
				primitiveMap<boolean>(item.locks, 'boolean') &&
				validCapabilities(item.capabilities),
		),
	vfoUpdate: (value: Record<string, unknown>) =>
		validIndex(value.index) &&
		validVfoParams(value.params) &&
		(value.revision === undefined || (validIndex(value.revision) && Number(value.revision) <= 0xffffffff)),
	dspStats: (value) => validDspStats(value.stats),
	ble: (value: Record<string, unknown>) => validIndex(value.vfoIndex) && numbers(value, ['freq']) && validBleMessage(value.msg),
	ais: (value: Record<string, unknown>) => validIndex(value.vfoIndex) && numbers(value, ['freq']) && validAisMessage(value.msg),
	radiosonde: (value: Record<string, unknown>) =>
		validIndex(value.vfoIndex) && numbers(value, ['freq']) && validRadiosondeMessage(value.msg),
	acars: (value: Record<string, unknown>) => validIndex(value.vfoIndex) && numbers(value, ['freq']) && validAcarsMessage(value.msg),
	aprs: (value: Record<string, unknown>) => validIndex(value.vfoIndex) && numbers(value, ['freq']) && validAprsMessage(value.msg),
	cw: (value: Record<string, unknown>) => validIndex(value.vfoIndex) && numbers(value, ['freq']) && validCwMessage(value.msg),
	adsb: (value: Record<string, unknown>) => validIndex(value.vfoIndex) && numbers(value, ['freq']) && validAdsbMessage(value.msg),
	rtl433: (value: Record<string, unknown>) => numbers(value, ['vfoIndex', 'freq']) && validSensorMessage(value.msg),
	pocsag: (value: Record<string, unknown>) =>
		numbers(value, ['vfoIndex', 'freq']) &&
		isRecord(value.msg) &&
		typeof value.msg.text === 'string' &&
		numbers(value.msg, ['capcode', 'func', 'baud']) &&
		['alpha', 'tone', 'numeric'].includes(String(value.msg.type)) &&
		(value.msg.charStatus === undefined ||
			(Array.isArray(value.msg.charStatus) && value.msg.charStatus.every((s: unknown) => typeof s === 'number'))) &&
		(value.msg.detectDebug === undefined || typeof value.msg.detectDebug === 'string') &&
		(value.msg.alt === undefined || validPocsagAlt(value.msg.alt)),
	pocsag_status: (value: Record<string, unknown>) =>
		numbers(value, ['vfoIndex', 'freq']) &&
		isRecord(value.status) &&
		typeof value.status.synced === 'boolean' &&
		typeof value.status.inverted === 'boolean' &&
		(value.status.baud === null || typeof value.status.baud === 'number') &&
		(value.status.ber === null || typeof value.status.ber === 'number') &&
		typeof value.status.codewords === 'number',
	gsc: (value: Record<string, unknown>) =>
		numbers(value, ['vfoIndex', 'freq']) &&
		isRecord(value.msg) &&
		typeof value.msg.text === 'string' &&
		typeof value.msg.address === 'string' &&
		numbers(value.msg, ['addressNumber', 'errorCount', 'uncorrectableCount', 'preambleIndex']) &&
		['alpha', 'numeric', 'tone', 'voice'].includes(String(value.msg.type)) &&
		(value.msg.charStatus === undefined ||
			(Array.isArray(value.msg.charStatus) && value.msg.charStatus.every((s: unknown) => typeof s === 'number'))),
	gsc_status: (value: Record<string, unknown>) =>
		numbers(value, ['vfoIndex', 'freq']) &&
		isRecord(value.status) &&
		typeof value.status.synced === 'boolean' &&
		(value.status.baud === null || typeof value.status.baud === 'number') &&
		(value.status.ber === null || typeof value.status.ber === 'number') &&
		typeof value.status.codewords === 'number',
	flex: (value: Record<string, unknown>) =>
		numbers(value, ['vfoIndex', 'freq']) &&
		isRecord(value.msg) &&
		typeof value.msg.text === 'string' &&
		numbers(value.msg, ['capcode', 'vectorType']) &&
		typeof value.msg.kind === 'string' &&
		typeof value.msg.phase === 'string' &&
		typeof value.msg.long === 'boolean',
	flex_status: (value: Record<string, unknown>) =>
		numbers(value, ['vfoIndex', 'freq']) &&
		isRecord(value.status) &&
		typeof value.status.locked === 'boolean' &&
		typeof value.status.stage === 'string' &&
		typeof value.status.inverted === 'boolean',
	rds: (value: Record<string, unknown>) => validIndex(value.vfoIndex) && numbers(value, ['freq']) && validRdsMessage(value.msg),
};

function validRadio(value: unknown): boolean {
	return numbers(value, ['centerFreq', 'frequencyShift', 'sampleRate', 'fftSize']);
}

/**
 * The optional runner-up interpretation attached to a POCSAG message. Export
 * and the panel iterate alt.text, so an otherwise-valid message carrying
 * alt: { type: 'numeric', text: 42 } must be rejected here — not caught later
 * as a TypeError during rendering.
 */
function validPocsagAlt(value: unknown): boolean {
	return isRecord(value) && ['alpha', 'numeric'].includes(String(value.type)) && typeof value.text === 'string';
}

function validRdsMessage(value: unknown): boolean {
	return (
		isRecord(value) &&
		optionalFields(value, ['ps', 'rt', 'pi', 'ptyLabel'], 'string') &&
		optionalFields(value, ['pty'], 'number') &&
		optionalFields(value, ['tp', 'ta'], 'boolean')
	);
}

function validIndex(value: unknown): boolean {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function typedFields(value: unknown, fields: string[], kind: string): boolean {
	return isRecord(value) && fields.every((key) => typeof value[key] === kind);
}
function optionalFields(value: Record<string, unknown>, fields: string[], kind: string): boolean {
	return fields.every(
		(key) => value[key] === undefined || (typeof value[key] === kind && (kind !== 'number' || Number.isFinite(value[key]))),
	);
}
function validVfoParams(value: unknown): boolean {
	return (
		numbers(value, ['freq', 'bandwidth', 'volume', 'squelchLevel']) &&
		isRecord(value) &&
		typedFields(value, ['mode', 'deEmphasis', 'rdsRegion'], 'string') &&
		typedFields(value, ['enabled', 'squelchEnabled', 'lowPass', 'highPass', 'pocsag', 'rds'], 'boolean') &&
		optionalFields(value, ['rtl433', 'audioMuted', 'adsb', 'ais', 'radiosonde', 'ble', 'acars', 'aprs', 'cw', 'gsc', 'flex'], 'boolean') &&
		optionalFields(value, ['rtl433SampleRate'], 'number') &&
		optionalFields(value, ['rtl433Protocols'], 'string') &&
		(value.pocsagCharset === undefined ||
			(isRecord(value.pocsagCharset) && typedFields(value.pocsagCharset, ['vendor', 'model', 'codepage'], 'string'))) &&
		(value.pocsagMode === undefined || (typeof value.pocsagMode === 'string' && ['auto', 'alpha', 'numeric'].includes(value.pocsagMode))) &&
		(value.flexCharset === undefined ||
			(isRecord(value.flexCharset) && typedFields(value.flexCharset, ['vendor', 'model', 'codepage'], 'string'))) &&
		optionalFields(value, ['pocsagSecondGuess', 'gscSecondGuess'], 'boolean')
	);
}
function validDspStats(value: unknown): boolean {
	if (!isRecord(value) || !numbers(value, ['usbFps', 'audioFps', 'audioRate', 'inputRate', 'dropped', 'chunkSize'])) return false;
	return (
		['dspAvgMs', 'dspMaxMs'].every(
			(key) => typeof value[key] === 'string' || (typeof value[key] === 'number' && Number.isFinite(value[key])),
		) &&
		(value.squelchOpen === undefined ||
			(Array.isArray(value.squelchOpen) && value.squelchOpen.every((item: unknown) => typeof item === 'boolean'))) &&
		(value.squelchDb === undefined ||
			(Array.isArray(value.squelchDb) && value.squelchDb.every((item: unknown) => typeof item === 'number' && Number.isFinite(item)))) &&
		(value.channelization === undefined || numbers(value.channelization, ['bands', 'vfos', 'sampleRate'])) &&
		optionalFields(
			value,
			[
				'msgRate',
				'whisperMsgRate',
				'channelAvgMs',
				'channelMaxMs',
				'channelCpuMs',
				'audioQueueMs',
				'droppedTotal',
				'sourceGapCount',
				'sourceMissingSamples',
				'sourceDiscontinuities',
				'sourceGapWithinTransfer',
				'sourceGapBetweenTransfers',
				'sourceLargestGapSamples',
				'sourceLastGapArrivalMs',
				'sourceLastGapPreviousServiceMs',
				'usbArrivalMaxMs',
				'usbServiceAvgMs',
				'usbServiceMaxMs',
				'usbOutOfOrderTransfers',
				'usbLinkBits',
				'usbTransferBytes',
				'usbDiagnosticMode',
				'usbTransferCount',
				'usbReceivedBytes',
				'usbReceivedSamples',
				'usbElapsedMs',
				'usbLastTransferBytes',
			],
			'number',
		) &&
		optionalFields(value, ['whisperEnabled'], 'boolean')
	);
}
function validCapabilities(value: unknown): boolean {
	if (value === undefined || value === null) return true;
	return (
		isRecord(value) &&
		typeof value.deviceType === 'string' &&
		Array.isArray(value.sampleRates) &&
		value.sampleRates.every((rate: unknown) => typeof rate === 'number' && Number.isFinite(rate)) &&
		['int8', 'uint8', 'int16', 'float32'].includes(String(value.sampleFormat)) &&
		Array.isArray(value.gainControls) &&
		value.gainControls.every(validGainControl)
	);
}
function validGainControl(value: unknown): boolean {
	return (
		isRecord(value) &&
		typeof value.name === 'string' &&
		numbers(value, ['min', 'max', 'step', 'default']) &&
		['slider', 'checkbox', 'select'].includes(String(value.type)) &&
		(value.options === undefined ||
			(Array.isArray(value.options) && value.options.every((item: unknown) => typeof item === 'number' && Number.isFinite(item)))) &&
		(value.labels === undefined || (Array.isArray(value.labels) && value.labels.every((item: unknown) => typeof item === 'string')))
	);
}
function validSensorMessage(value: unknown): boolean {
	if (!isRecord(value)) return false;
	if (value.type === 'rtl433_event') return numbers(value, ['freq']) && isRecord(value.event);
	if (value.type !== 'rtl433_status' || !isRecord(value.status)) return false;
	const status = value.status;
	return (
		['off', 'loading', 'receiving', 'error'].includes(String(status.state)) &&
		typeof status.message === 'string' &&
		numbers(status, ['sampleRate', 'samples', 'events']) &&
		(status.protocols === undefined ||
			(Array.isArray(status.protocols) &&
				status.protocols.every(
					(item: unknown) => isRecord(item) && numbers(item, ['id']) && typeof item.name === 'string' && typeof item.disabled === 'boolean',
				)))
	);
}
