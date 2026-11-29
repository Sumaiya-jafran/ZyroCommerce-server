import type { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';

import { assertCsrf, isUnsafeMethod, type CsrfConfig } from '../modules/auth/csrf.js';
import type { Access, AuthFor, AuthGate } from '../modules/auth/gate.js';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

const EmptyObject = z.object({}).strict();
const NoBody = z.undefined();

export interface RouteSpec<
  TBody extends z.ZodType,
  TQuery extends z.ZodType,
  TParams extends z.ZodType,
  TResponse extends z.ZodType,
  TAccess extends Access,
> {
  method: HttpMethod;
  /** Who may call this route. Required on every route (build rule 6). */
  access: TAccess;
  /**
   * State-changing routes require the CSRF header by default. Only routes that browsers never
   * call with cookies (signed webhooks) may switch it off.
   */
  csrf?: boolean;
  /** Express-style path relative to the router, e.g. "/orders/:id". */
  path: string;
  summary: string;
  tags: string[];
  /** Omitted = the request must have no body. */
  body?: TBody;
  /** Omitted = the request must have no query parameters. */
  query?: TQuery;
  /** Omitted = the path must have no parameters. */
  params?: TParams;
  /** Every response body is parsed through this schema, which strips any field it does not list. */
  response: TResponse;
  /** Success status code. Default 200. A 3xx route redirects with `res.redirect` and returns nothing. */
  successStatus?: number;
  /**
   * 'multipart': the body is form fields plus one `file` (parsed by upload middleware mounted
   * before the route); `body` validates the text fields.
   */
  bodyType?: 'json' | 'multipart';
  /** 'csv': the handler sends text/csv itself and returns nothing. */
  responseType?: 'json' | 'csv';
}

export interface RouteInput<TBody, TQuery, TParams> {
  body: TBody;
  query: TQuery;
  params: TParams;
}

export interface RouteContext<TAuth = unknown> {
  req: Request;
  res: Response;
  /** The signed-in caller, as required by the route's `access`. */
  auth: TAuth;
}

export interface RegisteredRoute {
  method: HttpMethod;
  /** Full path including the router mount point, Express style. */
  path: string;
  summary: string;
  tags: string[];
  body: z.ZodType | undefined;
  query: z.ZodType | undefined;
  params: z.ZodType | undefined;
  response: z.ZodType;
  successStatus: number;
  access: Access;
  csrf: boolean;
  bodyType: 'json' | 'multipart';
  responseType: 'json' | 'csv';
}

export interface SecurityConfig {
  gate: AuthGate | undefined;
  csrf: CsrfConfig;
}

/** Collects every route so the OpenAPI document is generated from the same schemas that validate. */
export class RouteRegistry {
  readonly #routes: RegisteredRoute[] = [];
  readonly security: SecurityConfig;

  constructor(
    security: SecurityConfig = { gate: undefined, csrf: { secure: false, allowedOrigins: [] } },
  ) {
    this.security = security;
  }

  add(route: RegisteredRoute): void {
    const duplicate = this.#routes.some((r) => r.method === route.method && r.path === route.path);
    if (duplicate)
      throw new Error(`Route registered twice: ${route.method.toUpperCase()} ${route.path}`);
    this.#routes.push(route);
  }

  list(): readonly RegisteredRoute[] {
    return this.#routes;
  }
}

/**
 * The only way to add an API route. It validates body, query and params with zod before the
 * handler runs (build rule: schema validation on every route) and filters the response through
 * its schema. Errors go to the central error handler.
 */
export function defineRoute<
  TBody extends z.ZodType = typeof NoBody,
  TQuery extends z.ZodType = typeof EmptyObject,
  TParams extends z.ZodType = typeof EmptyObject,
  TResponse extends z.ZodType = z.ZodType,
  TAccess extends Access = Access,
>(
  router: Router,
  registry: RouteRegistry,
  mountPath: string,
  spec: RouteSpec<TBody, TQuery, TParams, TResponse, TAccess>,
  handler: (
    input: RouteInput<z.output<TBody>, z.output<TQuery>, z.output<TParams>>,
    context: RouteContext<AuthFor<TAccess>>,
  ) => Promise<z.input<TResponse>> | z.input<TResponse>,
): void {
  const bodySchema: z.ZodType = spec.body ?? NoBody;
  const querySchema: z.ZodType = spec.query ?? EmptyObject;
  const paramsSchema: z.ZodType = spec.params ?? EmptyObject;
  const successStatus = spec.successStatus ?? 200;
  const csrf = spec.csrf ?? true;
  const { security } = registry;
  if (spec.access.kind !== 'public' && security.gate === undefined) {
    throw new Error(
      `Route ${spec.method.toUpperCase()} ${spec.path} needs sign-in but no AuthGate is configured`,
    );
  }

  registry.add({
    method: spec.method,
    path: joinPaths(mountPath, spec.path),
    summary: spec.summary,
    tags: spec.tags,
    body: spec.body,
    query: spec.query,
    params: spec.params,
    response: spec.response,
    successStatus,
    access: spec.access,
    csrf,
    bodyType: spec.bodyType ?? 'json',
    responseType: spec.responseType ?? 'json',
  });

  router[spec.method](spec.path, (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      // Order: CSRF, then sign-in and permissions, then input validation.
      if (csrf && isUnsafeMethod(req.method)) assertCsrf(req, security.csrf);
      const auth = (
        security.gate ? await security.gate.resolve(req, spec.access) : null
      ) as AuthFor<TAccess>;
      const input = {
        body: (await bodySchema.parseAsync(req.body)) as z.output<TBody>,
        query: (await querySchema.parseAsync(req.query)) as z.output<TQuery>,
        params: (await paramsSchema.parseAsync(req.params)) as z.output<TParams>,
      };
      const result = await handler(input, { req, res, auth });
      if (res.headersSent) return;
      const body: unknown = await spec.response.parseAsync(result);
      if (res.statusCode === 200 && successStatus !== 200) res.status(successStatus);
      res.json(body);
    })().catch(next);
  });
}

function joinPaths(base: string, path: string): string {
  const joined = `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
  return joined.length > 1 ? joined.replace(/\/+$/, '') : joined;
}
