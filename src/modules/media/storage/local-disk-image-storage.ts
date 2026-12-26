import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { NextFunction, Request, Response } from 'express';
import { ImageStorage } from './image-storage';

/** `R2_BUCKET=local` in development stores uploads on disk instead of in R2. */
export const LOCAL_BUCKET = 'local';

/** Folder the files go to, served by main.ts under LOCAL_ASSETS_ROUTE. */
export const LOCAL_ASSETS_DIR = join(process.cwd(), '.local-assets');
export const LOCAL_ASSETS_ROUTE = '/local-assets';
/** Where a local server takes the bytes R2 would take at a signed URL. */
export const LOCAL_UPLOADS_ROUTE = '/local-uploads';

const SAFE_KEY = /^(?:[\w-]+\/)*[\w-]+\.\w+$/;
const TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

/**
 * Development-only storage, so uploads work on a laptop without R2 keys. Never used in
 * production (see MediaModule).
 */
export class LocalDiskImageStorage extends ImageStorage {
  /** `origin` is this server's own address, e.g. http://localhost:3000. */
  constructor(private readonly origin: string) {
    super();
  }

  async put(key: string, body: Buffer): Promise<void> {
    await writeFile(await this.writablePath(key), body);
  }

  async putFile(key: string, path: string): Promise<void> {
    await copyFile(path, await this.writablePath(key));
  }

  presignPut(key: string): Promise<string> {
    return Promise.resolve(`${this.origin}${LOCAL_UPLOADS_ROUTE}/${key}`);
  }

  downloadUrl(key: string, fileName: string): Promise<string> {
    return Promise.resolve(
      `${this.origin}${LOCAL_ASSETS_ROUTE}/${key}?download=${encodeURIComponent(fileName)}`,
    );
  }

  readLocation(key: string): Promise<string> {
    return Promise.resolve(join(LOCAL_ASSETS_DIR, key));
  }

  async remove(key: string): Promise<void> {
    await rm(join(LOCAL_ASSETS_DIR, key), { force: true });
  }

  async stat(key: string): Promise<{ size: number; contentType: string | null } | null> {
    try {
      const file = await stat(join(LOCAL_ASSETS_DIR, key));
      return { size: file.size, contentType: TYPES[extname(key)] ?? null };
    } catch {
      return null;
    }
  }

  private async writablePath(key: string): Promise<string> {
    const path = join(LOCAL_ASSETS_DIR, key);
    await mkdir(dirname(path), { recursive: true });
    return path;
  }
}

/** Takes the PUT a client would send to R2, on a development server only. */
export async function receiveLocalUpload(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  const key = request.path.replace(/^\/+/, '');
  if (request.method !== 'PUT' || !SAFE_KEY.test(key)) {
    next();
    return;
  }
  try {
    const path = join(LOCAL_ASSETS_DIR, key);
    await mkdir(dirname(path), { recursive: true });
    await pipeline(request, createWriteStream(path));
    response.status(200).end();
  } catch (error) {
    next(error);
  }
}
