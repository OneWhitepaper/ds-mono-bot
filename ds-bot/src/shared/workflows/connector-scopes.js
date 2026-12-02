// Adapted from OpenMausBot packages/phone-protocol/src/connector-scopes.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
import { KNOWN_READ_SLUGS } from "./outbound.js";
const READ_VERBS = /* @__PURE__ */ new Set(["GET", "LIST", "FETCH", "SEARCH", "READ", "FIND", "RETRIEVE", "LOOKUP", "DOWNLOAD", "VIEW", "CHECK", "COUNT"]);
const TOOLKIT_SLUG = /^(?!__proto__$)[a-z0-9_][a-z0-9_-]{0,63}$/;
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
function toolkitOf(slug) {
  const start = slug.startsWith("_") ? 1 : 0;
  const cut = slug.indexOf("_", start);
  return (cut > start ? slug.slice(0, cut) : slug).toLowerCase();
}
const RESOURCE_FIRST_TOOLKITS = ["highlevel_mcp"];
function isReadOnlyAction(slug, toolkit) {
  if (slug === "COMPOSIO_PROXY_EXECUTE") return false;
  if (KNOWN_READ_SLUGS.has(slug)) return true;
  const resourceFirst = RESOURCE_FIRST_TOOLKITS.find((candidate) => (toolkit ?? candidate) === candidate && slug.startsWith(candidate.toUpperCase() + "_"));
  const cut = resourceFirst ? resourceFirst.length : toolkit ? toolkit.length : toolkitOf(slug).length;
  const action = cut > 0 ? slug.slice(cut + 1) : "";
  const verb = action.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean)[resourceFirst ? 1 : 0];
  return verb !== void 0 && READ_VERBS.has(verb);
}
function normalizeConnectorScopes(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value.apps;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const apps = /* @__PURE__ */ Object.create(null);
  for (const [key, scope] of Object.entries(raw)) {
    const slug = key.trim().toLowerCase();
    if (!TOOLKIT_SLUG.test(slug)) return null;
    if (scope !== "read" && scope !== "write") return null;
    apps[slug] = scope;
  }
  const rawAccounts = value.accounts;
  if (rawAccounts === void 0) return { apps };
  if (!rawAccounts || typeof rawAccounts !== "object" || Array.isArray(rawAccounts)) return null;
  const accounts = /* @__PURE__ */ Object.create(null);
  for (const [key, ids] of Object.entries(rawAccounts)) {
    const slug = key.trim().toLowerCase();
    if (!TOOLKIT_SLUG.test(slug) || !Array.isArray(ids) || !ids.length) return null;
    if (!ids.every((id) => typeof id === "string" && ACCOUNT_ID.test(id))) return null;
    if (Object.hasOwn(apps, slug)) accounts[slug] = [...new Set(ids)];
  }
  return Object.keys(accounts).length ? { apps, accounts } : { apps };
}
function toolkitFor(slug, toolkits) {
  return toolkits.filter((candidate) => slug.startsWith(candidate.toUpperCase() + "_")).sort((a, b) => b.length - a.length)[0] ?? toolkitOf(slug);
}
function accountLimit(scopes, toolkit) {
  return scopes?.accounts && Object.hasOwn(scopes.accounts, toolkit) ? scopes.accounts[toolkit] : void 0;
}
function connectorAccessDecision(scopes, calls, toolkits = []) {
  if (!scopes) return { ok: true };
  for (const call of calls) {
    const toolkit = toolkitFor(call.slug, toolkits);
    const scope = call.slug === "COMPOSIO_PROXY_EXECUTE" || !Object.hasOwn(scopes.apps, toolkit) ? void 0 : scopes.apps[toolkit];
    if (!scope) return { ok: false, slug: call.slug, toolkit, reason: "app" };
    if (scope === "read" && !isReadOnlyAction(call.slug, toolkit)) return { ok: false, slug: call.slug, toolkit, reason: "write" };
    const allowed = accountLimit(scopes, toolkit);
    if (allowed && (!call.account || !allowed.includes(call.account))) return { ok: false, slug: call.slug, toolkit, reason: "account", allowed };
  }
  return { ok: true };
}
function widensConnectorScopes(previous, next) {
  if (!previous) return false;
  if (!next) return true;
  if (Object.entries(next.apps).some(([slug, scope]) => !Object.hasOwn(previous.apps, slug) || scope === "write" && previous.apps[slug] === "read")) return true;
  return Object.entries(previous.accounts ?? {}).some(([slug, ids]) => {
    const after = next.accounts && Object.hasOwn(next.accounts, slug) ? next.accounts[slug] : void 0;
    return after ? after.some((id) => !ids.includes(id)) : Object.hasOwn(next.apps, slug);
  });
}
function grantScopedApps(bot) {
  const tools = bot.connectorTools, scopes = bot.connectorScopes;
  if (!scopes || !tools || typeof tools !== "object" || Array.isArray(tools)) return false;
  const missing = Object.keys(scopes.apps).filter((slug) => !Object.hasOwn(tools, slug));
  if (!missing.length) return false;
  bot.connectorTools = { ...tools, ...Object.fromEntries(missing.map((slug) => [slug, { tools: "*" }])) };
  return true;
}
function describeConnectorScopes(scopes) {
  if (!scopes) return "";
  const entries = Object.entries(scopes.apps);
  if (entries.length === 0) return " This bot has been given no connected apps; do not try to use any.";
  const listed = entries.map(([slug, scope]) => `${slug} (${scope === "read" ? "read only" : "read and write"})`).join(", ");
  const accounts = Object.entries(scopes.accounts ?? {}).map(([slug, ids]) => ` In ${slug}, use only account id ${ids.map((id) => `"${id}"`).join(" or ")}, and name it in each call's account field.`).join("");
  return ` This bot may use only these connected apps: ${listed}. Do not try others, and do not write to a read-only one.${accounts}`;
}
export {
  accountLimit,
  connectorAccessDecision,
  describeConnectorScopes,
  grantScopedApps,
  isReadOnlyAction,
  normalizeConnectorScopes,
  toolkitOf,
  widensConnectorScopes
};
