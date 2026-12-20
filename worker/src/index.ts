import { createLogger, requireEnv } from '@project-subtitler/shared';
import { startAudioPipeline } from './audio.ts';
import { Deepgram } from './deepgram.ts';
import { OpenRouterTranscriber } from './openrouter.ts';
import { OpenAIClient } from './openai.ts';
import type { Transcriber } from './transcriber.ts';

const log = createLogger('worker');

const SOURCE_LANGUAGE = process.env.SOURCE_LANGUAGE || 'ja';
const TARGET_LANGUAGE = process.env.TARGET_LANGUAGE || 'en';
const TRANSLATION_PROVIDER = process.env.TRANSLATION_PROVIDER || 'openai';
const TRANSCRIPTION_PROVIDER = process.env.TRANSCRIPTION_PROVIDER || 'deepgram';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const OPENROUTER_TRANSLATION_MODEL = process.env.OPENROUTER_TRANSLATION_MODEL || 'deepseek/deepseek-flash-latest';
const OPENROUTER_TRANSCRIPTION_MODEL = process.env.OPENROUTER_TRANSCRIPTION_MODEL || 'cohere/transcribe-2';
const TRANSCRIPTION_CONTEXT_LENGTH = Number(process.env.TRANSCRIPTION_CONTEXT_LENGTH || 5);
const TRANSCRIPTION_CONFIDENCE_THRESHOLD = Number(process.env.TRANSCRIPTION_CONFIDENCE_THRESHOLD || 0.65);
const MAX_START_ATTEMPTS = Number(process.env.MAX_START_ATTEMPTS || 3);
const MAX_PUSH_ATTEMPTS = Number(process.env.MAX_PUSH_ATTEMPTS || 3);
let KEYTERMS: string | string[] | undefined = process.env.KEYTERMS;

const STREAM_URL = requireEnv(log, 'STREAM_URL');
const SLUG = requireEnv(log, 'SLUG');
const BROADCAST_URL = requireEnv(log, 'BROADCAST_URL');
const BROADCAST_SECRET = requireEnv(log, 'BROADCAST_SECRET');
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

if (!OPENAI_API_KEY && !OPENROUTER_API_KEY) {
    log.critical('Either OPENAI_API_KEY or OPENROUTER_API_KEY must be set');
    process.exit(1);
}

if (TRANSCRIPTION_PROVIDER === 'deepgram' && !DEEPGRAM_API_KEY) {
    log.critical('DEEPGRAM_API_KEY must be set when using TRANSCRIPTION_PROVIDER=deepgram');
    process.exit(1);
}

if (TRANSCRIPTION_PROVIDER === 'openrouter' && !OPENROUTER_API_KEY) {
    log.critical('OPENROUTER_API_KEY must be set when using TRANSCRIPTION_PROVIDER=openrouter');
    process.exit(1);
}

if (KEYTERMS) {
    KEYTERMS = KEYTERMS ? KEYTERMS.split(',') : [];
} else {
    log.error('Warning: Missing KEYTERMS, add to improve STT accuracy');
}

if (!process.env.SOURCE_LANGUAGE) {
    log.error(`Warning: Missing SOURCE_LANGUAGE, defaulting to ${SOURCE_LANGUAGE}`);
}

const main = async (): Promise<void> => {
    log.info(`Starting worker for ${SLUG}`);

    let pcm: ReadableStream<Uint8Array> | undefined;
    for (let attempt = 1; attempt <= MAX_START_ATTEMPTS; attempt++) {
        try {
            pcm = await startAudioPipeline(STREAM_URL);
            log.info(`Audio pipeline started`);
            break;
        } catch (err) {
            log.error(`Audio pipeline start failed (attempt ${attempt}/${MAX_START_ATTEMPTS}): `, err);
            if (attempt === MAX_START_ATTEMPTS) throw err;
            await new Promise(_ => setTimeout(_, 5000 * attempt));
        }
    }
    if (!pcm) throw new Error('Audio pipeline failed to start');

    const translationModel = TRANSLATION_PROVIDER === 'openrouter' ? OPENROUTER_TRANSLATION_MODEL : OPENAI_MODEL;
    const translationKey = TRANSLATION_PROVIDER === 'openrouter' ? (OPENROUTER_API_KEY ?? OPENAI_API_KEY) : (OPENAI_API_KEY ?? OPENROUTER_API_KEY);
    const openai = new OpenAIClient(
        translationKey!,
        SOURCE_LANGUAGE,
        TARGET_LANGUAGE,
        translationModel,
        TRANSCRIPTION_CONTEXT_LENGTH,
        KEYTERMS as string[],
        TRANSCRIPTION_CONFIDENCE_THRESHOLD,
        TRANSLATION_PROVIDER,
        OPENROUTER_API_KEY
    );

    let transcriber: Transcriber;
    if (TRANSCRIPTION_PROVIDER === 'openrouter') {
        transcriber = new OpenRouterTranscriber(
            OPENROUTER_API_KEY!,
            SOURCE_LANGUAGE,
            KEYTERMS as string[],
            OPENROUTER_TRANSCRIPTION_MODEL
        );
    } else if (TRANSCRIPTION_PROVIDER === 'deepgram') {
        transcriber = new Deepgram(DEEPGRAM_API_KEY!, SOURCE_LANGUAGE, KEYTERMS as string[]);
    } else {
        log.critical(`Unknown TRANSCRIPTION_PROVIDER: ${TRANSCRIPTION_PROVIDER}`);
        process.exit(1);
    }

    transcriber.startIdleWatchdog();

    let translations: Promise<void> = Promise.resolve();

    transcriber.connect(pcm, (text, isFinal, words) => {
        if (!isFinal) return;
        log.debug('transcribed:', text);
        if (shouldSkipTranscript(text)) {
            log.debug('skipping junk transcript:', text);
            return;
        }
        translations = translations
            .then(() => openai.translate(text, words))
            .then(translation => {
                log.debug('translated:', translation);
                return pushToBroadcast({
                    channel: SLUG,
                    transcript: text,
                    translation,
                    timestamp: Date.now(),
                });
            }).catch(err => {
                log.error('Translation failed: ', err);
            });
    }).catch(err => {
        log.critical(`Transcriber connect failed: `, err);
        process.exit(1);
    });

    process.on('SIGTERM', () => {
        transcriber.close();
        transcriber.cancelPcm();
        process.exit(0);
    });
}

const pushToBroadcast = async (payload: Record<string, unknown>, attempt = 1): Promise<void> => {
    try {
        const response = await fetch(`${BROADCAST_URL}/broadcast`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${BROADCAST_SECRET}`,
            },
            body: JSON.stringify(payload),
        });
        if (!response.ok) {
            throw new Error(`broadcast responded with ${response.status}`);
        }
    } catch (err) {
        if (attempt < MAX_PUSH_ATTEMPTS) {
            log.error(`broadcast push failed (attempt ${attempt}/${MAX_PUSH_ATTEMPTS}), retrying: `, err);
            await new Promise(_ => setTimeout(_, 5000 * attempt));
            return pushToBroadcast(payload, attempt + 1);
        }
        log.error('broadcast push failed after retries: ', err);
    }
};

export const shouldSkipTranscript = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return true;

    // Just punctuation
    if (/^[\p{P}\p{S}\s]+$/u.test(trimmed)) return true;

    // Too short to be important
    return trimmed.split(/\s+/).every(t => t.length < 2);
};

void main().catch((err) => {
    log.critical('fatal error, exiting: ', err);
    process.exit(1);
});
