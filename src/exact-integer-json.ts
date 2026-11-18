import { jsonMemberCount } from "./collection-source.ts";

function isExactInteger(value: number, source?: string) {
  if (!Number.isSafeInteger(value) || !source) return false;
  if (!/[.eE]/u.test(source)) return true;
  const [mantissa, exponent = "0"] = source.split(/[eE]/u);
  const dot = mantissa.indexOf(".");
  const fractionPlaces = dot < 0 ? 0 : mantissa.length - dot - 1;
  const digits = mantissa.replace(/[-.]/gu, "");
  let end = digits.length;
  while (end && digits[end - 1] === "0") end--;
  if (!end) return true;
  if (!value) return false; // A nonzero coefficient underflowed.
  const trailingZeros = digits.length - end;
  return Number(exponent) >= fractionPlaces - trailingZeros;
}

export function parseExactIntegerJson(raw: string, label: string): unknown {
  let members = 0;
  const value = JSON.parse(raw, (_key, entry, context?: { source?: string }) => {
    if (typeof entry === "number" && !isExactInteger(entry, context?.source)) {
      throw new Error("Expected a safe integer written without rounding.");
    }
    if (entry && typeof entry === "object" && !Array.isArray(entry)) members += Object.keys(entry).length;
    return entry;
  });
  if (members !== jsonMemberCount(raw)) throw new Error("Duplicate JSON member in " + label + ".");
  return value;
}
