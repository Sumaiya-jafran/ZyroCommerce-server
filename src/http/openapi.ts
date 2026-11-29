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
    const isRedirect = route.successStatus >= 300 && route.successStatus < 400;
    const operation: JsonObject = {
      summary: route.summary,
      tags: route.tags,
      // Who may call the route: public, optionalCustomer, customer, or staff with permissions.
      'x-access':
        route.access.kind === 'staff'
          ? { kind: 'staff', permissions: route.access.permissions }
          : { kind: route.access.kind },
      responses: {
        [String(route.successStatus)]: isRedirect
          ? { description: 'Redirect', headers: { Location: { schema: { type: 'string' } } } }
          : route.responseType === 'csv'
            ? { description: 'CSV file', content: { 'text/csv': { schema: { type: 'string' } } } }
            : {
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
    const security: Record<string, string[]> = {};
    if (route.access.kind === 'customer' || route.access.kind === 'optionalCustomer') {
      security.customerSession = [];
    }
    if (route.access.kind === 'staff') security.adminSession = [];
    if (route.method !== 'get' && route.csrf) security.csrfToken = [];
    if (Object.keys(security).length > 0) operation.security = [security];
    if (params.length > 0) operation.parameters = params;
    if (route.body && route.bodyType === 'multipart') {
      const fields = toSchema(route.body, 'input') as {
        properties?: JsonObject;
        required?: string[];
      };
      operation.requestBody = {
        required: true,
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              properties: { ...fields.properties, file: { type: 'string', format: 'binary' } },
              required: [...(fields.required ?? []), 'file'],
            },
          },
        },
      };
    } else if (route.body) {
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
    components: {
      schemas: { Error: ERROR_SCHEMA },
      securitySchemes: {
        customerSession: { type: 'apiKey', in: 'cookie', name: 'zc_at' },
        adminSession: { type: 'apiKey', in: 'cookie', name: 'zc_admin_at' },
        csrfToken: {
          type: 'apiKey',
          in: 'header',
          name: 'x-csrf-token',
          description: 'Token from GET /auth/csrf. Required on every POST, PUT, PATCH and DELETE.',
        },
      },
    },
  };
}

export function serialiseOpenApi(document: JsonObject): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
