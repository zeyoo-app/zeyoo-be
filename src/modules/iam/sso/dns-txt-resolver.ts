import { Injectable } from '@nestjs/common';
import { promises as dns } from 'node:dns';

/** Port for reading a domain's DNS TXT records (swapped for a fake in tests). */
export abstract class DnsTxtResolver {
  /** Every TXT string on the name, each record's chunks joined; empty when none. */
  abstract resolveTxt(name: string): Promise<string[]>;
}

const NOT_FOUND = new Set(['ENODATA', 'ENOTFOUND', 'ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED']);

@Injectable()
export class NodeDnsTxtResolver extends DnsTxtResolver {
  async resolveTxt(name: string): Promise<string[]> {
    try {
      const records = await dns.resolveTxt(name);
      return records.map((chunks) => chunks.join(''));
    } catch (error) {
      if (NOT_FOUND.has((error as NodeJS.ErrnoException).code ?? '')) {
        return [];
      }
      throw error;
    }
  }
}
