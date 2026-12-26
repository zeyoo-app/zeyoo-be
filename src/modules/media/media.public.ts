// Public surface of the media module. Other modules import ONLY from here.
export { MediaModule } from './media.module';
export { MediaService } from './services/media.service';
export { UploadsService } from './services/uploads.service';
export { ImageStorage } from './storage/image-storage';
export { MediaProcessingService } from './services/media-processing.service';
export { MediaQueue, PermanentJobError } from './jobs/media-queue.service';
export { SpeechNotConfiguredError, SpeechToText } from './processing/speech-to-text';
export type { Transcription, TranscribeOptions } from './processing/speech-to-text';
export { wordsWithin } from './processing/captions';
export type { TimedWord } from './processing/captions';
export { compareClips } from './processing/fingerprint';
