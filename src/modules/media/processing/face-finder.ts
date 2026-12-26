import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { Ffmpeg, VideoInfo } from './ffmpeg';
import { FaceSample } from './reframe';

const SAMPLES_PER_SECOND = 2;
const FRAME_WIDTH = 320;
const MIN_SCORE = 0.45;
const VERTICAL = 9 / 16;

interface Face {
  score: number;
  /** Shares of the frame's width. */
  centre: number;
  width: number;
}

type Detect = (pixels: Uint8Array, width: number, height: number) => Promise<Face[]>;

/**
 * Follows the speaker's face through a clip, so a wide video can be cropped to vertical
 * around them. Runs a small detector in WebAssembly, in the worker only. Without a face, or
 * if the detector cannot run, the crop stays in the centre.
 */
@Injectable()
export class FaceFinder {
  private readonly logger = new Logger(FaceFinder.name);
  private detector: Promise<Detect> | null = null;

  constructor(private readonly ffmpeg: Ffmpeg) {}

  async track(
    source: string,
    start: number,
    duration: number,
    info: VideoInfo,
  ): Promise<FaceSample[]> {
    if (info.width / info.height <= VERTICAL) return [];
    try {
      const detect = await (this.detector ??= loadDetector());
      const height = Math.round((info.height * FRAME_WIDTH) / info.width / 2) * 2;
      const pixels = await this.ffmpeg.frames(source, {
        filter: `fps=${SAMPLES_PER_SECOND},scale=${FRAME_WIDTH}:${height}`,
        pixelFormat: 'rgb24',
        start,
        duration,
      });
      const size = FRAME_WIDTH * height * 3;
      const samples: FaceSample[] = [];
      let previous: number | null = null;
      for (let index = 0; (index + 1) * size <= pixels.length; index += 1) {
        const frame = new Uint8Array(pixels.subarray(index * size, (index + 1) * size));
        const centre = speakerIn(await detect(frame, FRAME_WIDTH, height), previous);
        previous = centre ?? previous;
        samples.push({ at: index / SAMPLES_PER_SECOND, centre });
      }
      return samples;
    } catch (error) {
      this.logger.warn(`Face finding failed, keeping the centre: ${String(error)}`);
      this.detector = null;
      return [];
    }
  }
}

/** The face to follow: the biggest one, unless one about as big is where we already look. */
export function speakerIn(faces: Face[], previous: number | null): number | null {
  if (faces.length === 0) return null;
  const biggest = Math.max(...faces.map((face) => face.width));
  const main = faces.filter((face) => face.width >= biggest * 0.7);
  if (previous === null) return main.reduce((a, b) => (b.width > a.width ? b : a)).centre;
  return main.reduce((a, b) =>
    Math.abs(b.centre - previous) < Math.abs(a.centre - previous) ? b : a,
  ).centre;
}

/** Just the parts of face-api and TensorFlow used here; neither ships usable types. */
interface TensorFlow {
  Tensor: { prototype: Record<string, unknown> };
  setBackend(name: string): Promise<boolean>;
  ready(): Promise<void>;
  tensor3d(data: Uint8Array, shape: number[], type: 'int32'): { dispose(): void };
  reshape(tensor: unknown, shape: number[]): unknown;
  cast(tensor: unknown, type: string): unknown;
}

interface FaceApi {
  tf: TensorFlow;
  nets: { tinyFaceDetector: { loadFromDisk(path: string): Promise<void> } };
  TinyFaceDetectorOptions: new (options: { inputSize: number; scoreThreshold: number }) => unknown;
  detectAllFaces(
    input: unknown,
    options: unknown,
  ): Promise<{ score: number; box: { x: number; width: number } }[]>;
}

const load = createRequire(__filename);

async function loadDetector(): Promise<Detect> {
  const faceApi = load('@vladmandic/face-api/dist/face-api.node-wasm.js') as FaceApi;
  const wasm = load('@tensorflow/tfjs-backend-wasm') as { setWasmPaths(path: string): void };
  const packageDir = (name: string): string => dirname(load.resolve(`${name}/package.json`));
  wasm.setWasmPaths(`${join(packageDir('@tensorflow/tfjs-backend-wasm'), 'dist')}/`);
  addChainedOperations(faceApi.tf);
  await faceApi.tf.setBackend('wasm');
  await faceApi.tf.ready();
  await faceApi.nets.tinyFaceDetector.loadFromDisk(
    join(packageDir('@vladmandic/face-api'), 'model'),
  );
  const options = new faceApi.TinyFaceDetectorOptions({
    inputSize: FRAME_WIDTH,
    scoreThreshold: MIN_SCORE,
  });
  return async (pixels, width, height) => {
    const input = faceApi.tf.tensor3d(pixels, [height, width, 3], 'int32');
    try {
      const faces = await faceApi.detectAllFaces(input, options);
      return faces.map(({ score, box }) => ({
        score,
        centre: (box.x + box.width / 2) / width,
        width: box.width / width,
      }));
    } finally {
      input.dispose();
    }
  };
}

/**
 * package.json points `@tensorflow/tfjs` at its core package, a fraction of the size. The
 * core leaves out the `tensor.add(…)` style face-api uses, so it is added here.
 */
function addChainedOperations(tf: TensorFlow): void {
  const { prototype } = tf.Tensor;
  const operations = tf as unknown as Record<string, unknown>;
  for (const [name, operation] of Object.entries(operations)) {
    if (typeof operation !== 'function' || name in prototype || !/^[a-z]/.test(name)) continue;
    prototype[name] = function (this: unknown, ...args: unknown[]): unknown {
      return (operation as (...all: unknown[]) => unknown)(this, ...args);
    };
  }
  for (const rank of [1, 2, 3, 4, 5]) {
    prototype[`as${rank}D`] = function (this: unknown, ...shape: number[]): unknown {
      return tf.reshape(this, shape);
    };
  }
  prototype.toFloat = function (this: unknown): unknown {
    return tf.cast(this, 'float32');
  };
}
