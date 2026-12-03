// Adapted from OpenMausBot shared/skill-burger/layers.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
import { connectorCallsIn } from "./outbound.js";
import { isReadOnlyAction } from "./connector-scopes.js";
import { isConnectedAppsServer } from "./own-apps.js";
import { parseRunCommand } from "./run-command.js";
import { nameIsCommand } from "./tool-name.js";
import { PLAIN_APP_TOOL } from "./apps.js";
const MULTI_EXECUTE = "COMPOSIO_MULTI_EXECUTE_TOOL";
const APP_META_TOOL = /^COMPOSIO_(?:SEARCH_TOOLS|GET_TOOL_SCHEMAS|MANAGE_CONNECTIONS|WAIT_FOR_CONNECTIONS?|CHECK_ACTIVE_CONNECTIONS?|INITIATE_CONNECTION|LIST_TOOLKITS)$/;
const APP_CODE_TOOL = /^COMPOSIO_(?:REMOTE_WORKBENCH|REMOTE_BASH_TOOL|PROXY_EXECUTE)$/;
const READ_WORDS = /^(?:batch |bulk )?(?:get|list|fetch|search|read|find|query|lookup|retrieve|view|describe|download)\b/;
const APP_SLUG = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/;
const TWO_WORD_APPS = /* @__PURE__ */ new Set(["MICROSOFT_TEAMS", "GOOGLE_DRIVE", "GOOGLE_DOCS", "GOOGLE_SHEETS", "GOOGLE_CALENDAR", "ZOHO_MAIL", "ZOHO_CRM"]);
const OWN_SERVERS = /* @__PURE__ */ new Set(["agents", "phone", "device", "dweb", "ogb", "data", "memory", "permission"]);
const COMPUTER_SERVERS = { computer: "vm", localComputer: "yourComputer" };
const COMPUTER_LOOK = /^(?:screenshot|get_screen_size|exec_status|move|wait|zoom|cursor_position|list_[a-z_]+|read_[a-z_]+|get_[a-z_]+)$/;
const FILE_WRITE = /* @__PURE__ */ new Set(["Write", "write", "write_file", "create_file"]);
const FILE_EDIT = /* @__PURE__ */ new Set(["Edit", "MultiEdit", "NotebookEdit", "edit", "apply_patch", "str_replace_based_edit_tool"]);
const BROWSER_OPEN = /(?:^|_)(?:navigate|open|open_url|goto|tab_new)$/;
const BROWSER_LOOK = /(?:^|_)(?:snapshot|screenshot|read|get_text|status|tab_list|wait|console|network|evaluate_read)$/;
const browserLook = (bare, input) => BROWSER_LOOK.test(bare) || /(?:^|_)tabs$/.test(bare) && input?.action === "list";
const STATUS_ROW = /^[a-z]+: \S/;
const COORDINATE = /(?:^|__)coordinate_bots$/;
function isServerRow(message) {
  const tool = message.tool;
  if (message.kind !== "activity" || !tool) return false;
  if (tool.itemId) return false;
  return Boolean(message.threadRef || message.comm || message.roomRequest || message.handoff || message.doneWhen || tool.setup || !tool.input && !tool.summary);
}
function redirectTarget(command) {
  return redirectOf(command)?.path ?? null;
}
function redirectOf(command) {
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (char === "\\" && quote !== "'") {
      i += 1;
      continue;
    }
    if ((char === "'" || char === '"') && (quote === null || quote === char)) {
      quote = quote ? null : char;
      continue;
    }
    if (quote || char !== ">") continue;
    const before = command[i - 1] ?? " ";
    if (/[0-9&>-]/.test(before) && before !== " ") continue;
    let j = i + 1;
    const append = command[j] === ">";
    if (append) j += 1;
    if (command[j] === "&" || command[j] === "(") continue;
    while (command[j] === " ") j += 1;
    const target = /^(?:"([^"]+)"|'([^']+)'|["']?([^\s"';|&]+))/.exec(command.slice(j));
    const path = target?.[1] ?? target?.[2] ?? target?.[3];
    if (path && !path.startsWith("/dev/")) return { path, append };
  }
  return null;
}
const FETCH = /(?:^|[\s;&|(])(?:curl|wget)\s[^|;&]*https?:\/\//;
const CLIPPED = /\[(?:additional data|large content|binary content) omitted\]|••••••|«redacted \d+ chars»/;
function parse(text2) {
  if (!text2) return void 0;
  try {
    const value = JSON.parse(text2);
    return value && typeof value === "object" && !Array.isArray(value) ? value : void 0;
  } catch {
    return void 0;
  }
}
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" && value.trim() ? value : void 0;
const baseName = (path) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
const sentence = (words) => words.toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim();
function fileChanges(raw) {
  if (!raw) return void 0;
  try {
    const changes = JSON.parse(raw);
    if (Array.isArray(changes) && changes.length && changes.every((change) => isRecord(change) && typeof change.path === "string" && typeof change.diff === "string")) return { changes };
  } catch {
  }
  return void 0;
}
function slugParts(slug) {
  const tokens = slug.split("_").filter(Boolean);
  const two = tokens.length > 2 ? `${tokens[0]}_${tokens[1]}` : "";
  const appTokens = TWO_WORD_APPS.has(two) ? 2 : 1;
  return { app: tokens.slice(0, appTokens).join("").toLowerCase(), words: sentence(tokens.slice(appTokens).join(" ")) };
}
function splitName(name) {
  if (!name.startsWith("mcp__")) return { server: null, bare: name };
  const [, server = "", ...rest] = name.split("__");
  return { server, bare: rest.join("__") };
}
function isBrowserObservation(message) {
  const { server, bare } = splitName(message.tool?.name ?? "");
  return (/browser/i.test(server ?? "") || /^(?:agent_)?browser_/.test(bare)) && browserLook(bare, parse(message.tool?.input));
}
function appLayer(base, slug, args, clipped, account) {
  if (APP_META_TOOL.test(slug)) return null;
  const { app, words } = slugParts(slug);
  const code = APP_CODE_TOOL.test(slug);
  return {
    ...base,
    kind: code ? "ai" : "app",
    app: code ? void 0 : app,
    tool: slug,
    words: code ? "run code" : words,
    read: !code && (isReadOnlyAction(slug) || READ_WORDS.test(words)),
    replay: code || clipped || !isRecord(args) ? "ai" : "exact",
    ...isRecord(args) ? { args } : {},
    ...account ? { account } : {}
  };
}
function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}
const isId = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(value);
function receiptsIn(output) {
  if (!output) return [];
  let budget = 400;
  const walk = (node) => {
    if (--budget < 0) return [];
    if (typeof node === "string") {
      if (!node.includes("receipts")) return [];
      try {
        return walk(JSON.parse(node));
      } catch {
        return [];
      }
    }
    if (Array.isArray(node)) return node.flatMap(walk);
    if (isRecord(node)) return Array.isArray(node.receipts) ? node.receipts.filter(isRecord) : Object.values(node).flatMap(walk);
    return [];
  };
  return walk(output);
}
function delegateCall(input, output) {
  const ids = Array.isArray(input?.bot_ids) ? input.bot_ids : Array.isArray(input?.botIds) ? input.botIds : [];
  const message = text(input?.message);
  if (!ids.length || !message || text(input?.answers)) return null;
  const receipts = receiptsIn(output);
  const requests = [];
  const bots = ids.filter((id) => typeof id === "string").map((given) => {
    const wanted = given.trim().toLowerCase();
    const receipt = receipts.find((one) => String(one.botId ?? "").toLowerCase() === wanted || String(one.botName ?? "").toLowerCase() === wanted.replace(/^@/, "") || wanted.length >= 8 && String(one.botId ?? "").toLowerCase().startsWith(wanted));
    const id = typeof receipt?.botId === "string" ? receipt.botId : isId(given) ? given : void 0;
    const name = typeof receipt?.botName === "string" ? receipt.botName : isId(given) ? given.slice(0, 8) : given.replace(/^@/, "");
    requests.push({ name, ...id ? { botId: id } : {}, ...typeof receipt?.requestId === "string" ? { requestId: receipt.requestId } : {} });
    return { ...id ? { id } : {}, name };
  });
  const doneWhen = text(input?.done_when) ?? text(input?.doneWhen);
  return { bots, message, ...doneWhen ? { doneWhen } : {}, ...input?.rework === true ? { rework: true } : {}, ...input?.consult === true ? { consult: true } : {}, requests };
}
const RUN_STEP_MARK = "skillBurgerRun";
const isRunStep = (input) => Boolean(input?.includes(`"${RUN_STEP_MARK}"`));
function layersOf(message, live = /* @__PURE__ */ new Set()) {
  const { server, bare } = splitName(message.tool?.name ?? "");
  return layersIn(message, live).map((layer) => ({ ...layer, where: layer.where ?? whereOf(layer, server, bare) }));
}
function whereOf(layer, server, bare) {
  if (layer.kind === "app") return "app";
  if (layer.kind === "browser" || /browser/i.test(server ?? "") || /^(?:agent_)?browser_/.test(bare)) return "browser";
  if (bare === "vm_exec") return "vm";
  if (layer.kind === "ai" && layer.tool.startsWith("COMPOSIO_")) return "app";
  return "bot";
}
function layersIn(message, live) {
  const tool = message.tool;
  if (message.kind !== "activity" || !tool?.name) return [];
  if (STATUS_ROW.test(tool.name) || isServerRow(message)) return [];
  if (isRunStep(tool.input)) return [];
  const status = tool.ok === false ? "failed" : tool.ok === void 0 && live.has(message.id) ? "running" : "done";
  const base = { messageId: message.id, status, ...tool.output ? { output: tool.output } : {} };
  const input = parse(tool.input);
  const clipped = Boolean(tool.input && CLIPPED.test(tool.input));
  const { server, bare } = splitName(tool.name);
  const desk = server ? COMPUTER_SERVERS[server] : void 0;
  if (desk) {
    if (COMPUTER_LOOK.test(bare)) return [];
    if (bare === "exec" || bare === "run_command") {
      const full = text(input?.command);
      if (!full || !parseRunCommand(full)) return [];
      return [{ ...base, id: message.id, kind: "shell", where: desk, tool: `${server}.exec`, words: shellLine(full), read: false, replay: clipped ? "ai" : "exact", args: { command: full } }];
    }
    const url = text(input?.url);
    if (bare === "open_url" && url) {
      let host = url;
      try {
        host = new URL(url).host || url;
      } catch {
      }
      return [{ ...base, id: message.id, kind: "browser", where: desk, tool: `${server}.open_url`, words: host, read: false, replay: clipped ? "ai" : "exact", args: { url } }];
    }
    return [{ ...base, id: message.id, kind: "computer", where: desk, tool: `${server}.${bare}`, words: sentence(bare), read: false, replay: "ai", ...input ? { args: input } : {} }];
  }
  if (bare === "vm_exec") {
    const full = text(input?.command);
    if (!full || !parseRunCommand(full)) return [];
    return [{ ...base, id: message.id, kind: "shell", where: "vm", tool: "vm_exec", words: shellLine(full), read: false, replay: clipped ? "ai" : "exact", args: { command: full } }];
  }
  if (COORDINATE.test(tool.name)) {
    const call = delegateCall(input, tool.output);
    if (!call) return [];
    return [{ ...base, id: message.id, kind: "delegate", tool: "coordinate_bots", words: call.bots.map((bot) => bot.name).join(", "), read: false, replay: clipped ? "ai" : "exact", delegation: { rounds: [[call]], replies: [] } }];
  }
  if (server && OWN_SERVERS.has(server)) return [];
  if (bare === MULTI_EXECUTE) {
    const calls = connectorCallsIn(MULTI_EXECUTE, input ?? {});
    return calls.flatMap((call, index) => {
      const layer = appLayer({ ...base, id: calls.length > 1 ? `${message.id}#${index}` : message.id }, call.slug, call.arguments, clipped || !input, call.account);
      return layer ? [layer] : [];
    });
  }
  const plain = PLAIN_APP_TOOL.exec(bare);
  if (plain && (!server || isConnectedAppsServer(server))) {
    return [{
      ...base,
      id: message.id,
      kind: "app",
      app: plain[1],
      tool: `${plain[1]}.${plain[2]}`,
      words: sentence(plain[2]),
      read: /^(?:search|read|list|get|find|fetch)/.test(plain[2]),
      replay: clipped || !input ? "ai" : "exact",
      ...input ? { args: input } : {}
    }];
  }
  if (APP_SLUG.test(bare) && (!server || isConnectedAppsServer(server))) {
    const layer = appLayer({ ...base, id: message.id }, bare, input, clipped);
    return layer ? [layer] : [];
  }
  if (/browser/i.test(server ?? "") || /^(?:agent_)?browser_/.test(bare)) {
    if (browserLook(bare, input)) return [];
    const url = text(input?.url);
    if (BROWSER_OPEN.test(bare) && url) {
      let host = url;
      try {
        host = new URL(url).host || url;
      } catch {
      }
      return [{ ...base, id: message.id, kind: "browser", tool: bare, words: host, read: false, replay: clipped ? "ai" : "exact", args: { url } }];
    }
    return [{ ...base, id: message.id, kind: "ai", tool: bare, words: sentence(bare.replace(/^(?:agent_)?browser_/, "")), read: false, replay: "ai", ...input ? { args: input } : {} }];
  }
  if (server && !isConnectedAppsServer(server)) {
    return [{ ...base, id: message.id, kind: "app", app: server.toLowerCase(), tool: tool.name, words: sentence(bare), read: /^(?:get|list|search|read|find|fetch|query)/i.test(bare), replay: "ai", ...input ? { args: input } : {} }];
  }
  if (FILE_WRITE.has(bare) || FILE_EDIT.has(bare)) {
    const edit = FILE_EDIT.has(bare) ? input ?? (bare === "edit" ? fileChanges(tool.output) ?? fileChanges(tool.input) : void 0) : void 0;
    const path = text(input?.file_path) ?? text(input?.path) ?? text(input?.notebook_path);
    if (!path) return [{ ...base, id: message.id, kind: "ai", tool: bare, words: "edit files", read: false, replay: "ai", ...edit ? { args: edit } : {} }];
    const content = typeof input?.content === "string" ? input.content : void 0;
    const exact = FILE_WRITE.has(bare) && content !== void 0 && !clipped;
    return [{ ...base, id: message.id, kind: exact ? "file" : "ai", tool: bare, words: baseName(path), read: false, replay: exact ? "exact" : "ai", args: exact ? { path, content } : edit ?? { path } }];
  }
  const command = text(tool.summary) ?? text(input?.command) ?? (nameIsCommand(tool.name) ? tool.name : void 0);
  if (command && (bare === "Bash" || bare === "shell" || bare === "vm_exec" || /^(?:exec_command|run_shell_command|bash|terminal)$/i.test(bare) || nameIsCommand(tool.name) || text(input?.command))) {
    const full = text(input?.command) ?? command;
    const parsed = parseRunCommand(full);
    const writes = redirectTarget(full);
    const fetches = FETCH.test(full);
    if (!parsed && !writes && !fetches) return [];
    const cwd = text(input?.cwd);
    const fetchOnly = !parsed && !writes;
    const words = fetchOnly ? hostOf(/https?:\/\/[^\s"'<>]+/.exec(full)?.[0] ?? "") || shellLine(full) : shellLine(full);
    return [{ ...base, id: message.id, kind: "shell", tool: bare === "vm_exec" ? "vm_exec" : "shell", words, read: fetchOnly, replay: clipped ? "ai" : "exact", args: { command: full, ...cwd ? { cwd } : {} } }];
  }
  return [];
}
function askIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role === "user" && m.kind === "text" && m.text?.trim()) return i;
  }
  return -1;
}
function askTextOf(messages) {
  const index = askIndex(messages);
  return index < 0 ? void 0 : messages[index].text.trim() || void 0;
}
function askOf(messages) {
  const index = askIndex(messages);
  if (index < 0) return void 0;
  const line = messages[index].text.trim().split(/\r?\n/, 1)[0].trim();
  return line || void 0;
}
const CONVERSATION_FOLDER = /(?:[A-Za-z]:)?(?:[\\/][^\s"'`\\/;|&<>()]+)*[\\/]task-workspaces[\\/][0-9a-f-]{36}[\\/][0-9a-f-]{36}/g;
const SETUP = /^(?:cd(?:\s|$)|pwd$|mkdir -p \.?$|echo\b(?![^>]*>)|set -\w+$|export \w+=|true$|:$|[A-Za-z_]\w*=\S*$)/;
function shellLine(command) {
  const clean = command.replace(CONVERSATION_FOLDER, ".").trim();
  const segments = clean.split(/\s*(?:&&|\|\||;|\r?\n)\s*/).map((one) => one.replace(/\s*2>\/dev\/null$/, "").replace(/^[({]\s*/, "").trim()).filter(Boolean);
  const line = (segments.find((one) => !SETUP.test(one)) ?? segments[0] ?? clean).replace(/\s+/g, " ");
  return line.length > 60 ? `${line.slice(0, 59)}\u2026` : line;
}
const sameStep = (a, b) => a.kind === b.kind && a.tool === b.tool && (a.app ?? "") === (b.app ?? "") && a.where === b.where;
function joinDesktop(layers) {
  const out = [];
  for (const layer of layers) {
    const last = out[out.length - 1];
    if (layer.kind === "computer" && last?.kind === "computer" && last.where === layer.where && last.status !== "failed" && layer.status !== "failed") {
      const actions = [...Array.isArray(last.args?.actions) ? last.args.actions : [{ tool: last.tool, ...last.args }], { tool: layer.tool, ...layer.args }];
      const words = [.../* @__PURE__ */ new Set([...last.words.split(", "), layer.words])].join(", ");
      out[out.length - 1] = { ...last, id: layer.id, status: layer.status, words, args: { actions } };
    } else out.push(layer);
  }
  return out;
}
function afterCd(command) {
  const folders = [];
  let rest = command;
  for (let found = LEADING_CD.exec(rest); found; found = LEADING_CD.exec(rest)) {
    folders.push(found[1] ?? found[2] ?? found[3]);
    rest = rest.slice(found[0].length);
  }
  return /(?:^|[;&|(]\s*)cd(?:\s|$)/.test(rest) ? null : { folders, rest };
}
const LEADING_CD = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*&&\s*/;
function resolvePath(parts) {
  const out = [];
  let root = "";
  for (const part of parts) {
    const clean = part.replace(CONVERSATION_FOLDER, ".").replace(/\\/g, "/");
    const absolute = /^(?:[A-Za-z]:)?\//.exec(clean)?.[0];
    if (absolute) {
      root = absolute;
      out.length = 0;
    }
    for (const segment of clean.slice(absolute?.length ?? 0).split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === ".." && out.length && out[out.length - 1] !== "..") out.pop();
      else if (segment !== ".." || !root) out.push(segment);
    }
  }
  return root + out.join("/");
}
function writesTo(layer) {
  const cwd = typeof layer.args?.cwd === "string" ? layer.args.cwd : ".";
  if (layer.kind === "file" && typeof layer.args?.path === "string") return { file: `${layer.where}:${resolvePath([cwd, layer.args.path])}`, append: false };
  if (layer.kind !== "shell" || typeof layer.args?.command !== "string") return null;
  const moved = afterCd(layer.args.command);
  const redirect = moved && redirectOf(moved.rest);
  return redirect ? { file: `${layer.where}:${resolvePath([cwd, ...moved.folders, redirect.path])}`, append: redirect.append } : null;
}
function looked(message) {
  const tool = message.tool;
  if (message.kind !== "activity" || !tool?.name || isServerRow(message) || tool.ok === false) return false;
  const { bare } = splitName(tool.name);
  return browserLook(bare, parse(tool.input)) || /^(?:Read|WebFetch|read_file|view)$/.test(bare) || bare === "Bash" || bare === "shell";
}
function burgerLayers(messages, live = /* @__PURE__ */ new Set()) {
  const run = messages.slice(askIndex(messages) + 1);
  const layers = [];
  let read = false;
  for (const message of run) {
    const found = layersOf(message, live);
    for (const layer of found) {
      if (read) layer.afterRead = true;
      layers.push(layer);
    }
    if (!found.length && looked(message)) read = true;
    if (found.some((layer) => layer.read)) read = true;
  }
  const kept = [];
  const writes = layers.map(writesTo);
  const rewrites = (earlier, later) => {
    const [first, last] = [writes[earlier], writes[later]];
    return Boolean(first && last && !first.append && !last.append && first.file === last.file && !writes.slice(earlier + 1, later).some((between) => between?.append && between.file === first.file));
  };
  const replaced = (earlier, later) => layers[later].status !== "failed" && (sameStep(layers[earlier], layers[later]) && layers[earlier].status === "failed" || rewrites(earlier, later));
  layers.forEach((layer, index) => {
    if (layers.some((_, later) => later > index && replaced(index, later))) return;
    const tries = layers.filter((_, earlier) => earlier < index && replaced(earlier, index)).length;
    kept.push(tries && layer.status !== "failed" ? { ...layer, tries } : layer);
  });
  return groupLayers(kept, run);
}
function groupLayers(layers, messages) {
  let repliesSeen = 0;
  const repliesAt = new Map();
  for (const message of messages) {
    if (message.roomRequest?.phase === "result") repliesSeen += 1;
    repliesAt.set(message.id, repliesSeen);
  }
  const round = new Map(layers.filter(layer => layer.kind === "delegate").map(layer => [layer.id, repliesAt.get(layer.messageId) ?? 0]));
  return withReview(joinDelegations(joinDesktop(layers), round, repliesIn(messages)), messages);
}
function repliesIn(run) {
  const out = /* @__PURE__ */ new Map();
  for (const message of run) {
    const request = message.roomRequest;
    if (request?.phase !== "result" || !request.id) continue;
    out.set(request.id, {
      name: message.from?.name ?? "",
      ...message.from?.botId ? { botId: message.from.botId } : {},
      requestId: request.id,
      ok: message.tool?.ok !== false,
      text: message.tool?.output ?? message.tool?.name ?? message.text ?? ""
    });
  }
  return out;
}
const botsOf = (layer) => new Set((layer.delegation?.rounds.flat() ?? []).flatMap((call) => call.bots.map((bot) => bot.id ?? bot.name)));
function joinDelegations(layers, round, replies) {
  const out = [];
  for (const layer of layers) {
    if (layer.kind !== "delegate" || !layer.delegation) {
      out.push(layer);
      continue;
    }
    const call = layer.delegation.rounds[0][0];
    const sameMode = (one) => Boolean(one.delegation?.rounds[0]?.[0]?.consult) === Boolean(call.consult);
    const last = out[out.length - 1];
    const ids = call.bots.map((bot) => bot.id ?? bot.name);
    if (last?.kind === "delegate" && last.delegation && sameMode(last) && round.get(last.id) === round.get(layer.id) && ids.every(id => !botsOf(last).has(id))) {
      const rounds = last.delegation.rounds;
      rounds[rounds.length - 1].push(call);
      out[out.length - 1] = { ...last, words: [.../* @__PURE__ */ new Set([...last.words.split(", "), ...layer.words.split(", ")])].join(", "), status: last.status === "failed" ? layer.status : last.status };
      round.set(out[out.length - 1].id, round.get(layer.id));
      continue;
    }
    const earlier = [...out].reverse().find((one) => one.kind === "delegate" && sameMode(one) && ids.every((id) => botsOf(one).has(id)));
    if (earlier?.delegation && round.get(earlier.id) !== round.get(layer.id)) {
      const rounds = earlier.delegation.rounds;
      const lastRoundAt = round.get(`${earlier.id}#last`) ?? round.get(earlier.id);
      if (lastRoundAt === round.get(layer.id)) rounds[rounds.length - 1].push(call);
      else rounds.push([call]);
      round.set(`${earlier.id}#last`, round.get(layer.id));
      continue;
    }
    out.push(layer);
  }
  for (const layer of out) {
    if (!layer.delegation) continue;
    layer.delegation.replies = layer.delegation.rounds.flatMap((calls, index) => calls.flatMap((call) => call.requests.flatMap((request) => {
      const reply = request.requestId ? replies.get(request.requestId) : void 0;
      return reply ? [{ ...reply, name: reply.name || request.name, round: index + 1 }] : [];
    })));
    const open = layer.delegation.rounds.flat().some((call) => call.requests.some((request) => request.requestId && !replies.has(request.requestId)));
    if (open && layer.status === "done") layer.status = "running";
  }
  return out;
}
function withReview(layers, run) {
  if (!layers.some((layer) => layer.kind === "delegate") || layers.some((layer) => layer.kind === "delegate" && layer.status === "running")) return layers;
  let lastReply = -1;
  run.forEach((message, index) => {
    if (message.roomRequest?.phase === "result") lastReply = index;
  });
  if (lastReply < 0) return layers;
  const words = run.slice(lastReply + 1).filter((message) => message.role === "bot" && message.kind === "text" && !message.roomRequest && message.text?.trim());
  const verdict = words[words.length - 1];
  if (!verdict) return layers;
  return [...layers, {
    id: verdict.id,
    messageId: verdict.id,
    kind: "ai",
    tool: "review",
    words: "review what came back and report",
    status: "done",
    read: false,
    where: "bot",
    replay: "ai",
    review: true,
    afterRead: true,
    args: { text: verdict.text.trim() }
  }];
}
const BURGER_MIN_LAYERS = 2;
const burgerWorthy = (layers) => layers.length >= BURGER_MIN_LAYERS && layers.some((layer) => !layer.read);
export {
  BURGER_MIN_LAYERS,
  RUN_STEP_MARK,
  askOf,
  askTextOf,
  burgerLayers,
  burgerWorthy,
  groupLayers,
  isBrowserObservation,
  isRunStep,
  isServerRow,
  layersOf,
  redirectTarget
};
