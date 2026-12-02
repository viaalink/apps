/**
 * One line per request in the server's log: when, what was asked, what was
 * answered, and how the caller was recognised. Enough to see afterwards who
 * called the server; never a key, a token, a cookie, a query string or a body.
 *
 * @module
 */

/** How the caller was recognised. */
export type Caller = "none" | "project key" | "extra key" | "sign-in" | "refused";

/** What the server knows a credential by. */
export interface Credentials {
  /** The project's own key (MCP_SERVER_API_KEY). */
  projectKey: string;
  /** Every other key the installation added. */
  extraKeys: string[];
  /** Compares two secrets in constant time. */
  same: (a: string, b: string) => boolean;
  /** True for a key or token a person got by signing in. */
  signedIn: (token: string) => boolean | Promise<boolean>;
}

/**
 * Who sent the request, from its Authorization header alone.
 * No header: none. A credential the server does not know: refused.
 */
export async function callerKind(authorization: string | undefined, known: Credentials): Promise<Caller> {
  const token = (authorization ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return "none";
  if (known.projectKey && known.same(known.projectKey, token)) return "project key";
  if (known.extraKeys.some((key) => key && known.same(key, token))) return "extra key";
  try {
    if (await known.signedIn(token)) return "sign-in";
  } catch {
    // A token that cannot be checked is not a sign-in.
  }
  return "refused";
}

/** The path of a request address: no query string, no fragment, nothing a terminal would act on, at most 200 characters. */
export function pathOnly(url: string | undefined): string {
  const path = (url ?? "").split(/[?#]/)[0] || "/";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what must not reach the log
  return path.replace(/[\u0000-\u001f\u007f\s]/g, "?").slice(0, 200);
}

/** The line for one answered request. */
export function requestLine(entry: {
  time: Date;
  method: string | undefined;
  url: string | undefined;
  status: number;
  caller: Caller;
}): string {
  const method = (entry.method ?? "").replace(/[^A-Za-z]/g, "").slice(0, 10).toUpperCase() || "-";
  return `${entry.time.toISOString()} request ${method} ${pathOnly(entry.url)} ${entry.status} caller=${entry.caller.replace(" ", "-")}`;
}
