import type {
  HyperPlugin,
  Middleware,
  PluginContext,
  RouteDocument,
  RouteSecurityRequirement,
  RouteSchema,
} from '@hypersoyo/contracts';
import { createRouteResponse, HttpError } from '@hypersoyo/contracts';
import { timingSafeEqual } from 'node:crypto';

export interface OpenApiBuildOptions {
  readonly title?: string;
  readonly version?: string;
  readonly description?: string;
  readonly securitySchemes?: Readonly<Record<string, unknown>>;
}

export interface RouteDocumentReader {
  document(pluginName?: string): RouteDocument[];
}

interface OpenApiParameter {
  readonly name: string;
  readonly in: 'path' | 'query';
  readonly required: boolean;
  readonly schema: unknown;
}

export function buildOpenApiDocument(
  routes: readonly RouteDocument[],
  options: OpenApiBuildOptions = {},
): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const sorted = [...routes].sort((left, right) =>
    `${left.url}:${left.method}`.localeCompare(`${right.url}:${right.method}`),
  );

  for (const route of sorted) {
    const path = toOpenApiPath(route.url);
    const item = paths[path] ?? {};
    const method = route.method.toLowerCase();
    item[method] = buildOperation(route);
    paths[path] = item;
  }

  const securitySchemes = options.securitySchemes ?? { bearerAuth: { type: 'http', scheme: 'bearer' } };
  return {
    openapi: '3.1.0',
    info: {
      title: options.title ?? 'HyperSOYO API',
      version: options.version ?? '0.1.0',
      ...(options.description !== undefined ? { description: options.description } : {}),
    },
    paths,
    components: { securitySchemes },
  };
}

function buildOperation(route: RouteDocument): Record<string, unknown> {
  const docs = route.documentation;
  const schema = route.schema;
  const parameterList = [
    ...parameters(schema?.params, 'path'),
    ...parameters(schema?.query, 'query'),
  ];
  const responses = buildResponses(schema);
  const security = docs?.security?.map(toSecurityRequirement);

  return {
    ...(docs?.summary !== undefined ? { summary: docs.summary } : {}),
    ...(docs?.description !== undefined ? { description: docs.description } : {}),
    ...(docs?.operationId !== undefined ? { operationId: docs.operationId } : {}),
    ...(docs?.tags !== undefined ? { tags: [...docs.tags] } : {}),
    ...(docs?.deprecated !== undefined ? { deprecated: docs.deprecated } : {}),
    ...(security !== undefined ? { security } : {}),
    ...(parameterList.length > 0 ? { parameters: parameterList } : {}),
    ...(schema?.body !== undefined
      ? { requestBody: { required: true, content: { 'application/json': { schema: schema.body } } } }
      : {}),
    responses,
  };
}

function parameters(schema: unknown, location: 'path' | 'query'): OpenApiParameter[] {
  if (!isRecord(schema) || !isRecord(schema['properties'])) {
    return [];
  }
  const required = new Set(
    Array.isArray(schema['required'])
      ? schema['required'].filter((value): value is string => typeof value === 'string')
      : [],
  );
  return Object.entries(schema['properties']).map(([name, propertySchema]) => ({
    name,
    in: location,
    required: location === 'path' || required.has(name),
    schema: propertySchema,
  }));
}

function buildResponses(schema: RouteSchema | undefined): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [code, responseSchema] of Object.entries(schema?.responses ?? {})) {
    result[code] = responseEntry(Number(code), responseSchema);
  }
  if (schema?.response !== undefined && result['200'] === undefined) {
    result['200'] = responseEntry(200, schema.response);
  }
  if (Object.keys(result).length === 0) {
    result['200'] = responseEntry(200, undefined);
  }
  return result;
}

function responseEntry(status: number, schema: unknown): Record<string, unknown> {
  return {
    description: status >= 200 && status < 300 ? 'Success' : 'Response',
    ...(schema !== undefined ? { content: { 'application/json': { schema } } } : {}),
  };
}

function toSecurityRequirement(requirement: RouteSecurityRequirement): Record<string, readonly string[]> {
  return { [requirement.scheme]: [...(requirement.scopes ?? [])] };
}

function toOpenApiPath(url: string): string {
  return url.replace(/:([A-Za-z_$][A-Za-z0-9_$]*)/g, '{$1}');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptions(config: Readonly<Record<string, unknown>>): OpenApiBuildOptions {
  const info = isRecord(config['info']) ? config['info'] : {};
  const securitySchemes = isRecord(config['securitySchemes']) ? config['securitySchemes'] : undefined;
  return {
    ...(typeof info['title'] === 'string' ? { title: info['title'] } : {}),
    ...(typeof info['version'] === 'string' ? { version: info['version'] } : {}),
    ...(typeof info['description'] === 'string' ? { description: info['description'] } : {}),
    ...(securitySchemes !== undefined ? { securitySchemes } : {}),
  };
}

export function buildDocsHtml(title: string, documentUrl: string): string {
  const safeTitle = title.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] ?? character);
  const safeUrl = JSON.stringify(documentUrl).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title><style>
body{margin:0;background:#0f1115;color:#e7e9ee;font:14px system-ui,sans-serif}header{padding:24px 32px;border-bottom:1px solid #292d36;display:flex;justify-content:space-between;align-items:center}main{max-width:1100px;margin:24px auto;padding:0 20px}a{color:#8ab4f8}section{background:#171a21;border:1px solid #292d36;border-radius:10px;padding:18px;margin:14px 0}h2{font-size:18px;margin:0 0 12px}.method{display:inline-block;min-width:56px;color:#a7f3d0;font-weight:700}pre{background:#0d1015;padding:12px;border-radius:6px;overflow:auto;font-size:12px}code{color:#c8d3f5}
</style></head><body><header><strong id="title"></strong><a id="json" href="">openapi.json</a></header><main id="routes">Loading…</main>
<script>
(async()=>{const url=${safeUrl};document.getElementById('json').href=url;let res=await fetch(url);if(res.status===401){const token=prompt('OpenAPI Bearer token');if(token){res=await fetch(url,{headers:{Authorization:'Bearer '+token}})}}if(!res.ok){document.getElementById('routes').textContent='Failed to load document';return}const doc=await res.json();document.getElementById('title').textContent=doc.info.title+' '+doc.info.version;const root=document.getElementById('routes');root.textContent='';for(const [path,item] of Object.entries(doc.paths||{})){for(const [method,op] of Object.entries(item)){const box=document.createElement('section');const h=document.createElement('h2');const badge=document.createElement('span');badge.className='method';badge.textContent=method.toUpperCase();h.append(badge,document.createTextNode(' '+path));const summary=document.createElement('p');summary.textContent=op.summary||'';const pre=document.createElement('pre');pre.textContent=JSON.stringify(op,null,2);box.append(h,summary,pre);root.appendChild(box)}}})().catch(err=>{document.getElementById('routes').textContent=String(err)});
</script></body></html>`;
}

export default class OpenApiPlugin implements HyperPlugin {
  public async register(context: PluginContext): Promise<void> {
    const rawToken = context.config['token'];
    if (rawToken !== undefined && (typeof rawToken !== 'string' || rawToken.length < 16)) {
      throw new TypeError('OpenAPI config.token must be undefined or at least 16 characters');
    }
    const token = typeof rawToken === 'string' ? rawToken : undefined;
    const reader = context.services.resolve<RouteDocumentReader>('route.reader');
    const options = readOptions(context.config);
    const documentUrl = typeof context.config['documentUrl'] === 'string'
      ? context.config['documentUrl']
      : '/openapi.json';
    const security = token === undefined ? undefined : [{ scheme: 'bearerAuth' }];

    await context.routes.register([
      {
        method: 'GET',
        url: '/openapi.json',
        preHandler: token === undefined ? [] : [this.authenticate(token)],
        documentation: {
          summary: 'OpenAPI document',
          tags: ['openapi'],
          ...(security !== undefined ? { security } : {}),
        },
        handler: () => createRouteResponse(200, buildOpenApiDocument(reader.document(), options)),
      },
      {
        method: 'GET',
        url: '/docs',
        preHandler: token === undefined ? [] : [this.authenticate(token)],
        documentation: {
          summary: 'API reference',
          tags: ['openapi'],
          ...(security !== undefined ? { security } : {}),
        },
        handler: () => createRouteResponse(200, buildDocsHtml(options.title ?? 'HyperSOYO API', documentUrl), {
          'content-type': 'text/html; charset=utf-8',
        }),
      },
    ]);
  }

  private authenticate(token: string): Middleware {
    const expected = Buffer.from(token);
    return async (request) => {
      const authorization = request.headers['authorization'];
      const provided = typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice(7)
        : '';
      const actual = Buffer.from(provided);
      if (
        provided.length === 0 ||
        expected.length !== actual.length ||
        !timingSafeEqual(expected, actual)
      ) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Invalid OpenAPI token');
      }
    };
  }
}
