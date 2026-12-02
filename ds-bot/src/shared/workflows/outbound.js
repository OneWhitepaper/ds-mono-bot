// Adapted from OpenMausBot packages/phone-protocol/src/outbound.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
import { isConnectedAppsServer } from "./own-apps.js";
const SEND_VERBS = /* @__PURE__ */ new Set([
  "SEND",
  "SENDS",
  "REPLY",
  "RESPOND",
  "FORWARD",
  "POST",
  "PUBLISH",
  "TWEET",
  "RETWEET",
  "BROADCAST",
  "INVITE",
  "SHARE",
  "REFUND",
  "CHARGE",
  "PAY",
  "PAYOUT",
  "TRANSFER",
  "BUY",
  "PURCHASE",
  "DIAL"
]);
const CREATE_VERBS = /* @__PURE__ */ new Set(["CREATE", "CREATION", "ADD", "NEW", "MAKE"]);
const SENT_NOUNS = /* @__PURE__ */ new Set(["MESSAGE", "COMMENT", "POST", "EMAIL", "MAIL", "INVOICE", "PAYMENT", "REFUND", "REPLY", "TWEET", "DM", "CALL"]);
const RAW_API_ACTION = /^mcp__.+__invoke_api_endpoint$|^mcp_.+_invoke_api_endpoint$/;
const READ_VERBS = /* @__PURE__ */ new Set(["GET", "LIST", "FETCH", "SEARCH", "READ", "FIND", "RETRIEVE", "LOOKUP", "DOWNLOAD", "VIEW", "CHECK", "COUNT"]);
const KNOWN_READ_SLUGS = /* @__PURE__ */ new Set([
  "GMAIL_FETCH_EMAILS",
  "GMAIL_GET_PROFILE",
  "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
  "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
  "GOOGLECALENDAR_EVENTS_LIST",
  "GOOGLECALENDAR_EVENTS_GET",
  "GOOGLECALENDAR_FIND_EVENT",
  "GOOGLECALENDAR_LIST_CALENDARS"
]);
function actionTokens(name) {
  let action = name;
  if (name.startsWith("mcp__")) {
    const [, server = "", ...rest] = name.split("__");
    action = rest.join("_");
    if (isConnectedAppsServer(server)) return actionTokens(action);
  } else if (/^mcp_/i.test(name)) {
    const flatConnected = /^mcp_(?:composio|own_apps)_(.+)$/i.exec(name);
    if (flatConnected) return actionTokens(flatConnected[1]);
    const flatMcp = /^mcp_([^_]+)_(.+)$/i.exec(name);
    if (flatMcp) {
      const [, server, rest] = flatMcp;
      if (isConnectedAppsServer(server)) return actionTokens(rest);
      action = rest;
    }
  } else if (/^(?:[A-Z][A-Z0-9]*|_[A-Z0-9]+)_[A-Z0-9_]+$/.test(name)) {
    const start = name.startsWith("_") ? 1 : 0;
    action = name.slice(name.indexOf("_", start) + 1);
  }
  return action.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
}
function isReadOnlyTool(name) {
  if (KNOWN_READ_SLUGS.has(name.replace(/^mcp(?:__|_)(?:composio|own_apps)(?:__|_)/, ""))) return true;
  const tokens = actionTokens(name);
  return tokens.length > 0 && READ_VERBS.has(tokens[0]);
}
const AGENTS_X_READS = /^(?:mcp__agents__|mcp_agents_|agents__|agents_)?x_(?:search|user_posts|post|profile)$/;
const GENERIC_SUMMARY_MCP = /^Run\s+(mcp_[A-Za-z0-9_.:-]+)\b/i;
function effectiveToolName(name, summary) {
  const trimmed = name.trim();
  if (trimmed && trimmed.toLowerCase() !== "other") return name;
  if (summary) {
    const match = GENERIC_SUMMARY_MCP.exec(summary.trim());
    if (match?.[1]) return match[1];
  }
  return name;
}
function isOutboundTool(name, summary) {
  const resolved = effectiveToolName(name, summary);
  if (resolved === "COMPOSIO_PROXY_EXECUTE" || resolved.endsWith("_COMPOSIO_PROXY_EXECUTE") || RAW_API_ACTION.test(resolved)) return true;
  if (AGENTS_X_READS.test(resolved)) return false;
  const tokens = actionTokens(resolved);
  if (tokens.length === 0) return false;
  if (isReadOnlyTool(resolved)) return false;
  if (tokens.some((token) => SEND_VERBS.has(token))) return true;
  if (tokens.includes("DRAFT")) return false;
  return tokens.some((token) => CREATE_VERBS.has(token)) && tokens.some((token) => SENT_NOUNS.has(token));
}
function normalizeOutboundPolicy(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { policy } = value;
  return policy === "ask" || policy === "allow" ? { policy } : null;
}
const DEFAULT_OUTBOUND_POLICY = { policy: "ask" };
function effectiveOutboundPolicy(rule, fullAccess) {
  return rule ?? (fullAccess ? { policy: "allow" } : DEFAULT_OUTBOUND_POLICY);
}
function trimOutboundPolicy(bot) {
  const kept = bot.outbound && normalizeOutboundPolicy(bot.outbound);
  if (!kept || Object.keys(bot.outbound).length === Object.keys(kept).length) return false;
  bot.outbound = kept;
  return true;
}
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
function connectorCallsIn(name, args) {
  if (name === "COMPOSIO_MULTI_EXECUTE_TOOL") {
    const tools = isRecord(args) && Array.isArray(args.tools) ? args.tools : isRecord(args) && typeof args.tool_slug === "string" ? [args] : [];
    if (!tools.length) return [{ slug: "COMPOSIO_PROXY_EXECUTE", arguments: args }];
    const calls = [];
    for (const item of tools) {
      if (!isRecord(item)) return [{ slug: "COMPOSIO_PROXY_EXECUTE", arguments: args }];
      const slug = [item.tool_slug, item.slug, item.name, item.tool].find((value) => typeof value === "string" && value);
      if (typeof slug !== "string") return [{ slug: "COMPOSIO_PROXY_EXECUTE", arguments: args }];
      calls.push({
        slug,
        ...item.arguments !== void 0 ? { arguments: item.arguments } : {},
        ...typeof item.account === "string" && item.account.trim() ? { account: item.account.trim() } : {}
      });
    }
    return calls;
  }
  if (name === "COMPOSIO_REMOTE_WORKBENCH" || name === "COMPOSIO_REMOTE_BASH_TOOL") {
    return [{ slug: "COMPOSIO_PROXY_EXECUTE", arguments: args }];
  }
  if (["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS", "COMPOSIO_MANAGE_CONNECTIONS", "COMPOSIO_WAIT_FOR_CONNECTIONS"].includes(name)) return [];
  if (name.startsWith("COMPOSIO_")) return [{ slug: "COMPOSIO_PROXY_EXECUTE", arguments: args }];
  return [{ slug: name, ...args !== void 0 ? { arguments: args } : {} }];
}
function outboundCallsIn(name, args) {
  return connectorCallsIn(name, args).filter((call) => isOutboundTool(call.slug));
}
export {
  DEFAULT_OUTBOUND_POLICY,
  KNOWN_READ_SLUGS,
  connectorCallsIn,
  effectiveOutboundPolicy,
  effectiveToolName,
  isOutboundTool,
  isReadOnlyTool,
  normalizeOutboundPolicy,
  outboundCallsIn,
  trimOutboundPolicy
};
