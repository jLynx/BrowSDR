import { defineComponent, type PropType } from 'vue';
import type { Vfo } from '@/app/core/types';
import type { CwStatus } from '@/worker/decoders/cw/types';
import { UiButton, UiCheckbox, UiFormRow } from '@/ui';
import template from './panel.html?raw';

export default defineComponent({
	name: 'CwDecoderPanel',
	components: { UiButton, UiCheckbox, UiFormRow },
	template,
	props: {
		vfo: { type: Object as PropType<Vfo>, required: true },
		status: { type: Object as PropType<CwStatus | null>, default: null },
		text: { type: String, default: '' },
	},
	emits: ['toggle', 'clear'],
	watch: {
		text() {
			void this.$nextTick(() => {
				const output = this.$refs.output as HTMLElement | undefined;
				if (output) output.scrollTop = output.scrollHeight;
			});
		},
	},
});
