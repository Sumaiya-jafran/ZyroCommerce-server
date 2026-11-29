import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildRegistry } from '../../src/http/build-registry.js';
import { buildOpenApiDocument, serialiseOpenApi } from '../../src/http/openapi.js';
import { VERSION } from '../../src/version.js';

describe('openapi/openapi.json', () => {
  it('is up to date with the route schemas (run `npm run openapi:generate`)', () => {
    const committed = readFileSync(
      resolve(import.meta.dirname, '../../openapi/openapi.json'),
      'utf8',
    );
    expect(committed).toBe(serialiseOpenApi(buildOpenApiDocument(buildRegistry(), VERSION)));
  });
});
