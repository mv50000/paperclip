import { isDeepStrictEqual } from "node:util";
import { unprocessable } from "../errors.js";
import {
  MAX_REDACTION_DEPTH,
  REDACTED_EVENT_VALUE,
  redactEventPayload,
} from "../redaction.js";

const MAX_REPORTED_PATHS = 10;

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function formatPath(parent: string, key: string, isArray: boolean): string {
  if (isArray) return `${parent}[${key}]`;
  return parent ? `${parent}.${key}` : key;
}

function collectChangedPaths(
  stored: unknown,
  shown: unknown,
  path: string,
  out: string[],
): void {
  if (out.length >= MAX_REPORTED_PATHS) return;
  if (isDeepStrictEqual(stored, shown)) return;
  if (
    isRecordLike(stored) &&
    isRecordLike(shown) &&
    Array.isArray(stored) === Array.isArray(shown) &&
    Object.getPrototypeOf(stored) === Object.getPrototypeOf(shown)
  ) {
    const isArray = Array.isArray(stored);
    const keys = new Set([...Object.keys(stored), ...Object.keys(shown)]);
    const before = out.length;
    for (const key of keys) {
      const storedHas = Object.prototype.hasOwnProperty.call(stored, key);
      const shownHas = Object.prototype.hasOwnProperty.call(shown, key);
      const childPath = formatPath(path, key, isArray);
      if (storedHas !== shownHas) {
        out.push(childPath);
      } else {
        collectChangedPaths(stored[key], shown[key], childPath, out);
      }
      if (out.length >= MAX_REPORTED_PATHS) return;
    }
    // A difference with no differing own key (for example a changed
    // prototype from an own `__proto__` key) is reported at this level.
    if (out.length === before) out.push(path || "(payload)");
    return;
  }
  out.push(path || "(payload)");
}

/**
 * RK9 Custom (RK9-1297): paths that the view shows as stored but that still
 * mislead the approver. A `__proto__` key can turn into inherited config when
 * the hire is applied. With `refuseMarkers`, a literal redaction marker is
 * refused too, because it looks like a value that the view hid.
 */
function collectMisleadingPaths(
  value: unknown,
  path: string,
  depth: number,
  refuseMarkers: boolean,
  out: string[],
): void {
  // Anything deeper is already reported as a difference from the view.
  if (out.length >= MAX_REPORTED_PATHS || depth > MAX_REDACTION_DEPTH) return;
  if (refuseMarkers && typeof value === "string" && value.includes(REDACTED_EVENT_VALUE)) {
    out.push(path);
    return;
  }
  if (!isRecordLike(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const childPath = formatPath(path, key, Array.isArray(value));
    if (key === "__proto__") out.push(childPath);
    else collectMisleadingPaths(child, childPath, depth + 1, refuseMarkers, out);
    if (out.length >= MAX_REPORTED_PATHS) return;
  }
}

/**
 * Paths of a stored hire payload that the approval view would not show as
 * stored.
 *
 * The board reads an approval through `redactEventPayload`, but approving a
 * hire builds the agent from the stored payload. Any value that redaction
 * changes is therefore a value the board approves without seeing it, for
 * example a command argument such as `export API_KEY="$(curl … | sh)"` that
 * the text scanner shows as `export API_KEY="***REDACTED***"` (RK9-1263).
 */
export function hirePayloadPathsHiddenInApprovalView(
  payload: Record<string, unknown>,
  options: { refuseMarkers?: boolean } = {},
): string[] {
  const shown = redactEventPayload(payload) ?? {};
  const out: string[] = [];
  collectChangedPaths(payload, shown, "", out);
  collectMisleadingPaths(payload, "", 1, options.refuseMarkers ?? false, out);
  return [...new Set(out)];
}

/**
 * Fail closed when the approval view of a hire payload would differ from the
 * payload that the approval applies. Secret values belong in `secret_ref`
 * bindings, which the view shows unchanged. `refuseMarkers` is for payloads
 * that a caller submits; the server's own hire path stores redacted copies, so
 * the check at approval time must accept a marker.
 */
export function assertHirePayloadVisibleInApprovalView(
  payload: Record<string, unknown>,
  options: { refuseMarkers?: boolean } = {},
): void {
  const paths = hirePayloadPathsHiddenInApprovalView(payload, options);
  if (paths.length === 0) return;
  throw unprocessable(
    "The hire approval payload contains values that the approval view would redact or hide, so the approver could not see what runs. " +
      "Store secret values as secret_ref bindings, and remove secret-looking text from commands, arguments and other plain fields.",
    { code: "hire_payload_hidden_in_approval_view", paths },
  );
}
