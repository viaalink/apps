import { describe, expect, test } from "bun:test";
import { type Credentials, callerKind, pathOnly, requestLine } from "./request-log.ts";

const projectKey = "project-key-0123456789abcdef0123456789abcdef";
const extraKey = "extra-key-0123456789abcdef0123456789abcdef";
const personal = "eyJhbGciOiJIUzI1NiJ9.personal.signature";
const known: Credentials = {
  projectKey,
  extraKeys: [extraKey, ""],
  same: (a, b) => a === b,
  signedIn: (token) => token === personal,
};

describe("how the caller of a request is recognised", () => {
  test("no Authorization header is nobody", async () => {
    expect(await callerKind(undefined, known)).toBe("none");
    expect(await callerKind("", known)).toBe("none");
    expect(await callerKind("Bearer ", known)).toBe("none");
  });
  test("the project's own key, a key the installation added, a sign-in", async () => {
    expect(await callerKind(`Bearer ${projectKey}`, known)).toBe("project key");
    expect(await callerKind(`bearer ${extraKey}`, known)).toBe("extra key");
    expect(await callerKind(`Bearer ${personal}`, known)).toBe("sign-in");
  });
  test("a credential the server does not know is refused, also when checking it throws", async () => {
    expect(await callerKind("Bearer a-guess", known)).toBe("refused");
    expect(await callerKind(`Bearer ${projectKey}x`, known)).toBe("refused");
    const throws: Credentials = {
      ...known,
      signedIn: () => {
        throw new Error("no such token");
      },
    };
    expect(await callerKind("Bearer a-guess", throws)).toBe("refused");
  });
  test("an empty project key or extra key matches nothing", async () => {
    expect(await callerKind("Bearer x", { ...known, projectKey: "", extraKeys: [""] })).toBe("refused");
  });
});

describe("the line a request leaves in the log", () => {
  const time = new Date("2026-11-28T12:00:00.000Z");

  test("time, method, path, status and the caller", () => {
    expect(requestLine({ time, method: "POST", url: "/mcp", status: 401, caller: "none" })).toBe(
      "2026-11-28T12:00:00.000Z request POST /mcp 401 caller=none",
    );
    expect(requestLine({ time, method: "post", url: "/mcp", status: 200, caller: "project key" })).toBe(
      "2026-11-28T12:00:00.000Z request POST /mcp 200 caller=project-key",
    );
  });

  test("a key in the Authorization header is not in the line", async () => {
    for (const key of [projectKey, extraKey, personal, "a-guess-that-is-refused"]) {
      const caller = await callerKind(`Bearer ${key}`, known);
      const line = requestLine({ time, method: "POST", url: "/mcp", status: 200, caller });
      expect(line).not.toContain(key);
      expect(line).not.toContain("Bearer");
    }
  });

  test("the query string, where a link carries its token, is left out", () => {
    const line = requestLine({
      time,
      method: "GET",
      url: `/setup/install.ps1?t=${personal}&code=secret-code#frag`,
      status: 200,
      caller: "none",
    });
    expect(line).toBe("2026-11-28T12:00:00.000Z request GET /setup/install.ps1 200 caller=none");
  });

  test("a path cannot add a line of its own or run on without end", () => {
    expect(pathOnly("/a\nrequest GET /forged 200 caller=project-key")).toBe("/a?request?GET?/forged?200?caller=project-key");
    expect(pathOnly(`/${"x".repeat(500)}`)).toHaveLength(200);
    expect(pathOnly(undefined)).toBe("/");
    expect(requestLine({ time, method: "GE T\n", url: "/", status: 200, caller: "none" })).toContain(" request GET / 200 ");
  });
});
