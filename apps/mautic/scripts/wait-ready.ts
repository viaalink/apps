#!/usr/bin/env bun
/**
 * Package: mautic
 * Purpose: wait until Mautic's login page answers. Mautic is asked on its local
 *          port the way the proxy asks it, so the wait holds for a Mautic on
 *          plain http and for one that knows itself by an https address (which
 *          sends a plain request on to that address instead of answering it).
 * Usage:   bun packages/mautic/scripts/wait-ready.ts   (from the project folder)
 * Called by: app.yaml (setup step)
 * Exit:    0 when the login page answers, 1 after ten minutes without it.
 *
 * @module
 */
import { askMautic, envGet, ts } from "./_setup-env.ts";

if (!envGet("MAUTIC_PORT")) {
  console.error("[mautic] ERROR: MAUTIC_PORT is not in .env");
  process.exit(1);
}
const until = Date.now() + 600_000;
let last = "";
for (;;) {
  try {
    const answer = await askMautic("/s/login", { signal: AbortSignal.timeout(20_000) });
    if (answer.status === 200 && (await answer.text()).includes("_csrf_token")) break;
    const to = answer.headers.get("location");
    last = `HTTP ${answer.status}${to ? ` to ${to}` : ""}`;
  } catch (error) {
    last = (error as Error).message;
  }
  if (Date.now() > until) {
    console.error(`[mautic] ERROR: Mautic's login page does not answer after 10 minutes (${last}).`);
    process.exit(1);
  }
  await Bun.sleep(3000);
}
ts("✓ Mautic's login page answers.");
