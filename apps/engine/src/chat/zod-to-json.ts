import { z } from "zod";
import type { ToolInputSchema } from "../mcp/tools.js";

/**
 * Minimal zod → JSON Schema converter for the subset of zod used by the Lyra
 * MCP tool defs (no `zod-to-json-schema` dependency is installed). Supported:
 * string / number (+int/min/max/positive/nonnegative) / boolean, enum, literal,
 * array, object (nested), record, union, tuple, nullable, optional, default,
 * describe(). Anything unknown degrades to an empty schema (`{}`), which the
 * Anthropic API accepts. Descriptions and required-ness are preserved so the
 * model gets the same guidance the MCP client sees.
 */

export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema | JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchema[];
  additionalProperties?: boolean | JsonSchema;
  minimum?: number;
  maximum?: number;
  format?: string;
  [k: string]: unknown;
}

/** Unwrap the zod effect/wrapper layers, tracking optionality/description. */
function unwrap(schema: z.ZodTypeAny): {
  inner: z.ZodTypeAny;
  optional: boolean;
  description?: string;
} {
  let s: z.ZodTypeAny = schema;
  let optional = false;
  let description: string | undefined = s._def.description;

  // Peel wrappers until we hit a concrete type.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const def = s._def as { typeName?: string; innerType?: z.ZodTypeAny; description?: string };
    if (def.description && !description) description = def.description;
    const tn = def.typeName;
    if (tn === "ZodOptional" || tn === "ZodDefault") {
      optional = true;
      s = def.innerType as z.ZodTypeAny;
      continue;
    }
    if (tn === "ZodNullable") {
      s = def.innerType as z.ZodTypeAny;
      continue;
    }
    if (tn === "ZodEffects") {
      s = (s._def as { schema: z.ZodTypeAny }).schema;
      continue;
    }
    break;
  }
  if (s._def.description && !description) description = s._def.description;
  return { inner: s, optional, description };
}

/** Convert a single zod type to JSON schema (recursively). */
export function zodTypeToJson(schema: z.ZodTypeAny): JsonSchema {
  const { inner, description } = unwrap(schema);
  const out = convert(inner);
  if (description && !out.description) out.description = description;
  // Nullable → allow null alongside the base type.
  if (isNullable(schema) && typeof out.type === "string") {
    out.type = [out.type, "null"];
  }
  return out;
}

function isNullable(schema: z.ZodTypeAny): boolean {
  let s: z.ZodTypeAny = schema;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const def = s._def as { typeName?: string; innerType?: z.ZodTypeAny; schema?: z.ZodTypeAny };
    if (def.typeName === "ZodNullable") return true;
    if (def.typeName === "ZodOptional" || def.typeName === "ZodDefault") {
      s = def.innerType as z.ZodTypeAny;
      continue;
    }
    if (def.typeName === "ZodEffects") {
      s = def.schema as z.ZodTypeAny;
      continue;
    }
    return false;
  }
}

function convert(s: z.ZodTypeAny): JsonSchema {
  const def = s._def as Record<string, unknown> & { typeName?: string };
  switch (def.typeName) {
    case "ZodString": {
      const out: JsonSchema = { type: "string" };
      return out;
    }
    case "ZodNumber": {
      const out: JsonSchema = { type: "number" };
      const checks = (def.checks as Array<{ kind: string; value?: number }>) ?? [];
      for (const c of checks) {
        if (c.kind === "int") out.type = "integer";
        if (c.kind === "min" && typeof c.value === "number") out.minimum = c.value;
        if (c.kind === "max" && typeof c.value === "number") out.maximum = c.value;
      }
      return out;
    }
    case "ZodBoolean":
      return { type: "boolean" };
    case "ZodEnum":
      return { type: "string", enum: [...((def.values as string[]) ?? [])] };
    case "ZodNativeEnum":
      return { enum: Object.values((def.values as object) ?? {}) };
    case "ZodLiteral":
      return { const: def.value };
    case "ZodArray": {
      const el = def.type as z.ZodTypeAny;
      return { type: "array", items: zodTypeToJson(el) };
    }
    case "ZodTuple": {
      // Draft 2020-12 dropped array-form `items` (per-index schemas) in favor
      // of `prefixItems`; array-form `items` is what draft-07 used and is what
      // Anthropic's validator rejects. A fixed-length tuple of same-typed
      // elements (the only tuples used in this codebase) round-trips fine as
      // a plain array schema with minItems/maxItems.
      const elements = (def.items as z.ZodTypeAny[]) ?? [];
      const itemSchemas = elements.map(zodTypeToJson);
      const first = itemSchemas[0];
      const uniform =
        itemSchemas.length > 0 &&
        itemSchemas.every((s) => JSON.stringify(s) === JSON.stringify(first));
      return {
        type: "array",
        items: uniform ? first : {},
        minItems: elements.length,
        maxItems: elements.length,
      };
    }
    case "ZodObject": {
      const shape =
        typeof def.shape === "function"
          ? (def.shape as () => Record<string, z.ZodTypeAny>)()
          : (def.shape as Record<string, z.ZodTypeAny>);
      return objectSchema(shape);
    }
    case "ZodRecord":
      return {
        type: "object",
        additionalProperties: def.valueType
          ? zodTypeToJson(def.valueType as z.ZodTypeAny)
          : true,
      };
    case "ZodUnion": {
      const opts = (def.options as z.ZodTypeAny[]) ?? [];
      return { anyOf: opts.map(zodTypeToJson) };
    }
    case "ZodNullable":
    case "ZodOptional":
    case "ZodDefault":
      return zodTypeToJson((def.innerType as z.ZodTypeAny));
    case "ZodEffects":
      return zodTypeToJson((def.schema as z.ZodTypeAny));
    case "ZodAny":
    case "ZodUnknown":
      return {};
    default:
      return {};
  }
}

/** Build an object schema (properties + required) from a zod raw shape. */
function objectSchema(shape: Record<string, z.ZodTypeAny>): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [key, field] of Object.entries(shape)) {
    const { optional } = unwrap(field);
    properties[key] = zodTypeToJson(field);
    if (!optional) required.push(key);
  }
  const out: JsonSchema = { type: "object", properties };
  if (required.length) out.required = required;
  return out;
}

/**
 * Convert an MCP tool's raw `inputSchema` (a map of zod types) into the
 * top-level object JSON schema Anthropic's tools param expects.
 */
export function toolInputSchemaToJson(inputSchema: ToolInputSchema): JsonSchema {
  return objectSchema(inputSchema);
}
