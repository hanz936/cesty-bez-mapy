// Strukturované logování pro edge funkce. JSON na stdout/stderr s polem `event`
// (stejný styl jako _shared/email/sendEmail.ts). E-maily logovat přes maskEmail.

type LogLevel = "info" | "warn" | "error";

/** The query of an address can hold a token or an e-mail, and Deno puts the address of a failed request into the message of the error. */
function withoutQuery(_key: string, value: unknown): unknown {
  return typeof value === "string" ? value.replace(/(https?:\/\/[^\s?]+)\?\S*/g, "$1") : value;
}

function emit(level: LogLevel, event: string, fields: Record<string, unknown>): void {
  const line = JSON.stringify({ level, event, ts: new Date().toISOString(), ...fields }, withoutQuery);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export function logInfo(event: string, fields: Record<string, unknown> = {}): void {
  emit("info", event, fields);
}
export function logWarn(event: string, fields: Record<string, unknown> = {}): void {
  emit("warn", event, fields);
}
export function logError(event: string, fields: Record<string, unknown> = {}): void {
  emit("error", event, fields);
}

export function maskEmail(email: string): string {
  return email.split("@")[1] || "unknown";
}

/** supabase-js returns a failed query as a plain object, which a catch would log as "[object Object]". */
export function queryError(table: string, error: { code?: string; message: string }): Error {
  return new Error(`${table}: ${error.code ?? ""} ${error.message}`);
}
