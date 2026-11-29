import { z } from 'zod';

import type { RegisteredRoute, RouteRegistry } from './route.js';

type JsonObject = Record<string, unknown>;

const ERROR_SCHEMA: JsonObject = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'requestId'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        requestId: { type: 'string' },
        details: {},
      },
    },
  },
};

function toSchema(schema: z.ZodType, io: 'input' | 'output'): JsonObject {
  const json = z.toJSONSchema(schema, { io, unrepresentable: 'any' }) as JsonObject;
  delete json.$schema;
  return json;
}

/** "/orders/:id" -> "/orders/{id}" */
function toOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function parameters(route: RegisteredRoute): JsonObject[] {
  const result: JsonObject[] = [];
  const add = (schema: z.ZodType | undefined, location: 'path' | 'query') => {
    if (!schema) return;
    const json = toSchema(schema, 'input');
    const properties = (json.properties ?? {}) as Record<string, JsonObject>;
    const required = new Set((json.required ?? []) as string[]);
    for (const [name, property] of Object.entries(properties)) {
      result.push({
        name,
        in: location,
        required: location === 'path' ? true : required.has(name),
        schema: property,
      });
    }
  };
  add(route.params, 'path');
  add(route.query, 'query');
  return result;
}

export function buildOpenApiDocument(registry: RouteRegistry, version: string): JsonObject {
  const paths: Record<string, Record<string, JsonObject>> = {};
  const routes = [...registry.list()].sort((a, b) =>
    a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path),
  );

  for (const route of routes) {
    const path = toOpenApiPath(route.path);
    const operation: JsonObject = {
      summary: route.summary,
      tags: route.tags,
      responses: {
        [String(route.successStatus)]: {
          description: 'Success',
          content: { 'application/json': { schema: toSchema(route.response, 'output') } },
        },
        default: {
          description: 'Error',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
        },
      },
    };
    const params = parameters(route);
    if (params.length > 0) operation.parameters = params;
    if (route.body) {
      operation.requestBody = {
        required: true,
        content: { 'application/json': { schema: toSchema(route.body, 'input') } },
      };
    }
    paths[path] = { ...paths[path], [route.method]: operation };
  }

  return {
    openapi: '3.1.0',
    info: { title: 'ZyroCommerce API', version },
    paths,
    components: { schemas: { Error: ERROR_SCHEMA } },
  };
}

export function serialiseOpenApi(document: JsonObject): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
