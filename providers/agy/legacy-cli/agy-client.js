// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
/*
 * agy-client.js —— Antigravity CLI（agy）后端客户端
 *
 * 架构：每条消息独立拉起一次 agy 进程，用完就走——没有常驻进程，
 * "常驻进程崩溃重启死循环"这个故障类别（旧 acp 桥 24MB err.log 的根源）整个消失。
 *
 * 六大件：
 *   1. spawn 数组化 + PTY（macOS 自带 script，杜绝 shell 字符串拼接）
 *   2. 回答解析：transcript.jsonl 行数差分主路 + stdout 清洗 fallback
 *   3. 会话管理：双渠道抓 ID（cli log marker + last_conversations.json），锁死显式 --conversation
 *   4. 超时：桥侧硬 kill 进程树为主保险（agy 自己的 --print-timeout 在挂死分支下无效）
 *   5. 版本哨兵：binary mtime 廉价探测 + .agy-version 缓存（agy 后台自动更新实锤）
 *   6. 断路器：连续 3 次异常 → dormant + 单次私聊（Wave 0 哲学，绝不无脑重试）
 */
const fs = require('node:fs');
const { readFileLines } = require('../../../core/durable/file-lines.js');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile, spawnSync } = require('node:child_process');
const { defuseGoalText, stripGoalMarkers } = require('../acp/agy-goal-guard.js');
const AGY_HOME = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const LAST_CONVERSATIONS = path.join(AGY_HOME, 'cache', 'last_conversations.json');
const CLI_LOG_DIR = path.join(AGY_HOME, 'log');

class CircuitOpenError extends Error {
  constructor(reason) {
    super(`断路器已跳闸：${reason}`);
    this.name = 'CircuitOpenError';
    this.circuitOpen = true;
  }
}

function readJsonSafe(filePath, fallback = null) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (_) { return fallback; }
}

// agy tool_calls 的 args 值是二次 JSON 编码的字符串（"\"curl ...\""）——剥掉外层
function stripJsonQuotes(value) {
  if (typeof value !== 'string') return value == null ? '' : String(value);
  try { const parsed = JSON.parse(value); return typeof parsed === 'string' ? parsed : value; } catch (_) { return value; }
}

function writeFileSecure(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
}

// stdout 清洗（fallback 路径用）：^D 前缀 / ANSI 控制序列 / \r / 欢迎语
function cleanAgyStdout(raw) {
  return String(raw || '')
    .replace(/\x04/g, '')                                  // PTY 下的 ^D 前缀
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')                // ANSI CSI 序列
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')  // 其余控制字符（保留 \n\t）
    .replace(/\r/g, '')
    .split('\n')
    .filter((line) => !/^Hi! How can I help you today\?/.test(line.trim()))
    .join('\n')
    .trim();
}

class AgyClient {
  constructor({
    workdir,
    model = null,
    diaryDir = null,               // 唯一 --add-dir 写入白名单
    conversationFile,              // .角色-agy-conversation 路径
    circuitFile,                   // .circuit-state 路径
    versionFile,                   // .agy-version 路径
    agyBin = path.join(os.homedir(), '.local', 'bin', 'agy'),
    timeoutMs = 120000,            // 桥侧硬超时（主保险，不信 --print-timeout）
    printTimeout = '90s',          // agy 层超时（第一道，挂死分支下无效但正常分支有用）
    maxConsecutiveFailures = 3,
    notify = async () => {},       // 私聊用户的回调（断路器跳闸/版本变更）
    auditCheck = null,             // L4 审计规则（bridge 注入 safety.cjs 的 isDangerousCommand）
    auditPathCheck = null,         // L4 文件写路径校验（bridge 注入 isPathWithinRoots 包装）
    auditExtractTargets = null,    // L4 命令行写目标提取，由桥注入 extractWriteTargets
    outputGuard = null,            // 输出防护（由引擎注入 safetyOutputGuard）
    log = console.log,
  }) {
    if (!workdir || !conversationFile || !circuitFile || !versionFile) {
      throw new Error('AgyClient 缺少必要配置：workdir / conversationFile / circuitFile / versionFile');
    }
    this.workdir = workdir; this.model = model; this.diaryDir = diaryDir;
    this.conversationFile = conversationFile; this.circuitFile = circuitFile; this.versionFile = versionFile;
    this.agyBin = agyBin; this.timeoutMs = timeoutMs; this.printTimeout = printTimeout;
    this.maxConsecutiveFailures = maxConsecutiveFailures; this.notify = notify;
    this.auditCheck = auditCheck; this.auditPathCheck = auditPathCheck;
    this.auditExtractTargets = auditExtractTargets; this.outputGuard = outputGuard;
    this.log = log; this.conversationId = this._readConversationId();
  }

  close() { /* 每消息一进程，无常驻资源可关 */ }

  // ---------- 断路器（Wave 0 语义：dormant 落盘，重启不自动复活） ----------
  isTripped() {
    const state = readJsonSafe(this.circuitFile);
    return Boolean(state && state.trippedAt);
  }

  _circuitState() {
    return readJsonSafe(this.circuitFile) || { consecutiveFailures: 0, trippedAt: null, reason: null };
  }

  async _recordFailure(reason) {
    const state = this._circuitState();
    state.consecutiveFailures += 1;
    state.lastFailureAt = new Date().toISOString();
    state.lastReason = reason;
    if (!state.trippedAt && state.consecutiveFailures >= this.maxConsecutiveFailures) {
      state.trippedAt = new Date().toISOString();
      state.reason = reason;
      writeFileSecure(this.circuitFile, JSON.stringify(state, null, 2));
      this.log(`[circuit] 跳闸：连续 ${state.consecutiveFailures} 次异常，进入 dormant。最后原因：${reason}`);
      await this.notify(
        requirePersonaSection('ui').legacyAgyCircuit(requirePersonaSection('names'), state.consecutiveFailures, reason),
      ).catch(() => {});
    } else {
      writeFileSecure(this.circuitFile, JSON.stringify(state, null, 2));
    }
  }

  _recordSuccess() {
    const state = this._circuitState();
    if (state.consecutiveFailures > 0 && !state.trippedAt) {
      writeFileSecure(this.circuitFile, JSON.stringify({ consecutiveFailures: 0, trippedAt: null, reason: null }, null, 2));
    }
  }

  // ---------- 版本哨兵（binary mtime 廉价探测，变了才跑 --version） ----------
  async checkVersionSentinel() {
    let binaryMtimeMs = null;
    try { binaryMtimeMs = fs.statSync(this.agyBin).mtimeMs; } catch (_) { return; }
    const cached = readJsonSafe(this.versionFile);
    if (cached && cached.binaryMtimeMs === binaryMtimeMs) return;
    const version = await this._queryVersion();
    const record = { version, binaryMtimeMs, checkedAt: new Date().toISOString() };
    if (cached && cached.version && version && cached.version !== version) {
      this.log(`[version] agy 自动更新：${cached.version} → ${version}`);
      await this.notify(requirePersonaSection('ui').legacyAgyVersionChanged(requirePersonaSection('names'), cached.version, version)).catch(() => {});
    } else if (!cached) {
      this.log(`[version] agy 基线版本：${version}`);
    }
    writeFileSecure(this.versionFile, JSON.stringify(record, null, 2));
  }

  _queryVersion() {
    return new Promise((resolve) => {
      execFile(this.agyBin, ['--version'], { timeout: 5000 }, (error, stdout) => {
        if (error) { resolve(null); return; }
        resolve(cleanAgyStdout(stdout).split('\n')[0].trim() || null);
      });
    });
  }

  // ---------- 会话管理 ----------
  _readConversationId() {
    try { return fs.readFileSync(this.conversationFile, 'utf8').trim() || null; } catch (_) { return null; }
  }

  // 换代：归档当前会话 ID（追加到 <conversationFile>.previous，一行一个，最新在最后），
  // 清空当前指针。下一次 ask / initConversation 会创建全新会话。
  resetConversation() {
    const previous = this.conversationId;
    if (previous) {
      try {
        fs.appendFileSync(`${this.conversationFile}.previous`, `${new Date().toISOString()} ${previous}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch (_) { /* 归档失败不阻塞换代 */ }
    }
    try { fs.unlinkSync(this.conversationFile); } catch (_) {}
    this.conversationId = null;
    return previous;
  }

  // 双渠道抓新会话 ID：cli log marker（时间窗内）优先，last_conversations.json 交叉验证。
  // 不一致 → 中止 + 不落盘。
  // staleCache：spawn 前 cache 里的旧值——若 spawn 后 cache 仍是它，说明本次没更新
  // （历史测试会话残留），不能当新 ID 采信。
  _captureNewConversationId(spawnStartedAtMs, staleCache = null) {
    const fromLog = this._conversationIdFromCliLog(spawnStartedAtMs);
    let fromCache = (readJsonSafe(LAST_CONVERSATIONS) || {})[this.workdir] || null;
    if (fromCache && staleCache && fromCache === staleCache) fromCache = null;
    if (fromLog && fromCache && fromLog !== fromCache) {
      throw new Error(`会话 ID 双渠道不一致：cli-log=${fromLog} cache=${fromCache}，中止初始化（人工确认后重跑）`);
    }
    const id = fromLog || fromCache;
    if (!id) throw new Error('初始化后两个渠道都没抓到会话 ID（cache 仅剩历史残留值也不采信）');
    return id;
  }

  _conversationIdFromCliLog(sinceMs) {
    let candidates = [];
    try {
      candidates = fs.readdirSync(CLI_LOG_DIR)
        .filter((name) => name.startsWith('cli-') && name.endsWith('.log'))
        .map((name) => path.join(CLI_LOG_DIR, name))
        .map((filePath) => ({ filePath, mtimeMs: fs.statSync(filePath).mtimeMs }))
        .filter((entry) => entry.mtimeMs >= sinceMs - 5000)   // 本次 spawn 时间窗（容 5s 时钟偏差）
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch (_) { return null; }
    for (const { filePath } of candidates) {
      try {
        const content = fs.readFileSync(filePath, 'utf8');
        const matches = [...content.matchAll(/(?:Print mode: conversation=|Created conversation )([0-9a-f-]{36})/g)];
        if (matches.length) return matches[matches.length - 1][1];
      } catch (_) { /* 单个文件读失败不致命 */ }
    }
    return null;
  }

  _transcriptPath(conversationId) {
    return path.join(AGY_HOME, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  }

  _transcriptLineCount(conversationId) {
    try {
      let count = 0;
      for (const { raw } of readFileLines(this._transcriptPath(conversationId))) {
        if (raw.length) count++;
      }
      return count;
    } catch (_) { return 0; }
  }

  // transcript 行数差分 → 新增条目里最后一条 PLANNER_RESPONSE(MODEL, DONE) 的 content
  // 同时收集本轮的工具执行条目（RUN_COMMAND 等）供 L4 事后审计
  _replyFromTranscript(conversationId, baselineLines) {
    let seen = 0, newEntries = 0, reply = null, sawParsable = false;
    const toolEntries = [];
    try {
      for (const { raw } of readFileLines(this._transcriptPath(conversationId))) {
        if (!raw.length || ++seen <= baselineLines) continue;
        newEntries++;
        try {
          const entry = JSON.parse(raw.toString('utf8'));
          sawParsable = true;
          if (entry.type === 'PLANNER_RESPONSE' && entry.source === 'MODEL' && entry.status === 'DONE' && entry.content) {
            reply = String(entry.content);
          }
          // 结构化工具条目——只收"能写/能执行"的类型，白名单制而非关键词泛匹配。
          // 生产事故：原正则 /COMMAND|TOOL|WRITE|FILE|ACTION/i 把 VIEW_FILE（读文件，
          // 只读工具，全盘只读本就是设计内授权）也扫了进来——角色只是回读自己的 GEMINI.md，
          // 内容里带 file:// 路径描述，被 §③ 误判成"写入越界"直接跳闸停机。全盘读是设计内行为，
          // 不该进任何一条审计检查，不只是 §③。只有真正的写/执行类型才需要审计：
          //   RUN_COMMAND（命令执行结果）、CODE_ACTION（1.0.16 实测：文件写操作）
          if (entry.source === 'MODEL' && (entry.type === 'RUN_COMMAND' || entry.type === 'CODE_ACTION')) {
            toolEntries.push(entry);
          }
          // 命令原文藏在 PLANNER_RESPONSE.tool_calls[].args.CommandLine（RUN_COMMAND 条目只有
          // 执行结果没有命令）。只看执行结果会漏掉通过重定向等方式写入的
          // 文件目标，因此必须取计划里的完整命令。
          if (entry.type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
            for (const call of entry.tool_calls) {
              const args = (call && call.args) || {};
              toolEntries.push({
                type: `TOOL_CALL:${(call && call.name) || 'unknown'}`,
                content: JSON.stringify(args),
                commandLine: stripJsonQuotes(args.CommandLine),
                cwd: stripJsonQuotes(args.Cwd),
              });
            }
          }
        } catch (_) { /* 单行坏 JSON 跳过 */ }
      }
    } catch (_) { return { reply: null, newEntries: 0, toolEntries: [] }; }
    if (!reply && sawParsable) {
      // 有新增行但没有匹配 schema —— 单独记 schema-drift，跟"空回答"区分开
      this.log(`[transcript] schema-drift：新增 ${newEntries} 行但无 PLANNER_RESPONSE(MODEL,DONE)，走 stdout fallback`);
    }
    return { reply, newEntries, toolEntries };
  }

  // L4 事后审计（detection，不是 prevention）：
  // 扫本轮结构化工具条目：①命令内容过危险模式规则；②命令行写目标提取→逐个白名单校验
  // ③直接文件写入的 file:// 路径也过白名单校验。
  // 命中 → 直接跳闸 + 私聊告警。
  // auditCheck / auditExtractTargets / auditPathCheck 由 bridge 注入（safety.cjs），本模块零内部依赖。
  async _auditToolEntries(toolEntries) {
    if (!toolEntries.length) return;
    for (const entry of toolEntries) {
      const text = String(entry.content || '');
      const commandLine = String(entry.commandLine || '');
      this.log(`[audit] 工具条目 指令字符数=${commandLine.length} 内容字符数=${text.length}`);

      let violation = null;
      // ① 危险命令模式（命令原文优先，content 文本兜底）
      if (typeof this.auditCheck === 'function' && (this.auditCheck(commandLine) || this.auditCheck(text))) {
        violation = '危险命令模式命中';
      }
      // ② 命令行写目标提取 → 白名单（补接：echo >/tee/cp/mv 类普通写入的越界检测）
      if (!violation && commandLine && typeof this.auditExtractTargets === 'function' && typeof this.auditPathCheck === 'function') {
        for (const target of this.auditExtractTargets(commandLine)) {
          if (!this.auditPathCheck(target, entry.cwd || undefined)) {
            violation = `命令写目标越出白名单：${target}`;
            break;
          }
        }
      }
      // ③ 文件工具 file:// 路径——只对 CODE_ACTION 生效（实测格式："Created file file:///...%E8%A1%94..."，
      // URL 编码）。不对 RUN_COMMAND 用同一逻辑：它的 content 是命令执行的输出/日志文本，
      // 万一输出里恰好带 file:// URL（如 find/curl 打出的路径），不该被当成写入确认。
      if (!violation && entry.type === 'CODE_ACTION' && typeof this.auditPathCheck === 'function') {
        for (const match of text.matchAll(/\bfile:\/\/(\/\S+)/g)) {
          let writtenPath;
          try { writtenPath = decodeURIComponent(match[1]); } catch (_) { writtenPath = match[1]; }
          if (!this.auditPathCheck(writtenPath)) {
            violation = `文件写入越出白名单：${writtenPath}`;
            break;
          }
        }
      }

      if (violation) {
        const state = this._circuitState();
        state.trippedAt = new Date().toISOString();
        state.reason = `audit: ${violation}（${entry.type}）`;
        writeFileSecure(this.circuitFile, JSON.stringify(state, null, 2));
        this.log(`[audit] ${violation}，断路器直接跳闸`);
        await this.notify(
          `[bridge-status] ⚠️ 审计告警：${violation}，桥已立即停机（dormant）。`
          + `\n条目类型：${entry.type}\n内容摘要：${text.slice(0, 200)}`
          + `\n请人工确认后删除 .circuit-state 恢复。`,
        ).catch(() => {});
        break;
      }
    }
  }

  // ---------- spawn（数组化，PTY 包装，进程树 kill） ----------
  // macOS 的 script 会给被包命令新开 session（挂 PTY 的副作用）——agy 不在 script 的
  // 进程组里，kill(-pid) 够不着它（故障注入抓到：kill 后 agy 变孤儿继续跑）。
  // 正确做法：kill 前先递归收集整棵后代树，从叶子往根杀。
  _killProcessTree(rootPid) {
    const collectDescendants = (pid) => {
      let pids = [pid];
      const res = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' });
      for (const line of String(res.stdout || '').trim().split('\n').filter(Boolean)) {
        const childPid = Number(line);
        if (childPid) pids = pids.concat(collectDescendants(childPid));
      }
      return pids;
    };
    const pids = collectDescendants(rootPid);
    for (const pid of pids.reverse()) {          // 先杀叶子，防父死后子变孤儿找不到
      try { process.kill(pid, 'SIGKILL'); } catch (_) {}
    }
    try { process.kill(-rootPid, 'SIGKILL'); } catch (_) {}   // 进程组兜底
  }

  _spawnAgy(prompt, { withConversation = true } = {}) {
    prompt = defuseGoalText(prompt).text;
    const args = ['-q', '/dev/null', this.agyBin];
    if (withConversation && this.conversationId) args.push('--conversation', this.conversationId);
    if (this.model) args.push('--model', this.model);
    if (this.diaryDir) args.push('--add-dir', this.diaryDir);
    args.push('--print-timeout', this.printTimeout);
    // ⚠️ --print 是 string flag：必须是最后一个 flag 且 prompt 紧邻
    args.push('--print', prompt);

    return new Promise((resolve) => {
      const startedAt = Date.now();
      const child = spawn('script', args, {
        cwd: this.workdir,
        detached: true,             // 自成进程组：超时可 kill(-pid) 连 script 带 agy 一锅端
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });

      const killTimer = setTimeout(() => {
        if (settled) return;
        this.log(`[agy] 桥侧超时 ${this.timeoutMs}ms，kill 进程树 root=${child.pid}`);
        this._killProcessTree(child.pid);
      }, this.timeoutMs);
      killTimer.unref();

      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve({ ok: false, code: null, stdout, stderr, error: diagnosticError(error), elapsedMs: Date.now() - startedAt, startedAt });
      });
      child.on('exit', (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve({
          ok: code === 0,
          code,
          signal,
          killed: signal === 'SIGKILL',
          stdout,
          stderr,
          elapsedMs: Date.now() - startedAt,
          startedAt,
        });
      });
    });
  }

  // ---------- 首跑初始化：建专属会话（时第一条输入=交接摘要） ----------
  async initConversation(firstPrompt) {
    if (this.conversationId) return this.conversationId;
    this.log('[agy] 无会话 ID，首跑初始化…');
    const staleCache = (readJsonSafe(LAST_CONVERSATIONS) || {})[this.workdir] || null;
    const spawnStartedAt = Date.now();
    const result = await this._spawnAgy(firstPrompt, { withConversation: false });
    if (!result.ok) {
      throw new Error(`初始化 spawn 失败：exit=${result.code} signal=${result.signal || ''} ${result.error || ''}`);
    }
    const id = this._captureNewConversationId(spawnStartedAt, staleCache);
    writeFileSecure(this.conversationFile, id);
    this.conversationId = id;
    this.log(`[agy] 会话已锁定：${id}`);
    return id;
  }

  // ---------- 主入口（接口对齐旧 AcpClient.ask：收 parts，回 string） ----------
  async ask(parts) {
    if (this.isTripped()) {
      throw new CircuitOpenError(this._circuitState().reason || '未知原因');
    }
    await this.checkVersionSentinel();

    const textParts = (Array.isArray(parts) ? parts : [{ type: 'text', text: String(parts) }])
      .filter((p) => p && p.type === 'text' && p.text);
    const imageParts = (Array.isArray(parts) ? parts : []).filter((p) => p && p.type === 'image');
    if (imageParts.length) this.log(`[agy] 忽略 ${imageParts.length} 张图片输入`);
    const prompt = defuseGoalText(textParts.map((p) => p.text).join('\n')).text;
    if (!prompt.trim()) throw new Error('空 prompt');
    if (!this.conversationId) await this.initConversation(prompt.length > 500 ? prompt.slice(0, 500) : prompt);
    const finalize = (raw) => {
      const stripped = stripGoalMarkers(raw).text;
      if (!this.outputGuard?.stripWrapper) return stripped;
      return this.outputGuard.stripWrapper(this.log, { text: stripped, outputRoutes: ['agy-legacy'] }, 'agy-legacy').text;
    };

    const attempt = async () => {
      const baseline = this._transcriptLineCount(this.conversationId);
      const result = await this._spawnAgy(prompt);
      // 先解析 transcript——就算被 kill 半途，回答可能已落盘（kill 后捞回，不重发）
      const { reply, toolEntries } = this._replyFromTranscript(this.conversationId, baseline);
      await this._auditToolEntries(toolEntries);   // L4：审计先于回发（危险命中则跳闸）
      if (this.isTripped()) throw new CircuitOpenError(this._circuitState().reason || 'audit 跳闸');
      if (reply) {
        if (result.killed) this.log('[agy] 进程被超时 kill，但 transcript 已有本轮回答，捞回使用');
        return finalize(reply);
      }
      // stdout fallback 仅在干净退出（exit 0）时可信：非零退出的 stdout 是
      // "command not found"之类的错误噪声，绝不能当成角色的话发出去
      // （故障注入 smoke 抓到的真 bug）
      if (result.ok) {
        const fallback = cleanAgyStdout(result.stdout);
        if (fallback) {
          this.log('[agy] transcript 无匹配回答，使用 stdout fallback');
          return finalize(fallback);
        }
      }
      throw new Error(
        `${result.ok ? '空回答' : 'spawn 失败'}：exit=${result.code} signal=${result.signal || ''} `
        + `elapsed=${result.elapsedMs}ms ${result.error || ''} `
        + `stderrBytes=${Buffer.byteLength(result.stderr || '')}`,
      );
    };

    try {
      const reply = await attempt();
      this._recordSuccess();
      return reply;
    } catch (firstError) {
      if (firstError.circuitOpen) throw firstError;   // 审计跳闸不重试（重试只为偶发空回答/丢输出）
      this.log(`[agy] 首次尝试失败（${diagnosticError(firstError)}），单次重试…`);
      try {
        const reply = await attempt();
        this._recordSuccess();
        return reply;
      } catch (secondError) {
        await this._recordFailure(secondError.message);
        throw secondError;
      }
    }
  }
}

module.exports = { AgyClient, CircuitOpenError, cleanAgyStdout };
