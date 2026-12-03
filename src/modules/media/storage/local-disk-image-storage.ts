import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NotImplementedException } from '@nestjs/common';
import { ImageStorage } from './image-storage';

/** `R2_BUCKET=local` in development stores uploads on disk instead of in R2. */
export const LOCAL_BUCKET = 'local';

/** Folder the files go to, served by main.ts under LOCAL_ASSETS_ROUTE. */
export const LOCAL_ASSETS_DIR = join(process.cwd(), '.local-assets');
export const LOCAL_ASSETS_ROUTE = '/local-assets';

/**
 * Development-only storage, so image uploads work on a laptop without R2 keys. Never
 * used in production (see MediaModule). Video uploads still need R2: they go straight
 * from the phone to a signed URL, which this store does not offer.
 */
export class LocalDiskImageStorage extends ImageStorage {
  async put(key: string, body: Buffer): Promise<void> {
    await mkdir(LOCAL_ASSETS_DIR, { recursive: true });
    await writeFile(join(LOCAL_ASSETS_DIR, key), body);
  }

  presignPut(): Promise<string> {
    throw new NotImplementedException('Video uploads need R2 storage (R2_BUCKET).');
  }

  async stat(key: string): Promise<{ size: number; contentType: string | null } | null> {
    try {
      const file = await stat(join(LOCAL_ASSETS_DIR, key));
      return { size: file.size, contentType: null };
    } catch {
      return null;
    }
  }
}
