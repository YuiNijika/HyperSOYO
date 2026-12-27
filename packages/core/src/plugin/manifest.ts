import type { PluginMetadata } from '@hypersoyo/contracts';
import { ManifestValidationError } from '@hypersoyo/contracts';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { valid } from 'semver';

const MetadataSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String()),
    name: Type.String({ pattern: '^[a-z][a-z0-9-]*$' }),
    displayName: Type.String({ minLength: 1 }),
    description: Type.String(),
    version: Type.String({ minLength: 1 }),
    apiVersion: Type.Literal('1'),
    main: Type.String({ minLength: 1 }),
    type: Type.Union([
      Type.Literal('system'),
      Type.Literal('business'),
      Type.Literal('extension'),
    ]),
    enabled: Type.Boolean(),
    dependencies: Type.Record(Type.String({ pattern: '^[a-z][a-z0-9-]*$' }), Type.String()),
    children: Type.Array(Type.String({ pattern: '^[a-z][a-z0-9-]*$' })),
    permissions: Type.Array(Type.String({ minLength: 1 })),
    routes: Type.Optional(
      Type.Object({ prefix: Type.Optional(Type.String({ pattern: '^/' })) }),
    ),
  },
  { additionalProperties: false },
);

export function parsePluginManifest(value: unknown, source: string): PluginMetadata {
  if (!Value.Check(MetadataSchema, value)) {
    const issues = [...Value.Errors(MetadataSchema, value)].map((issue) => ({
      path: issue.path,
      message: issue.message,
      value: issue.value,
    }));
    throw new ManifestValidationError(source, issues);
  }

  const metadata = value as PluginMetadata;
  if (valid(metadata.version) === null) {
    throw new ManifestValidationError(source, [
      { path: '/version', message: 'Must be a valid semantic version', value: metadata.version },
    ]);
  }

  Object.freeze(metadata.dependencies);
  Object.freeze(metadata.children);
  Object.freeze(metadata.permissions);
  if (metadata.routes !== undefined) {
    Object.freeze(metadata.routes);
  }
  return Object.freeze(metadata);
}
