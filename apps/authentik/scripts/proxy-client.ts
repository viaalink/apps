#!/usr/bin/env bun
/**
 * Package: authentik
 * Purpose: give another app the sign-in in front of it, without a person. A
 *          project asks for that sign-in in its via.yaml (network.caddy.login):
 *          the proxy then asks Authentik on every request, and Authentik must
 *          know the app's address. This makes (or brings up to date) what
 *          Authentik needs for one app:
 *          - a Proxy provider in "Forward auth (single application)" mode whose
 *            external host is the app's address;
 *          - an application for it, <app>-gate, next to the application the
 *            app's own sign-in (OpenID or SAML) may have: that one is not touched;
 *          - the provider in Authentik's embedded outpost, next to the ones
 *            already there.
 *          Works through Authentik's own shell in its container, so it needs
 *          no API token. Safe to repeat: a second run changes nothing; when the
 *          app's address changed, the provider follows it.
 * Usage:   bun packages/authentik/scripts/proxy-client.ts <app> [--external-url=https://app.example.com]
 *              [--name="Shown name"] [--if-asked]
 *          The app's address comes from .env: <APP>_URL (its published
 *          address, written by `via net apply`), else http://localhost:<APP>_PORT.
 *          --if-asked  do it only when the project's via.yaml puts the sign-in in
 *                      front of this app and Authentik runs here; otherwise say why
 *                      not and exit 0. This is how an app's own setup step calls it.
 * Called by: the setup step of an app that can sit behind the sign-in.
 * Output:  a last line `VIA_CHANGED yes|no`: whether anything in Authentik changed.
 * Exit:    0 when Authentik knows the app's address (or nothing was asked), 1 otherwise.
 *
 * @module
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { envGet, projectRoot, ts } from "./_setup-env.ts";

const args = process.argv.slice(2);
const app = args.find((a) => !a.startsWith("--")) ?? "";
const option = (name: string): string => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? "";
if (!/^[a-z0-9][a-z0-9-]*$/.test(app)) {
  console.error('Usage: bun proxy-client.ts <app> [--external-url=https://...] [--name="Shown name"] [--if-asked]');
  process.exit(1);
}
const KEY = app.toUpperCase().replace(/-/g, "_");
const container = `${envGet("CONTAINER_PREFIX")}authentik`;

function fail(message: string): never {
  console.error(`[authentik] ERROR: ${message}`);
  process.exit(1);
}

/**
 * Whether the project's file puts the sign-in in front of this app: network.caddy.login is
 * there and the app's own entry does not say `login: false`, or the app's entry asks for one.
 * The answer names the file, or says why not.
 */
function asked(): { yes: boolean; why: string } {
  type ProjectFile = {
    project?: unknown;
    network?: { caddy?: { login?: unknown }; services?: Record<string, { login?: unknown } | null> };
  };
  const read = (path: string): ProjectFile | null => {
    try {
      const doc = Bun.YAML.parse(readFileSync(path, "utf8"));
      return doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as ProjectFile) : null;
    } catch (error) {
      if (path.endsWith("via.yaml")) fail(`cannot read ${path}: ${(error as Error).message.split("\n")[0]}`);
      return null;
    }
  };
  // The project's file is via.yaml. A project made with an older CLI has it under another name:
  // then it is the YAML file in the project's folder that describes a project and its network.
  const named = join(projectRoot, "via.yaml");
  const file = existsSync(named)
    ? named
    : readdirSync(projectRoot)
        .filter((name) => /\.ya?ml$/.test(name))
        .map((name) => join(projectRoot, name))
        .find((path) => {
          const doc = read(path);
          return doc?.project !== undefined && doc.network !== undefined;
        });
  if (!file) return { yes: false, why: "the project has no via.yaml" };
  const doc = read(file) ?? {};
  const own = doc.network?.services?.[app]?.login;
  if (own === false) return { yes: false, why: `the project's file leaves ${app} without the sign-in (login: false)` };
  if (own && typeof own === "object") return { yes: true, why: file };
  const project = doc.network?.caddy?.login;
  if (project && typeof project === "object") return { yes: true, why: file };
  return { yes: false, why: "the project's file asks for no sign-in in front of its apps (network.caddy.login)" };
}

if (args.includes("--if-asked")) {
  const answer = asked();
  if (!answer.yes) {
    ts(`No sign-in in front of ${app}: ${answer.why}.`);
    console.log("VIA_CHANGED no");
    process.exit(0);
  }
  const state = Bun.spawnSync(["docker", "inspect", "--format", "{{.State.Running}}", container], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (state.stdout.toString().trim() !== "true") {
    // Nobody gets to the app meanwhile: the proxy lets a request through only when Authentik says so.
    ts(
      `Authentik is not running; ${app} stays closed until Authentik knows its address. Run this app's setup again once Authentik is up.`,
    );
    console.log("VIA_CHANGED no");
    process.exit(0);
  }
}

// The address visitors use: the published one, else this machine.
const given = (option("external-url") || envGet(`${KEY}_URL`)).replace(/\/+$/, "");
const port = envGet(`${KEY}_PORT`);
const external = /^https?:\/\/[^/]+$/.test(given) ? given : port ? `http://localhost:${port}` : "";
if (!external) fail(`no address for ${app}: neither ${KEY}_URL nor ${KEY}_PORT is in .env`);

// Where a browser finds Authentik: its published address, else this machine.
const authentikPublished = envGet("AUTHENTIK_URL").replace(/\/+$/, "");
const authentikAddress = /^https?:\/\/[^/]+$/.test(authentikPublished)
  ? { url: authentikPublished, published: true }
  : { url: envGet("AUTHENTIK_PORT") ? `http://localhost:${envGet("AUTHENTIK_PORT")}` : "", published: false };

const python = `
import json, time
from authentik.core.models import Application
from authentik.flows.models import Flow
from authentik.outposts.models import Outpost
from authentik.providers.oauth2.models import ScopeMapping
from authentik.providers.proxy.models import ProxyMode, ProxyProvider, _get_callback_url

app = ${JSON.stringify(app)}
slug = app + "-gate"
name = ${JSON.stringify(option("name"))} or (app + " (sign-in in front)")
external = ${JSON.stringify(external)}
did = []

def flow_for(slug, designation):
    # Authentik makes its own flows a little after its first start; a provider without one answers every sign-in with an error.
    for _ in range(90):
        found = Flow.objects.filter(slug=slug).first() or Flow.objects.filter(designation=designation).first()
        if found is not None:
            return found
        time.sleep(2)
    raise SystemExit("VIA_ERROR Authentik has no " + designation + " flow after three minutes")

# What the outpost asks about a visitor. Authentik makes these a little after its first start, too.
SCOPES = ["goauthentik.io/providers/oauth2/scope-openid", "goauthentik.io/providers/oauth2/scope-profile",
          "goauthentik.io/providers/oauth2/scope-email", "goauthentik.io/providers/oauth2/scope-entitlements",
          "goauthentik.io/providers/proxy/scope-proxy"]
for _ in range(90):
    scopes = list(ScopeMapping.objects.filter(managed__in=SCOPES))
    if len(scopes) == len(SCOPES):
        break
    time.sleep(2)
else:
    print("VIA_ERROR Authentik has no mappings for a proxy provider after three minutes")
    raise SystemExit(1)
outpost = None
for _ in range(90):
    outpost = Outpost.objects.filter(managed="goauthentik.io/outposts/embedded").first()
    if outpost is not None:
        break
    time.sleep(2)
if outpost is None:
    print("VIA_ERROR Authentik has no embedded outpost after three minutes")
    raise SystemExit(1)

# The provider this script made earlier, by its name or by its application.
provider = ProxyProvider.objects.filter(name=slug).first()
application = Application.objects.filter(slug=slug).first()
if provider is None and application is not None and application.provider_id:
    provider = ProxyProvider.objects.filter(pk=application.provider_id).first()
    if provider is None:
        print("VIA_ERROR the application " + slug + " in Authentik has a provider that is not a proxy provider")
        raise SystemExit(1)

if provider is None:
    provider = ProxyProvider(name=slug, mode=ProxyMode.FORWARD_SINGLE, external_host=external,
        authorization_flow=flow_for("default-provider-authorization-implicit-consent", "authorization"),
        invalidation_flow=flow_for("default-provider-invalidation-flow", "invalidation"))
    provider.save()
    provider.set_oauth_defaults()
    provider.save()
    did.append("made the provider for " + external)
else:
    repair = False
    if provider.mode != ProxyMode.FORWARD_SINGLE:
        provider.mode = ProxyMode.FORWARD_SINGLE
        provider.internal_host = ""
        did.append("set the provider to forward auth for a single application")
        repair = True
    if provider.external_host != external:
        did.append("address changed from " + provider.external_host + " to " + external)
        provider.external_host = external
        repair = True
    if provider.authorization_flow_id is None:
        provider.authorization_flow = flow_for("default-provider-authorization-implicit-consent", "authorization")
        did.append("gave the provider its authorization flow")
        repair = True
    if provider.invalidation_flow_id is None:
        provider.invalidation_flow = flow_for("default-provider-invalidation-flow", "invalidation")
        did.append("gave the provider its invalidation flow")
        repair = True
    if sorted(u.url for u in provider.redirect_uris) != sorted(u.url for u in _get_callback_url(external)):
        if not repair:
            did.append("set the addresses the sign-in comes back to")
        repair = True
    have = set(provider.property_mappings.values_list("pk", flat=True))
    if not {s.pk for s in scopes} <= have:
        if not repair:
            did.append("gave the provider the mappings it lacked")
        repair = True
    if repair:
        provider.set_oauth_defaults()
        provider.save()

# A provider serves one application. The app's own sign-in keeps its application (slug <app>).
application = Application.objects.filter(provider=provider).first() or application
if application is None:
    # Next to the app's own tile the gate would be a second one for the same address: it is left out of the library then.
    hidden = Application.objects.filter(slug=app).exists()
    application = Application.objects.create(name=name, slug=slug, provider=provider, meta_launch_url="blank://blank" if hidden else "")
    did.append("made the application " + slug)
elif application.provider_id != provider.pk:
    application.provider = provider
    application.save()
    did.append("gave the application " + application.slug + " its provider")

# The embedded outpost answers the proxy's question; it knows the providers it holds, and keeps the others.
if not outpost.providers.filter(pk=provider.pk).exists():
    outpost.providers.add(provider)
    did.append("added the provider to the embedded outpost")
# Where the outpost sends a visitor's browser to sign in: Authentik's own address (the embedded
# outpost reads it from authentik_host). Without it the outpost names the address it listens on
# inside its container, which no browser reaches.
browser = ${JSON.stringify(authentikAddress.url)}
config = dict(outpost._config)
if browser and config.get("authentik_host", "") != browser and (${authentikAddress.published ? "True" : "False"} or not config.get("authentik_host")):
    config["authentik_host"] = browser
    outpost._config = config
    outpost.save()
    did.append("told the embedded outpost where browsers find Authentik: " + browser)
print("VIA_JSON " + json.dumps({"did": did, "application": application.slug, "client_id": provider.client_id, "outpost": outpost.name, "providers": outpost.providers.count()}))
`;

const run = Bun.spawnSync(["docker", "exec", "-i", container, "ak", "shell"], {
  stdin: Buffer.from(`${python}\n`),
  stdout: "pipe",
  stderr: "pipe",
});
const lines = run.stdout.toString().split("\n");
const refused = lines.filter((l) => l.startsWith("VIA_ERROR ")).pop();
if (refused) fail(refused.slice("VIA_ERROR ".length));
const line = lines.filter((l) => l.startsWith("VIA_JSON ")).pop();
if (!line)
  fail(
    `Authentik's shell gave no answer (exit ${run.exitCode}): ${run.stderr.toString().trim().split("\n").pop() ?? ""}`,
  );
const result = JSON.parse(line.slice("VIA_JSON ".length)) as {
  did: string[];
  application: string;
  client_id: string;
  outpost: string;
  providers: number;
};

/**
 * What the outpost answers the proxy for this address, asked the way the proxy asks. An address
 * it does not know gets 404; one it knows gets a redirect to the sign-in at Authentik's address,
 * as the client of this app's provider.
 */
async function outpostKnows(): Promise<boolean> {
  const authentikPort = envGet("AUTHENTIK_PORT");
  if (!authentikPort) return true;
  const at = new URL(external);
  const answer = await fetch(`http://127.0.0.1:${authentikPort}/outpost.goauthentik.io/auth/caddy`, {
    headers: {
      "X-Forwarded-Proto": at.protocol.replace(":", ""),
      "X-Forwarded-Host": at.host,
      "X-Forwarded-Uri": "/",
      "X-Forwarded-Method": "GET",
    },
    redirect: "manual",
  }).catch(() => null);
  await answer?.body?.cancel();
  if (answer === null || answer.status < 300 || answer.status >= 400) return false;
  // A visitor is sent to Authentik's own address, as this provider's client: an outpost that
  // still holds an older state names another client, or an address only the container knows.
  const to = answer.headers.get("location") ?? "";
  if (authentikAddress.url && !to.startsWith(authentikAddress.url)) return false;
  return new URL(to, external).searchParams.get("client_id") === result.client_id;
}

// The outpost picks a change up by itself, a few seconds later. Until then it refuses the address.
const until = Date.now() + 120_000;
let known = await outpostKnows();
while (!known && Date.now() < until) {
  await Bun.sleep(1000);
  known = await outpostKnows();
}
if (!known) fail(`Authentik's outpost does not answer for ${external} after two minutes`);

ts(
  result.did.length
    ? `✓ Sign-in in front of ${app} (${external}) set in Authentik.`
    : `✓ Sign-in in front of ${app} (${external}) already in Authentik.`,
);
for (const what of result.did) ts(`  ✓ ${what}`);
ts(`  ✓ ${result.outpost} answers for it (${result.providers} provider${result.providers === 1 ? "" : "s"}).`);
console.log(`VIA_CHANGED ${result.did.length ? "yes" : "no"}`);
