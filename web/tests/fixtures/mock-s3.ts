import { readFile } from 'node:fs/promises';
import type { V4ModuleDefinition } from 'miniflare';

export async function mockS3Modules(): Promise<V4ModuleDefinition[]> {
  return [
    { type: 'ESModule', path: 'tests/mock-s3/worker.mjs' },
    { type: 'ESModule', path: 'tests/mock-s3/aws4fetch', contents: await readFile(new URL(import.meta.resolve('aws4fetch')), 'utf8') }
  ];
}
