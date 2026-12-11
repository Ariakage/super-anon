import type { JsonSchema, JsonSchemaType } from "./types.ts";

/**
 * True for values that behave like a JSON object: a non-null, non-array
 * object. This is the runtime's plain-object check, used for tool
 * arguments and for untrusted JSON-RPC messages alike.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function valueKind(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function matchesType(value: unknown, type: JsonSchemaType): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "null":
      return value === null;
    default:
      return false;
  }
}

/** Deep-equality via JSON serialization, per the V1-03 contract. */
function jsonEquals(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Validates `value` against the supported subset of JSON Schema and
 * returns one issue string per problem found (empty when valid).
 *
 * Supported facets: `type` (with `integer` meaning a finite integer
 * number), `enum` (deep-equal via JSON), object `properties` with
 * `required` and `additionalProperties: false`, and array `items`.
 * Facets are only applied to values of the matching kind when no `type`
 * is given: object facets to plain objects, `items` to arrays.
 *
 * Issue paths start at `$` (or the caller-provided `path`) and use
 * `.key` / `[index]` steps, for example `$.items[0].name`.
 */
export function validateAgainstSchema(
  value: unknown,
  schema: JsonSchema,
  path = "$",
): string[] {
  const issues: string[] = [];

  if (schema.type !== undefined && !matchesType(value, schema.type)) {
    const got =
      schema.type === "integer" && typeof value === "number"
        ? "number (non-integer)"
        : valueKind(value);
    issues.push(`${path}: expected ${schema.type}, got ${got}`);
    return issues;
  }

  if (schema.enum !== undefined) {
    const allowed = schema.enum.some((candidate) => jsonEquals(value, candidate));
    if (!allowed) {
      issues.push(
        `${path}: value ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`,
      );
    }
  }

  if (isPlainObject(value)) {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        issues.push(`${path}.${key}: missing required property "${key}"`);
      }
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        issues.push(
          ...validateAgainstSchema(value[key], propertySchema, `${path}.${key}`),
        );
      }
    }
    if (schema.additionalProperties === false) {
      const declared = new Set(Object.keys(properties));
      for (const key of Object.keys(value)) {
        if (!declared.has(key)) {
          issues.push(`${path}.${key}: additional property "${key}" is not allowed`);
        }
      }
    }
  }

  if (Array.isArray(value) && schema.items !== undefined) {
    for (let index = 0; index < value.length; index += 1) {
      issues.push(
        ...validateAgainstSchema(value[index], schema.items, `${path}[${index}]`),
      );
    }
  }

  return issues;
}
