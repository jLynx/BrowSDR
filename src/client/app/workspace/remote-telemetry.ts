import type { ReceiverCommand } from '@/remote/types';
import type { AppInstance } from '@/app/core/receiver.types';

/** Decoder snapshots forwarded by a host; only clients apply them. */
export function handlePacketTelemetry(this: AppInstance, cmd: ReceiverCommand): boolean {
	if (!['radiosonde', 'aprs', 'ais', 'acars', 'ble', 'hd_radio', 'cw'].includes(cmd.type)) return false;
	if (this.remoteMode !== 'client') return true;
	if (cmd.type === 'radiosonde') this._onRadiosondeMessage(cmd.vfoIndex, cmd.freq, cmd.msg);
	else if (cmd.type === 'aprs') this._onAprsMessage(cmd.vfoIndex, cmd.freq, cmd.msg);
	else if (cmd.type === 'ais') this._onAisMessage(cmd.vfoIndex, cmd.freq, cmd.msg);
	else if (cmd.type === 'acars') this._onAcarsMessage(cmd.vfoIndex, cmd.freq, cmd.msg);
	else if (cmd.type === 'ble') this._onBleMessage(cmd.vfoIndex, cmd.freq, cmd.msg);
	else if (cmd.type === 'hd_radio') this._onHdRadioMessage(cmd.vfoIndex, cmd.freq, cmd.msg);
	else if (cmd.type === 'cw') this._onCwMessage(cmd.vfoIndex, cmd.freq, cmd.msg);
	return true;
}
