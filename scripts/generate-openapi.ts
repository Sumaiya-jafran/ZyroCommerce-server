import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildRegistry } from '../src/http/build-registry.js';
import { buildOpenApiDocument, serialiseOpenApi } from '../src/http/openapi.js';
import { VERSION } from '../src/version.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = resolve(root, 'openapi/openapi.json');

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, serialiseOpenApi(buildOpenApiDocument(buildRegistry(), VERSION)));
process.stdout.write(`Wrote ${target}\n`);
