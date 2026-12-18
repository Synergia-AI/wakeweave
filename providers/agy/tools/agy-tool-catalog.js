// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

/*
 * agy-tool-catalog.js —— 交给 agy 的家里工具清单（tools/list）、每一轮真正能用的工具、工具名对照和权限判断
 * （从 agy-main-executor.js 拆出，行为不变）
 *
 * 状态：清单 Map（名字 → definition.function）和「上次登记给 agy 的可选值」Map 都归执行器持有
 * （this.toolCatalog / this.toolListedEnums，测试会直接读写它们），这里的函数把它们当参数收进来改。
 * isExcluded(name) 由执行器给（排除名单 + 工具开关）。
 */

const { heartbeatRuntime } = require('../../../core/turn/heartbeat-context.js');
const { ENGINE_TOOL_NAMES } = require('./agy-rule-text.js');

// 心跳专属工具里，和私聊工具同名、参数却不同的三个：在给 agy 的清单里用固定的别名登记（摸底 3.3 做法 a）
const HEARTBEAT_TOOL_ALIASES = Object.freeze({
  write_file: 'heartbeat_write_file',
  write_diary: 'heartbeat_write_diary',
  send_to_chat: 'heartbeat_send_to_chat',
});
const HEARTBEAT_ALIAS_REAL = Object.freeze(Object.fromEntries(Object.entries(HEARTBEAT_TOOL_ALIASES).map(([real, alias]) => [alias, real])));

/** 把参数 schema 里所有 enum 收成「路径 → 值数组」（路径用属性名连起来），用来比较「登记给 agy 的」和「这一轮的」。 */
function collectEnums(schema) {
  const out = {};
  const walk = (node, path, depth) => {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) { node.forEach((item, index) => walk(item, `${path}[${index}]`, depth + 1)); return; }
    if (Array.isArray(node.enum)) out[path || '(root)'] = node.enum.slice(0, 200);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'enum' || !value || typeof value !== 'object') continue;
      const next = key === 'properties' || key === 'items' || key === 'anyOf' || key === 'oneOf' || key === 'allOf'
        ? path : (path ? `${path}.${key}` : key);
      walk(value, next, depth + 1);
    }
  };
  walk(schema, '', 0);
  return out;
}

function toolName(tool) {
  const name = tool?.definition?.function?.name;
  return typeof name === 'string' && name ? name : null;
}

/** 排除名单：工具通道开着、名字在 agyMain.tools.exclude 里。 */
function isExcludedName(toolsConfig, name) {
  return toolsConfig.enabled && toolsConfig.exclude.includes(name);
}

/**
 * 心跳那几个工具的固定登记。和私聊同名不同参的三个用别名 heartbeat_*；不撞名的沿用原名，
 * 但已经登记过同名的（例如前台也有的 remind_me）不覆盖。参数结构是静态的，不含逐拍的值。
 */
function registerHeartbeatCatalog(catalog, isExcluded) {
  let schemas = [];
  try {
    schemas = [
      ...require('../../../heartbeat/round/heartbeat-tools.js').heartbeatToolSchemas(),
      ...require('../../../heartbeat/alarm/heartbeat-alarm.js').alarmToolSchemas(),
      require('../../../heartbeat/round/heartbeat-artifact-registry.js').listArtifactsSchema(),
    ];
  } catch (_) { schemas = []; }
  for (const fn of schemas) {
    const alias = HEARTBEAT_TOOL_ALIASES[fn.name];
    const name = alias || fn.name;
    if (isExcluded(name)) continue;
    if (alias) {
      catalog.set(alias, { ...fn, name: alias, description: `（心跳专用，只在心跳那一拍能用）${fn.description}` });
    } else if (!catalog.has(name)) {
      catalog.set(name, fn);
    }
  }
}

/** tools/list 的清单只增不减：见过的引擎工具（排除名单外）都留着；同名以最新的定义为准。 */
function noteCatalog(catalog, tools, isExcluded) {
  for (const tool of tools || []) {
    const name = toolName(tool);
    if (!name || isExcluded(name) || typeof tool.execute !== 'function') continue;
    catalog.set(name, tool.definition.function);
  }
}

/** 读回的工具定义登记进 tools/list 的清单：只登记原来就有实现的（与 noteCatalog 同一条件）。工具开关由调用方先判。 */
function noteDiskCatalog(catalog, tools, isExcluded) {
  for (const tool of tools || []) {
    const fn = tool?.definition?.function;
    if (!fn || !fn.name || !tool.executable || isExcluded(fn.name)) continue;
    catalog.set(fn.name, fn);
  }
}

/**
 * 这一轮能用的工具里，参数可选值和「上次登记给 agy 的清单」不一样的，写成一段当轮说明。
 * 没登记过清单（还没连上）或没有差别时返回空串。
 */
function toolValueNote(allowedTools, listedEnums) {
  const lines = [];
  for (const [name, tool] of allowedTools) {
    const listedJson = listedEnums.get(name);
    if (listedJson === undefined) continue;
    const current = collectEnums(tool?.definition?.function?.parameters);
    if (JSON.stringify(current) === listedJson) continue;
    let listed = {};
    try { listed = JSON.parse(listedJson) || {}; } catch (_) { listed = {}; }
    const seen = new Set();
    for (const [path, values] of Object.entries(current)) {
      if (JSON.stringify(listed[path]) === JSON.stringify(values)) continue;
      const field = path.split('.').pop();
      const key = `${field}\u0000${JSON.stringify(values)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(`· ${name} 的 ${field}：这一轮只能用 ${JSON.stringify(values)}`);
    }
  }
  if (!lines.length) return '';
  return `〔工具可选值·本轮更新：下面这些参数的可选值每一轮都会变，工具清单和工具说明里写的是旧的，以这里为准。〕\n${lines.join('\n')}`;
}

/**
 * 这一轮真正能用的：ask() 算出的 activeTools 里、排除名单外、有实现的。名字 → 工具对象（就是 ask() 那份，带装饰）。
 * 心跳轮：和私聊同名不同参的那三个按别名（heartbeat_*）登记，原名不放进来（心跳轮调私聊版的名字会被拒）。
 */
function turnAllowedTools(input, isExcluded) {
  const allowed = new Map();
  const heartbeat = Boolean(heartbeatRuntime(input?.context));
  for (const tool of input.activeTools || []) {
    const real = toolName(tool);
    const name = heartbeat && real && HEARTBEAT_TOOL_ALIASES[real] ? HEARTBEAT_TOOL_ALIASES[real] : real;
    if (!name || isExcluded(name) || typeof tool.execute !== 'function') continue;
    allowed.set(name, tool);
  }
  return allowed;
}

/** 心跳轮当轮提醒里那段工具名对照（只列这一拍真给了的）。 */
function heartbeatToolNameNote(allowed, serverName) {
  const prefix = `mcp_${serverName}_`;
  const lines = [];
  const describe = { write_file: '（path、content、mode 都必填，mode 只能是 create 或 append）',
    write_diary: '（date 写成 YYYY-MM-DD，title、content 都必填）', send_to_chat: '' };
  for (const [real, alias] of Object.entries(HEARTBEAT_TOOL_ALIASES)) {
    if (allowed.has(alias)) lines.push(`· ${real} → ${prefix}${alias}${describe[real]}`);
  }
  const same = ['request_heartbeat_delivery', 'list_artifacts', 'remind_me', 'cancel_reminder', 'lookup_tool_result'].filter((n) => allowed.has(n));
  if (!lines.length && !same.length) return '';
  return '【这条线上心跳工具的名字】心跳这一拍的写作品、写日记、发消息和私聊那几个同名工具参数不一样，这条线上换了名字：\n'
    + lines.join('\n')
    + '\n上面规则里说的 write_file、write_diary、send_to_chat 就是指这几个；不带 heartbeat_ 的同名工具是私聊用的，这一拍调了会被拒。'
    + (same.length ? `\n${same.join('、')} 名字不变（前面同样带 ${prefix}）。` : '')
    + '\n工具返回里的 sourceId 就是这一拍可以写进 stateDelta、thoughtTouches 的来源编号；没拿到的编号不要编。';
}

/**
 * 群聊批当轮提醒里那段工具名对照：规则里写的名字在这条线上叫什么。
 * 被排除的 web_search 对应这条线自带的 search_web；引擎工具在这条线上带 mcp_<服务器名>_ 前缀。只列这一批真给了的。
 */
function groupToolNameNote(input, allowed, { serverName, isExcluded }) {
  const prefix = `mcp_${serverName}_`;
  const lines = [];
  const offered = new Set((input.activeTools || []).map((t) => toolName(t)).filter(Boolean));
  if (offered.has('web_search') && isExcluded('web_search')) lines.push('· web_search → search_web（这条线自带的联网搜索）');
  for (const name of allowed.keys()) lines.push(`· ${name} → ${prefix}${name}`);
  if (!lines.length) return '';
  return '【这条线上工具的名字】上面规则里写到的工具，在这条线上这样叫：\n' + lines.join('\n')
    + `\n不带 ${prefix} 前缀的同名工具不是${runtimeName('workspaceQualifier')}；这一批没列出来的，这一批不能用。没真的调用过搜索，就不说「我查了」「我搜了」。`;
}

/** 规则文字里要删掉的工具名：排除名单 + 引擎有、但这条线上从没出现过的。 */
function catalogUnavailableNames(catalog, exclude) {
  const names = new Set([...ENGINE_TOOL_NAMES, ...exclude]);
  for (const name of catalog.keys()) names.delete(name);
  return [...names];
}

/** 窗口指纹里的工具清单：每个工具只取名字和参数名（见 agy-reseed.js windowFingerprint 的说明）。 */
function catalogShape(catalog, isExcluded) {
  return [...catalog.entries()]
    .filter(([name]) => !isExcluded(name))
    .map(([name, fn]) => {
      const props = fn?.parameters && typeof fn.parameters === 'object' && fn.parameters.properties && typeof fn.parameters.properties === 'object'
        ? Object.keys(fn.parameters.properties).sort() : [];
      return `${name}(${props.join(',')})`;
    })
    .sort();
}

/** ACP 权限钩子：名字是 mcp_<服务器名>_<工具名>、此刻有本轮在途、这个工具这一轮能用，才 allow。 */
function toolPermission(toolCall, turnContext, serverName) {
  // 本部署的工具（mcp_<服务器名>_…）权限一律放行，能不能用由工具通道判、不能用就回清楚的工具错误。
  // 真机上被权限拒掉的那一轮正文是空的，只能整轮回退；放行后模型拿到「这一轮不能用」能自己回一句话。
  // agy 自带的工具（写文件、跑命令……）照旧一律拒。
  void turnContext;
  const name = String(toolCall?.name || '');
  return name.startsWith(`mcp_${serverName}_`) ? 'allow' : 'deny';
}

/** 工具通道（agy-tool-bridge.js）收到的请求：tools/list 给清单并记下登记的可选值，tools/call 交给 callTool。 */
async function handleToolRequest({ method, params }, { catalog, listedEnums, isExcluded, callTool }) {
  if (method === 'tools/list') {
    const tools = [...catalog.entries()]
      .filter(([name]) => !isExcluded(name))
      .map(([name, fn]) => {
        listedEnums.set(name, JSON.stringify(collectEnums(fn?.parameters)));
        return [name, fn];
      })
      .map(([name, fn]) => ({
        name,
        description: String(fn?.description || ''),
        inputSchema: fn?.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
      }));
    return { tools };
  }
  if (method === 'tools/call') {
    const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
    return callTool(String(params?.name || ''), args);
  }
  throw new Error(`不认识的方法 ${method}`);
}

module.exports = {
  HEARTBEAT_TOOL_ALIASES,
  HEARTBEAT_ALIAS_REAL,
  collectEnums,
  toolName,
  isExcludedName,
  registerHeartbeatCatalog,
  noteCatalog,
  noteDiskCatalog,
  toolValueNote,
  turnAllowedTools,
  heartbeatToolNameNote,
  groupToolNameNote,
  catalogUnavailableNames,
  catalogShape,
  toolPermission,
  handleToolRequest,
};
