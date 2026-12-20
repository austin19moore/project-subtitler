import { Transcriber } from './transcriber.ts';
import type { TranscriptCallback } from './transcriber.ts';
import { VADHandler } from './vad.ts';
import { createLogger } from '@project-subtitler/shared';
import { encode } from 'wav-encoder';

const log = createLogger('worker');

export class OpenRouterTranscriber extends Transcriber {
    private authKey: string;
    private model: string;
    private vad: VADHandler;
    private pcmReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    private audioBuffer: Uint8Array[] = [];
    private isCollecting = false;

    constructor(key: string, sourceLanguage: string, keyterms: string[], model: string) {
        super(sourceLanguage, keyterms);
        this.authKey = key;
        this.model = model;
        this.vad = new VADHandler();
    }

    async connect(pcm: ReadableStream<Uint8Array>, onTranscript: TranscriptCallback): Promise<void> {
        const reader = pcm.getReader();
        this.pcmReader = reader;

        while (!this.closed) {
            const { done, value } = await reader.read();
            if (done) break;
            const float32 = VADHandler.pcmToFloat32(value);

            await this.vad.process(float32,
                () => {
                    this.isCollecting = true;
                    this.audioBuffer = [];
                    log.debug('VAD: speech started');
                },
                async () => {
                    this.isCollecting = false;
                    if (this.audioBuffer.length > 0) {
                        this.updateLastAudio();
                        await this.transcribeBuffer(onTranscript);
                    }
                    log.debug('VAD: speech ended');
                }
            );

            if (this.isCollecting) {
                this.audioBuffer.push(value);
            }
        }

        reader.releaseLock();
        this.pcmReader = null;

        if (this.audioBuffer.length > 0) {
            await this.transcribeBuffer(onTranscript);
        }

        this.close();
        log.info('Audio stream ended, shutting down worker');
        process.exit(0);
    }

    private async transcribeBuffer(onTranscript: TranscriptCallback): Promise<void> {
        try {
            const pcm = this.concatBuffers(this.audioBuffer);
            const float32 = VADHandler.pcmToFloat32(pcm);
            const wav = encode.sync({ sampleRate: 16000, channelData: [float32] });
            const base64Audio = Buffer.from(wav).toString('base64');

            const response = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.authKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    model: this.model,
                    input_audio: {
                        data: base64Audio,
                        format: 'wav',
                    },
                }),
            });

            if (!response.ok) {
                const errorText = await response.text();
                throw new Error(`OpenRouter API error ${response.status}: ${errorText}`);
            }

            const result = await response.json() as { text: string };

            if (result.text) {
                onTranscript(result.text, true);
            }

            this.audioBuffer = [];
        } catch (err) {
            log.error('OpenRouter transcription failed:', err);
        }
    }


    private concatBuffers(buffers: Uint8Array[]): Uint8Array {
        const totalLength = buffers.reduce((sum, buf) => sum + buf.length, 0);
        const result = new Uint8Array(totalLength);
        let offset = 0;
        for (const buf of buffers) {
            result.set(buf, offset);
            offset += buf.length;
        }
        return result;
    }

    cancelPcm(): void {
        this.pcmReader?.cancel().catch(() => {});
    }

    close(): void {
        this.closed = true;
        if (this.idleTimer) {
            clearInterval(this.idleTimer);
        }
        this.vad.close();
    }
}
