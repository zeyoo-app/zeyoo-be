import { readFile } from 'node:fs/promises';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';
import { TimedWord } from './captions';

export interface Transcription {
  language: string;
  provider: string;
  words: TimedWord[];
}

export interface TranscribeOptions {
  /** 'ar' or 'en', a hint for the service. */
  language: string;
  durationSeconds: number;
}

/** No speech service is set up, so "Find clips" and automatic captions are off. */
export class SpeechNotConfiguredError extends Error {
  constructor() {
    super('No speech-to-text service is configured.');
  }
}

/** Turns speech into words with times. The worker depends on this, never on one vendor. */
export abstract class SpeechToText {
  abstract isConfigured(): boolean;
  abstract transcribe(audioPath: string, options: TranscribeOptions): Promise<Transcription>;
}

const ELEVENLABS_ENDPOINT = 'https://api.elevenlabs.io/v1/speech-to-text';
const REQUEST_TIMEOUT_MS = 20 * 60_000;

interface ScribeResponse {
  language_code?: string;
  words?: { text: string; start?: number; end?: number; type?: string }[];
}

interface WhisperResponse {
  language?: string;
  words?: { word: string; start: number; end: number }[];
}

/**
 * ElevenLabs Scribe when its key is set, or a self-hosted Whisper server that speaks the
 * OpenAI transcription API. SPEECH_PROVIDER=sample returns made-up words for development.
 */
@Injectable()
export class ConfiguredSpeechToText extends SpeechToText {
  private readonly logger = new Logger(ConfiguredSpeechToText.name);

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
  }

  isConfigured(): boolean {
    return this.provider() !== null;
  }

  async transcribe(audioPath: string, options: TranscribeOptions): Promise<Transcription> {
    const provider = this.provider();
    if (!provider) throw new SpeechNotConfiguredError();
    this.logger.log(`Transcribing ${Math.round(options.durationSeconds)} s with ${provider}`);
    if (provider === 'sample') return sampleTranscription(options);
    return provider === 'elevenlabs'
      ? this.withScribe(audioPath, options)
      : this.withWhisper(audioPath, options);
  }

  private provider(): 'elevenlabs' | 'whisper' | 'sample' | null {
    const chosen = this.config.get('SPEECH_PROVIDER', { infer: true });
    const hasScribe = Boolean(this.config.get('ELEVENLABS_API_KEY', { infer: true }));
    const hasWhisper = Boolean(this.config.get('WHISPER_BASE_URL', { infer: true }));
    if (chosen === 'sample') {
      return this.config.get('NODE_ENV', { infer: true }) === 'production' ? null : 'sample';
    }
    if (chosen !== 'whisper' && hasScribe) return 'elevenlabs';
    if (chosen !== 'elevenlabs' && hasWhisper) return 'whisper';
    return null;
  }

  private async withScribe(audioPath: string, options: TranscribeOptions): Promise<Transcription> {
    const form = await audioForm(audioPath);
    form.set('model_id', this.config.get('ELEVENLABS_SPEECH_MODEL', { infer: true }));
    form.set('language_code', options.language);
    form.set('timestamps_granularity', 'word');
    form.set('tag_audio_events', 'false');
    const body = await post<ScribeResponse>(ELEVENLABS_ENDPOINT, form, {
      'xi-api-key': this.config.get('ELEVENLABS_API_KEY', { infer: true }) ?? '',
    });
    return {
      language: body.language_code ?? options.language,
      provider: 'elevenlabs',
      words: (body.words ?? []).flatMap(({ text, start, end, type }) =>
        (type ?? 'word') === 'word' && start !== undefined && end !== undefined && text.trim()
          ? [{ text: text.trim(), start, end }]
          : [],
      ),
    };
  }

  private async withWhisper(audioPath: string, options: TranscribeOptions): Promise<Transcription> {
    const base = this.config.get('WHISPER_BASE_URL', { infer: true }) ?? '';
    const key = this.config.get('WHISPER_API_KEY', { infer: true });
    const form = await audioForm(audioPath);
    form.set('model', this.config.get('WHISPER_MODEL', { infer: true }));
    form.set('language', options.language);
    form.set('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'word');
    const body = await post<WhisperResponse>(
      `${base.replace(/\/$/, '')}/audio/transcriptions`,
      form,
      key ? { Authorization: `Bearer ${key}` } : {},
    );
    return {
      language: options.language,
      provider: 'whisper',
      words: (body.words ?? []).flatMap(({ word, start, end }) =>
        word.trim() ? [{ text: word.trim(), start, end }] : [],
      ),
    };
  }
}

async function audioForm(audioPath: string): Promise<FormData> {
  const form = new FormData();
  form.set('file', new Blob([await readFile(audioPath)], { type: 'audio/mpeg' }), 'audio.mp3');
  return form;
}

async function post<T>(url: string, body: FormData, headers: Record<string, string>): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`The speech service answered ${response.status}: ${detail}`);
  }
  return (await response.json()) as T;
}

const SAMPLE = {
  ar: 'أهلا وسهلا فيكم اليوم بنتكلم عن موضوع مهم. كثير ناس تسألني كيف بدأت مشروعي من الصفر؟ الجواب بسيط، ابدأ قبل ما تكون جاهز. أول شهر خسرت كل شيء تقريبا. لكن تعلمت درسا غير حياتي بالكامل.',
  en: 'Welcome back, today we talk about something that matters. People always ask me how I started with nothing. The answer is simple, start before you are ready. In the first month I lost almost everything. But that taught me one lesson that changed my life.',
};
const SAMPLE_WORD_SECONDS = 0.42;

/** Development only: the same few sentences over and over, evenly timed. */
function sampleTranscription({ language, durationSeconds }: TranscribeOptions): Transcription {
  const text = (language === 'ar' ? SAMPLE.ar : SAMPLE.en).split(' ');
  const words: TimedWord[] = [];
  for (let at = 0.2, index = 0; at + SAMPLE_WORD_SECONDS < durationSeconds; index += 1) {
    const word = text[index % text.length];
    words.push({ text: word, start: at, end: at + SAMPLE_WORD_SECONDS - 0.04 });
    at += SAMPLE_WORD_SECONDS + (/[.?؟]$/.test(word) ? 0.5 : 0);
  }
  return { language, provider: 'sample', words };
}
