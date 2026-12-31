import { ref } from 'vue';
import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import CwDecoderPanel from '@/app/decoders/cw/panel';
import { makeDefaultVfo } from '@/app/core/constants';
import type { CwStatus } from '@/worker/decoders/cw/types';

const receiving: CwStatus = { wpm: 18, snrDb: 21, keyDown: true, signal: true };
const meta = {
	title: 'Receiver/CW Decoder',
	component: CwDecoderPanel,
	tags: ['autodocs'],
	args: {
		vfo: { ...makeDefaultVfo(7.03), mode: 'cw', bandwidth: 200, cw: true },
		status: receiving,
		text: 'CQ CQ DE N0CALL N0CALL K',
		onToggle: fn(),
		onClear: fn(),
	},
	render: (args) => ({
		components: { CwDecoderPanel },
		setup: () => ({ args, vfo: ref({ ...args.vfo }) }),
		template: `<div style="width:300px">
			<CwDecoderPanel :vfo="vfo" :status="args.status" :text="args.text"
				@toggle="vfo.cw = $event; args.onToggle($event)" @clear="args.onClear()" />
		</div>`,
	}),
} satisfies Meta<typeof CwDecoderPanel>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Receiving: Story = {
	play: async ({ args, canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByText('18 WPM')).toBeVisible();
		await expect(canvas.getByLabelText('Decoded CW text')).toHaveTextContent('CQ CQ DE N0CALL N0CALL K');
		await userEvent.click(canvas.getByRole('button', { name: 'Clear' }));
		await expect(args.onClear).toHaveBeenCalled();
		await userEvent.click(canvas.getByText('Decode CW'));
		await expect(args.onToggle).toHaveBeenCalledWith(false);
		await expect(canvas.queryByLabelText('Decoded CW text')).not.toBeInTheDocument();
	},
};
export const Waiting: Story = { args: { status: { wpm: 20, snrDb: 0, keyDown: false, signal: false }, text: '' } };
export const Off: Story = { args: { vfo: { ...makeDefaultVfo(7.03), mode: 'cw', bandwidth: 200, cw: false }, status: null, text: '' } };
