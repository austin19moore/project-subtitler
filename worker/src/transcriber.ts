import { createLogger } from '@project-subtitler/shared';

const log = createLogger('worker');

export type TranscriptWord = { word?: string; confidence?: number };
export type TranscriptCallback = (text: string, isFinal: boolean, words?: TranscriptWord[]) => void;

export abstract class Transcriber {
    protected sourceLanguage: string;
    protected keyterms: string[];
    protected closed = false;
    protected idleTimer: ReturnType<typeof setInterval> | null = null;
    protected lastAudioAt = Date.now();

    constructor(sourceLanguage: string, keyterms: string[]) {
        this.sourceLanguage = sourceLanguage;
        this.keyterms = keyterms;
    }

    abstract connect(pcm: ReadableStream<Uint8Array>, onTranscript: TranscriptCallback): Promise<void>;

    abstract close(): void;

    abstract cancelPcm(): void;

    startIdleWatchdog(): void {
        const idleTimeoutMs = Number(process.env.WORKER_IDLE_TIMEOUT_MS || 120000);

        this.idleTimer = setInterval(() => {
            const idleMs = Date.now() - this.lastAudioAt;
            if (idleMs > idleTimeoutMs) {
                log.info(`No audio received for ${Math.round(idleMs / 1000)}s, shutting down worker`);
                this.close();
                process.exit(0);
            }
        }, 10000);
    }

    updateLastAudio(): void {
        this.lastAudioAt = Date.now();
    }
}
