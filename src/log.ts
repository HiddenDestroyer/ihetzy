// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// One JSON object per line. Never pass secrets in fields.
type Fields = Record<string, unknown>;
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;
let threshold: number = LEVELS[(process.env.LOG_LEVEL as Level) ?? "info"] ?? 20;
let sink: (line: string) => void = (line) => process.stdout.write(line + "\n");

function emit(level: Level, event: string, fields?: Fields): void {
  if (LEVELS[level] < threshold) return;
  const rec = { ts: new Date().toISOString(), level, event, ...fields };
  sink(JSON.stringify(rec, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Error ? { name: v.name, message: v.message } : v)));
}

export const log = {
  debug: (event: string, fields?: Fields) => emit("debug", event, fields),
  info: (event: string, fields?: Fields) => emit("info", event, fields),
  warn: (event: string, fields?: Fields) => emit("warn", event, fields),
  error: (event: string, fields?: Fields) => emit("error", event, fields),
  setLevel: (l: Level) => void (threshold = LEVELS[l]),
  setSink: (s: (line: string) => void) => void (sink = s),
};
