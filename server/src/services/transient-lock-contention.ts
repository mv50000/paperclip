// A subset of the upstream paperclipai/paperclip file with the same names, so
// that an upstream sync can replace it. Upstream also reads the code from a
// "Database query failed (XXXXX)" message, which this fork does not produce.
export function postgresErrorCode(error: unknown): string | null {
  for (let value = error, depth = 0; value && typeof value === "object" && depth < 4; depth += 1) {
    const code = (value as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    value = (value as { cause?: unknown }).cause;
  }
  return null;
}

export const DEADLOCK_DETECTED_CODE = "40P01";
