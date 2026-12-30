// Renders a real clip inside the video worker's image, with Arabic captions, to prove that
// ffmpeg, the fonts and the face finder all work there. Leaves the clip in /out.
//
//   docker build -t zeyoo-video-worker .
//   docker run --rm -v "$PWD/scripts:/check:ro" -v "$PWD/out:/out" \
//     zeyoo-video-worker node /check/check-video-worker.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const load = createRequire('/app/dist/worker.js');
load('reflect-metadata');
const { Ffmpeg } = load('./modules/media/processing/ffmpeg');
const { FaceFinder } = load('./modules/media/processing/face-finder');
const { ClipRenderer } = load('./modules/media/processing/clip-renderer');

const CLIP_SECONDS = 6;
const WORDS = 'الجواب بسيط، ابدأ قبل ما تكون جاهز'.split(' ');

const source = join(tmpdir(), 'source.mp4');
execFileSync('ffmpeg', [
  ...['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30'],
  ...['-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '12'],
  ...['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source],
]);

const ffmpeg = new Ffmpeg({ get: (name) => (name === 'FFPROBE_PATH' ? 'ffprobe' : 'ffmpeg') });
const faces = new FaceFinder(ffmpeg);
const renderer = new ClipRenderer(ffmpeg, faces);

// The finder answers with nothing when it cannot run, so a missing model would go unnoticed.
const samples = await faces.track(source, 0, 2, await ffmpeg.probe(source));
assert.ok(samples.length > 0, 'The face finder did not run.');

for (const [captionStyle, quality, height] of [
  ['HIGHLIGHT', 'EXPORT', 1920],
  ['CLASSIC', 'PREVIEW', 960],
]) {
  const outputPath = `/out/${quality.toLowerCase()}.mp4`;
  const started = Date.now();
  await renderer.render({
    source,
    startSeconds: 2,
    endSeconds: 2 + CLIP_SECONDS,
    words: WORDS.map((text, index) => ({ text, start: index * 0.8, end: index * 0.8 + 0.7 })),
    captionStyle,
    quality,
    watermark: true,
    outputPath,
  });
  const clip = await ffmpeg.probe(outputPath);
  assert.equal(clip.height, height);
  assert.ok(Math.abs(clip.durationSeconds - CLIP_SECONDS) < 0.3, 'The clip has the wrong length.');
  assert.ok(clip.hasAudio, 'The clip lost its sound.');
  console.log(`${quality}: ${CLIP_SECONDS} s clip in ${(Date.now() - started) / 1000} s`);
}

assert.ok((await renderer.fingerprint('/out/export.mp4')).length > 0);
execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '1', '-i', '/out/export.mp4', '-frames:v', '1', '/out/frame.png']);
console.log('The video worker image works.');
