// RK9 Custom (RK9-1297): approving a hire starts whatever its adapterConfig
// says, so the approval card itself must show the command and its arguments.

const REDACTED_VALUE = "***REDACTED***";
const MAX_LISTED_PATHS = 5;
// A field scrolls after about 17 rows; a narrow phone fits about 25 characters on a row.
const LONG_COMMAND_ROWS = 12;
const NARROW_ROW_LENGTH = 25;
const COMMAND_KEYS = new Set(["command", "args", "extraArgs", "cwd", "url", "method"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * JSON text with invisible characters escaped. Quoting shows where one
 * argument ends, and the escapes stop bidi or blank characters from making the
 * command read differently from what runs.
 */
function visibleText(value: unknown): string {
  return (JSON.stringify(value) ?? "undefined").replace(
    /[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]|(?! )\p{Zs}/gu,
    (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`,
  );
}

/** The same escapes for a name that is shown without quotes. */
export function visibleName(value: string): string {
  return visibleText(value).slice(1, -1);
}

/** Paths of values that the server replaced with the redaction marker. */
export function redactedPayloadPaths(payload: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const visit = (value: unknown, path: string) => {
    if (typeof value === "string") {
      if (value.includes(REDACTED_VALUE)) paths.push(path);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, `${path}[${index}]`));
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, entry] of Object.entries(value)) visit(entry, path ? `${path}.${key}` : key);
  };
  // The snapshot repeats the adapter config that is already listed.
  const { requestedConfigurationSnapshot: _snapshot, ...rest } = payload;
  visit(rest, "");
  return paths;
}

function CommandRow({ label, lines }: { label: string; lines: string[] }) {
  return (
    <div className="flex items-start gap-2">
      <span className="text-muted-foreground w-20 sm:w-24 shrink-0 text-xs pt-0.5">{label}</span>
      <pre className="min-w-0 flex-1 max-h-72 overflow-auto rounded-md bg-muted px-2 py-1 font-mono text-xs text-foreground whitespace-pre-wrap break-all">
        {/* bdo: right-to-left letters must not reorder the text around them */}
        <bdo dir="ltr">{lines.join("\n")}</bdo>
      </pre>
    </div>
  );
}

function argumentLines(value: unknown): string[] {
  // The adapters pass on only the text entries of a list.
  if (!Array.isArray(value)) return [`${visibleText(value)} (ignored: not a list)`];
  if (value.length === 0) return ["None"];
  return value.map((entry) =>
    typeof entry === "string" ? visibleText(entry) : `${visibleText(entry)} (ignored: not text)`,
  );
}

export function HireAdapterCommand({ payload }: { payload: Record<string, unknown> }) {
  // The server falls back to the process adapter when the type is missing.
  const adapterType = String(payload.adapterType ?? "process");
  const config = isRecord(payload.adapterConfig) ? payload.adapterConfig : {};
  const isProcess = adapterType === "process";
  const hasCommand = typeof config.command === "string" && config.command.length > 0;

  const rows: Array<{ label: string; lines: string[] }> = [];
  if (hasCommand) rows.push({ label: "Command", lines: [visibleText(config.command)] });
  else if (isProcess) rows.push({ label: "Command", lines: ["Not set: the agent cannot start"] });
  if (config.args != null || isProcess) {
    rows.push({ label: "Arguments", lines: argumentLines(config.args ?? []) });
  }
  if (config.extraArgs != null) rows.push({ label: "Extra args", lines: argumentLines(config.extraArgs) });
  if (config.cwd != null) rows.push({ label: "Directory", lines: [visibleText(config.cwd)] });
  if (config.url != null) {
    rows.push({ label: "URL", lines: [`${config.method == null ? "" : `${visibleText(config.method)} `}${visibleText(config.url)}`] });
  }

  const length = rows.reduce((sum, row) => sum + row.lines.join("\n").length, 0);
  const lineCount = rows.reduce((sum, row) => sum + row.lines.length, 0);
  const wrappedRows = rows
    .flatMap((row) => row.lines)
    .reduce((sum, line) => sum + Math.ceil(line.length / NARROW_ROW_LENGTH), 0);
  const envNames = isRecord(config.env) ? Object.keys(config.env) : [];
  const otherKeys = Object.keys(config)
    .filter((key) => !COMMAND_KEYS.has(key))
    .map((key) =>
      key === "env" && envNames.length > 0
        ? `env (${envNames.map((name) => visibleName(name)).join(", ")})`
        : visibleName(key),
    );
  const redacted = redactedPayloadPaths(payload);

  return (
    <>
      {rows.map((row) => (
        <CommandRow key={row.label} label={row.label} lines={row.lines} />
      ))}
      {wrappedRows > LONG_COMMAND_ROWS && (
        <p className="text-xs text-foreground" data-testid="hire-long-command">
          The command and its settings have {lineCount} lines and {length} characters. Scroll to the end of each field before you approve.
        </p>
      )}
      {otherKeys.length > 0 && (
        <div className="flex items-start gap-2">
          <span className="text-muted-foreground w-20 sm:w-24 shrink-0 text-xs pt-0.5">Also set</span>
          <span className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
            {otherKeys.join(", ")}. The full request shows the values.
          </span>
        </div>
      )}
      {redacted.length > 0 && (
        <div
          className="rounded-lg border border-amber-500/20 bg-amber-500/10 px-3.5 py-3 text-xs text-foreground"
          data-testid="hire-redacted-values"
        >
          <p className="font-medium text-amber-700 dark:text-amber-300">
            {redacted.length === 1 ? "1 value is hidden" : `${redacted.length} values are hidden`}
          </p>
          <p className="mt-1 wrap-anywhere">
            {redacted.slice(0, MAX_LISTED_PATHS).map((path) => visibleName(path)).join(", ")}
            {redacted.length > MAX_LISTED_PATHS ? ` and ${redacted.length - MAX_LISTED_PATHS} more` : ""}.
            {" "}Ask the requester what these fields contain before you approve.
          </p>
        </div>
      )}
    </>
  );
}
