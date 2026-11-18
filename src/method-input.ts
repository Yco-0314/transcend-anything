export type Fields = Record<string, unknown>;

export function fields(value: unknown, keys: readonly string[], optional: readonly string[] = []): Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value)
      || keys.some(key => !Object.hasOwn(value, key))
      || Object.keys(value).some(key => !keys.includes(key) && !optional.includes(key))) {
    throw new Error("Unexpected or missing fields in method comparison.");
  }
  return value as Fields;
}

export function list(value: unknown, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error("Invalid method comparison array size.");
  return value;
}

export function token(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(value)) {
    throw new Error("Invalid method comparison identifier.");
  }
  return value;
}
