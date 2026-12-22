// Turns a zod validation failure into ONE sentence the model can act on; the only
// place tool-argument errors are worded. Schemas are `.strict()`, so an unknown
// parameter must be answered with the wrong name AND the valid ones.
import type { z } from 'zod';

/** A plain object schema's parameter names, else undefined (no fixed list). */
export function validParameterNames(schema: z.ZodType): string[] | undefined {
  const shape = (schema as { shape?: unknown }).shape;
  return shape && typeof shape === 'object' ? Object.keys(shape as object) : undefined;
}

function label(path: readonly PropertyKey[]): string {
  return path.map(String).join('.');
}

export function formatArgErrors(toolName: string, error: z.ZodError, schema: z.ZodType): string {
  const problems: string[] = [];
  const unknown: string[] = [];
  let unknownAtTopLevel = false;
  for (const issue of error.issues) {
    const field = label(issue.path);
    switch (issue.code) {
      case 'unrecognized_keys': {
        // One issue may carry several keys; worded once below.
        if (field === '') unknownAtTopLevel = true;
        for (const k of issue.keys) unknown.push(field ? `${field}.${k}` : k);
        break;
      }
      case 'invalid_type': {
        // zod v4 only reports the received type in the message; "undefined" means missing.
        const received = /received (\w+)/.exec(issue.message)?.[1];
        if (received === 'undefined') problems.push(`missing required parameter "${field}" (expected ${issue.expected})`);
        else problems.push(`"${field}" must be a ${issue.expected}${received ? ` (received ${received})` : ''}`);
        break;
      }
      case 'invalid_value': {
        // Enum mismatch: list allowed values.
        problems.push(`"${field}" must be one of ${issue.values.map((v) => JSON.stringify(v)).join(', ')}`);
        break;
      }
      default:
        // Anything else: zod's message, prefixed with the field.
        problems.push(field ? `"${field}": ${issue.message}` : issue.message);
    }
  }
  if (unknown.length > 0) {
    let s = `unknown parameter(s) ${unknown.map((k) => `"${k}"`).join(', ')}`;
    // Only top-level keys have this list.
    const valid = unknownAtTopLevel ? validParameterNames(schema) : undefined;
    if (valid) s += `. Valid parameters: ${valid.join(', ')}`;
    problems.unshift(s);
  }
  return `Invalid arguments for ${toolName}: ${problems.join('; ')}. Fix the arguments and call again.`;
}
