import { createVad } from '@fluidinference/fluidvad';
import type { FluidVad, VadConfig } from '@fluidinference/fluidvad';
import { createLogger } from '@project-subtitler/shared';

const log = createLogger('worker');

type VADCallback = (isStart: boolean) => void;

export class VADHandler {
    private vad: FluidVad | null = null;
    private inSpeech = false;
    private closed = false;

    constructor() {
        const threshold = Number(process.env.DEEPGRAM_VAD_THRESHOLD || 0.5);
        const minSilence = Number(process.env.DEEPGRAM_VAD_PREEND_BUFFER_MS || 750) / 1000;

        const config: VadConfig = {
            threshold,
            minSilenceDuration: minSilence,
            minSpeechDuration: 0.15,
            speechPadding: 0.05,
        };

        createVad(config).then(vad => {
            this.vad = vad;
            log.info(`VAD started with config: threshold=${threshold}, minSilence=${minSilence}s`);
        }).catch(err => {
            log.error('VAD initialization failed:', err);
        });
    }

    async process(samples: Float32Array, onSpeechStart: VADCallback, onSpeechEnd: VADCallback): Promise<void> {
        if (!this.vad) {
            await new Promise(resolve => setTimeout(resolve, 100));
            if (!this.vad) return;
        }

        const events = this.vad.push(samples);

        for (const event of events) {
            if (event.isStart) {
                if (!this.inSpeech) {
                    this.inSpeech = true;
                    onSpeechStart(true);
                }
            } else {
                if (this.inSpeech) {
                    this.inSpeech = false;
                    onSpeechEnd(false);
                }
            }
        }
    }

    static pcmToFloat32(pcm: Uint8Array): Float32Array {
        const float32 = new Float32Array(pcm.length / 2);
        const view = new DataView(pcm.buffer);
        for (let i = 0; i < float32.length; i++) {
            const int16 = view.getInt16(i * 2, true);
            float32[i] = int16 / 32768.0;
        }
        return float32;
    }

    close(): void {
        this.closed = true;
    }
}
