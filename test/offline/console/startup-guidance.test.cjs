// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { acquireInstanceLock } = require('../../../core/durable/instance-lock.js');
const { fixture, project, api, authenticate, bytes, fakeToken } = require('../../helpers/console-server-fixture.cjs');
const { createConsoleClient } = require('../../helpers/console-http.cjs');

function launch(t, entry, prepare) {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'startup-'));
  t.after(() => {
    fs.chmodSync(dir.path, 0o700);
    dir.remove();
  });
  const root = dir.path;
  const selection = path.join(root, 'custom-selection.json');
  fs.writeFileSync(selection, '{"deployProfile":"example","personaPack":"example"}');
  const preload = path.join(root, 'offline.cjs');
  fs.writeFileSync(preload, `global.fetch = () => { throw Error('禁止联网'); };
    require('node:net').Server.prototype.listen = () => { throw Error('禁止监听'); };`);
  prepare(root, selection, preload);
  const result = spawnSync(process.execPath, ['--require', preload, entry], { cwd: project, timeout: 8000,
    encoding: 'utf8', env: { PATH: process.env.PATH, OPENSSL_CONF: '/dev/null', AGENT_DEPLOY_ROOT: root,
      AGENT_DEPLOY_SELECTION_FILE: selection } });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /SENSITIVE|TypeError|anonymous_script/);
  return result.stderr;
}

test('选择文件解析错误指向实际选择路径', t => {
  const output = launch(t, 'apps/console/index.cjs', (_, file) => fs.writeFileSync(file, '{SENSITIVE'));
  assert.match(output, /custom-selection\.json.*JSON/);
});

test('部署目录不可写时提示检查运行用户', t => {
  const output = launch(t, 'apps/console/index.cjs', (root, _, preload) => {
    fs.chmodSync(root, 0o500);
    // 特权测试进程可以绕过目录权限。在这种环境模拟同一路径上的系统拒绝。
    if (process.getuid?.() === 0) fs.appendFileSync(preload, `
      const fs = require('node:fs');
      const mkdir = fs.mkdirSync;
      fs.mkdirSync = (file, options) => {
        if (file === process.env.AGENT_DEPLOY_ROOT + '/console') {
          throw Object.assign(new Error('SENSITIVE'), { code: 'EACCES', path: file });
        }
        return mkdir(file, options);
      };`);
  });
  assert.match(output, /部署目录.*运行用户/);
});

test('已有控制台持锁时给出确认原实例的操作且保留锁', t => {
  let file, before, lock;
  try {
    const output = launch(t, 'apps/console/index.cjs', root => {
      fs.mkdirSync(path.join(root, 'console'));
      file = path.join(root, 'console/instance.lock');
      lock = acquireInstanceLock(file);
      before = bytes(file);
    });
    assert.match(output, /已有实例.*确认/);
    assert.equal(bytes(file), before);
  } finally { lock?.release(); }
});

for (const [config, field] of [['{\n"SENSITIVE":', 'JSON'], ['{}', 'privateUserIds'],
  ['{"privateUserIds":"SENSITIVE"}', 'privateUserIds'], ['{"privateUserIds":[1],"familyGroupIds":{}}', 'familyGroupIds']]) {
  test('桥启动指出 config.json 的错误位置或字段 ' + field + ' ' + config.length, t => {
    const output = launch(t, 'bridge.js', root => {
      fs.writeFileSync(path.join(root, 'config.json'), config);
      fs.writeFileSync(path.join(root, '.env'), 'WORKDIR=/example\nBOT_TOKEN=' + fakeToken);
    });
    assert.match(output, new RegExp('config.json.*' + field));
    if (field === 'JSON') assert.match(output, /行|位置|末尾/);
  });
}

for (const [env, missing, present] of [[null, /\.env.*创建/, /ENOENT/],
  ['WORKDIR=/example', /\.env.*BOT_TOKEN/, /WORKDIR/], ['BOT_TOKEN=' + fakeToken, /\.env.*WORKDIR/, /BOT_TOKEN/]]) {
  test('只报实际缺少的环境配置 ' + missing, t => {
    const output = launch(t, 'bridge.js', root => {
      fs.writeFileSync(path.join(root, 'config.json'), '{"privateUserIds":[1]}');
      if (env) fs.writeFileSync(path.join(root, '.env'), env);
    });
    assert.match(output, missing);
    assert.doesNotMatch(output, present);
  });
}

test('坏配置返回可修复的字段提示，凭据和配置原文保持不变', async t => {
  const f = fixture(t);
  const client = await createConsoleClient(t, f.server());
  await authenticate(client, bytes(f.codeFile).trim());
  const file = path.join(f.root, 'config.json');
  const env = path.join(f.root, '.env');
  const before = bytes(env);
  const body = { botToken: fakeToken, ownerId: '7' };
  for (const [field, value] of [['botToken', 'incomplete'], ['ownerId', '0']]) {
    const failure = await api(client, 'PUT', '/setup/telegram', { ...body, [field]: value }, 422);
    assert.equal(failure.error.field, field);
    assert.equal(f.telegramCalls.length, 0);
  }
  for (const [source, field] of [['{\n"SENSITIVE":', 'JSON'], ['{"privateUserIds":"SENSITIVE"}', 'privateUserIds']]) {
    fs.writeFileSync(file, source);
    const result = await api(client, 'PUT', '/setup/telegram', body, 422);
    assert.equal(result.error.code, 'config_invalid');
    assert.equal(result.error.field, field);
    assert.match(result.error.message, /config\.json/);
    assert.doesNotMatch(JSON.stringify(result), /SENSITIVE/);
    assert.equal(bytes(env), before);
    assert.equal(bytes(file), source);
  }
  fs.writeFileSync(file, '{"privateUserIds":[]}');
  assert.equal((await api(client, 'PUT', '/setup/telegram', body)).bot.id, 123456);
});

test('网页按字段显示双语令牌、编号、验证和配置错误', async () => {
  const { createApi, errorText } = await import('../../../services/console/web/api.js');
  const { createTranslator } = await import('../../../services/console/web/i18n.js');
  for (const [code, field, match] of [['invalid', 'botToken', /BotFather/], ['invalid', 'ownerId', /正整数|positive integer/i],
    ['verify_failed', 'botToken', /Telegram/], ['config_invalid', 'privateUserIds', /config\.json.*privateUserIds/]]) {
    const client = createApi({ fetcher: async () => Response.json({ error: { code, field } }, { status: 422 }) });
    await assert.rejects(client.request('/setup/telegram'), error => {
      for (const dictionary of [require('../../../services/console/web/i18n/zh-CN.json'),
        require('../../../services/console/web/i18n/en.json')]) {
        assert.match(errorText(error, createTranslator(dictionary)), match);
      }
      return true;
    });
  }
});

test('已配置的控制台指出损坏的主人字段，仍能用设置页补填', async t => {
  const f = fixture(t);
  const client = await createConsoleClient(t, f.server());
  await authenticate(client, bytes(f.codeFile).trim());
  await api(client, 'PUT', '/setup/telegram', { botToken: fakeToken, ownerId: '7' });
  const config = path.join(f.root, 'config.json');
  fs.writeFileSync(config, '{}');
  const result = await api(client, 'GET', '/telegram', undefined, 422);
  assert.equal(result.error.field, 'privateUserIds');
  const { telegramPage } = await import('../../../services/console/web/pages/telegram.js');
  const { createTranslator } = await import('../../../services/console/web/i18n.js');
  const { installConsoleDom } = require('../../helpers/console-dom.cjs');
  const dom = installConsoleDom(t);
  const page = await telegramPage({
    api: { async request() { throw result.error; } },
    t: createTranslator(require('../../../services/console/web/i18n/zh-CN.json')),
  });
  dom.main.append(page);
  assert.match(page.textContent, /config\.json.*privateUserIds/);
  assert.ok(dom.control('input'));
  assert.equal(result.error.code, 'config_invalid');
  assert.deepEqual(await api(client, 'PUT', '/telegram', { ownerId: '7' }), { ownerId: '7' });
  assert.deepEqual(await api(client, 'GET', '/telegram'), { ownerId: '7' });
});

test('监督进程初始化可选号池时也不打印配置原文', t => {
  const { seed } = require('../../../apps/supervisor/index.cjs');
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'config-seed-'));
  t.after(() => dir.remove());
  fs.writeFileSync(path.join(dir.path, 'config.json'), '{"a":SENSITIVE}');
  assert.throws(() => seed(dir.path, path.join(dir.path, 'socket'), { AGENT_AGY_ENROLLMENT: '1' }), error => {
    assert.doesNotMatch(error.message, /SENSITIVE/);
    assert.match(error.message, /config\.json.*JSON/);
    return true;
  });
});

function nativeConfig(root) {
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    privateUserIds: [7], engineMode: 'daemon', backendMode: 'openrouter', heartbeatEnabled: false,
  }));
  fs.writeFileSync(path.join(root, '.env'), 'WORKDIR=' + root + '\nBOT_TOKEN=' + fakeToken);
}

for (const entry of ['bridge.js', 'apps/bridge/bridge.js']) {
  for (const name of ['offset.txt', '.drop-pending-done']) {
    test(entry + ' 遇到异常 ' + name + ' 时保留原件、释放锁并指明部署目录', t => {
      let dir;
      const output = launch(t, entry, root => {
        dir = root;
        nativeConfig(root);
        fs.writeFileSync(path.join(root, 'offset.txt'), name === 'offset.txt' ? 'SENSITIVE' : '42');
        if (name !== 'offset.txt') fs.mkdirSync(path.join(root, name));
      });
      assert.equal(bytes(path.join(dir, 'offset.txt')), name === 'offset.txt' ? 'SENSITIVE' : '42');
      const marker = fs.lstatSync(path.join(dir, '.drop-pending-done'), { throwIfNoEntry: false });
      if (name === 'offset.txt') assert.equal(marker, undefined);
      else assert.ok(marker.isDirectory());
      assert.equal(fs.existsSync(path.join(dir, '.bridge.lock')), false);
      assert.equal(fs.existsSync(path.join(dir, 'telegram-live.jsonl')), false);
      assert.ok(output.includes(name), output);
      assert.doesNotMatch(output, /\n\s+at /);
      assert.ok(output.includes(dir), output);
      assert.match(output, /收件账/);
    });
  }
}

const engineEntry = 'apps/engine/agent-engine.js';
for (const [entry, label, name] of [[engineEntry, '引擎', '.agent-engine.lock'], ['bridge.js', '桥', '.bridge.lock']]) {
  test(label + '遇到锁冲突时提示核实旧实例并保留锁', t => {
    let lock, file, before;
    try {
      const output = launch(t, entry, root => {
        nativeConfig(root);
        file = path.join(root, name);
        lock = acquireInstanceLock(file);
        before = bytes(file);
      });
      assert.match(output, new RegExp(label + '.*实例.*不要删除锁'));
      assert.equal(bytes(file), before);
      assert.doesNotMatch(output, /\n\s+at /);
    } finally { lock?.release(); }
  });

  test(label + '不能创建锁时给出目录和权限提示', t => {
    const output = launch(t, entry, (root, _, preload) => {
      nativeConfig(root);
      fs.appendFileSync(preload, `
        const fs = require('node:fs');
        for (const method of ['openSync', 'writeFileSync']) {
          const original = fs[method];
          fs[method] = (file, ...args) => {
            if (String(file).includes('${name}')) throw Object.assign(Error('拒绝'), { code:'EACCES', path:file });
            return original(file, ...args);
          };
        }`);
    });
    assert.match(output, new RegExp(label + '.*EACCES.*startup-.*运行用户'));
  });
}

test('引擎损坏配置保留位置且不打印栈', t => {
  const output = launch(t, engineEntry, root => fs.writeFileSync(path.join(root, 'config.json'), '{"SENSITIVE":'));
  assert.match(output, /引擎.*config.json.*位置/);
  assert.doesNotMatch(output, /\n\s+at /);
});

for (const [entry, code] of [[engineEntry, 'EINVAL'], [engineEntry, 'EPERM'], ['apps/console/index.cjs', 'EPERM']]) {
  test(entry + ' 监听失败给修法 ' + code, t => {
    const output = launch(t, entry, (root, _, preload) => {
      nativeConfig(root);
      fs.appendFileSync(preload, `
        require('node:net').Server.prototype.listen = function () {
          process.nextTick(() => this.emit('error', Object.assign(Error('SENSITIVE'), { code: '${code}' })));
          return this;
        };`);
    });
    assert.match(output, new RegExp(code));
    if (entry === engineEntry) assert.match(output, /\.agent-engine\.sock.*\d+ 字节.*短.*权限/);
    else assert.match(output, /127\.0\.0\.1:8787.*权限/);
  });
}

test('手填令牌 401 提示且不打印响应或令牌', async t => {
  const { createTelegramTransport } = require('../../../channels/telegram/transport/bridge-telegram-transport.cjs');
  const logs = [];
  const tg = createTelegramTransport({ api: 'https://example.invalid/bot' + fakeToken, log: line => logs.push(line),
    request: async () => Response.json({ ok: false, error_code: 401, description: 'SENSITIVE' }, { status: 401 }) });
  await assert.rejects(tg('getMe', {}), { status: 401 });
  assert.match(logs.join(''), /401.*\.env.*BOT_TOKEN.*BotFather.*重启/);
  assert.ok(!logs.join('').includes(fakeToken));
  assert.doesNotMatch(logs.join(''), /SENSITIVE/);
});

test('状态等待文案明确双语刷新步骤', async t => {
  const { statusPage } = await import('../../../services/console/web/pages/status.js');
  const { createTranslator } = await import('../../../services/console/web/i18n.js');
  require('../../helpers/console-dom.cjs').installConsoleDom(t);
  for (const locale of ['zh-CN', 'en']) {
    const translate = createTranslator(locale === 'en' ? require('../../../services/console/web/i18n/en.json')
      : require('../../../services/console/web/i18n/zh-CN.json'));
    for (const receiving of [false, true]) {
      const page = await statusPage({ t: translate, locale, api: {
        request: async () => ({ state: 'running', receiving }),
      } });
      assert.equal(/30.*(刷新|refresh)/i.test(page.textContent), !receiving);
    }
  }
});

test('完成前展示旧机器人影响并传递保留菜单选择', async t => {
  const { setupPage } = await import('../../../services/console/web/pages/setup.js');
  const { createTranslator } = await import('../../../services/console/web/i18n.js');
  require('../../helpers/console-dom.cjs').installConsoleDom(t);
  const steps = [{ id: 'finish', status: 'todo' }];
  const sent = [];
  const page = await setupPage({ session: {}, t: createTranslator(require('../../../services/console/web/i18n/zh-CN.json')),
    api: { async request(route, opts) {
      if (route === '/setup/state') return { steps, current: 'finish' };
      sent.push([route, opts.body]);
      return {};
    } } }, { signal: new AbortController().signal });
  assert.match(page.textContent, /轮询.*积压.*覆盖.*自定义命令菜单.*保留/);
  const menu = page.querySelector('select');
  assert.equal(menu.value, 'sync');
  menu.value = 'keep';
  await page.querySelector('[class="primary"]').listeners.click();
  assert.deepEqual(sent, [['/setup/finish', { syncCommandMenu: false }]]);
});

test('手动启动时引擎未就绪给出重启顺序', async t => {
  require('../../../apps/shared/install-agent-deploy-profile.js');
  require('../../../apps/shared/install-agent-persona-pack.js');
  const { createBridgeEngine } = require('../../../apps/bridge/bridge-engine-host.cjs');
  const logs = [];
  t.mock.method(console, 'error', line => logs.push(line));
  t.mock.method(require('../../../core/session/agent-engine-client.js'), 'createAgentEngineClient',
    () => ({ ready: Promise.reject(Object.assign(Error('拒绝'), { code: 'ENOENT' })) }));
  createBridgeEngine({ config: { engineMode: 'daemon' }, isDraining: () => true });
  await Promise.resolve();
  assert.match(logs.join(''), /ENOENT.*手动.*引擎.*桥.*托管/);
});

const rootEngine = 'agent-engine.js';
for (const entry of ['deploy/install-profile', 'apps/console/index.cjs', 'bridge.js', rootEngine,
  'apps/bridge/bridge.js', engineEntry]) {
  test(entry + ' 只指向实际损坏的选择文件，不覆盖、不打印栈', t => {
    for (const bad of ['{"personaPack":"SENSITIVE",', '["SENSITIVE"]']) {
      let custom;
      const output = launch(t, entry, (_, file, preload) => {
        custom = file;
        fs.writeFileSync(file, bad);
        // 模拟默认选择正确，禁止依赖工作树里是否有本地选择。
        fs.appendFileSync(preload, `
          const fs = require('node:fs');
          const read = fs.readFileSync;
          fs.readFileSync = (file, ...args) => String(file).endsWith('/deploy/local/selection.json')
            ? '{"deployProfile":"example","personaPack":"example"}' : read(file, ...args);`);
      });
      assert.equal(bytes(custom), bad);
      assert.ok(output.includes(custom), output);
      assert.match(output, /JSON 对象/);
      assert.match(output, /AGENT_DEPLOY_SELECTION_FILE/);
      assert.doesNotMatch(output, /deploy\/local\/selection\.json|\n\s+at /);
    }
  });
}

for (const status of [401, 404]) {
  test('手填令牌缺冒号时 getMe ' + status + ' 指明修订位置且不泄露原文', async () => {
    const { createTelegramTransport } = require('../../../channels/telegram/transport/bridge-telegram-transport.cjs');
    const logs = [];
    const tg = createTelegramTransport({ api: 'https://example.invalid/botSENSITIVE', log: line => logs.push(line),
      request: async () => new Response('SENSITIVE', { status }) });
    await assert.rejects(tg('getMe', {}), { status, deliveryOutcome: 'unknown' });
    const output = logs.join('');
    assert.match(output, new RegExp('getMe ' + status));
    assert.match(output, /BOT_TOKEN.*BotFather.*冒号.*重启/);
    assert.match(output, /Docker.*\/data 目录下的 \.env/);
    if (status === 404) assert.match(output, /TELEGRAM_API_BASE/);
    assert.doesNotMatch(output, /SENSITIVE|example\.invalid/);
  });
}

test('原生向导完成和手动重启均按页面语言提示启动顺序及随包指南', async t => {
  const { createEngineControl } = require('../../../services/console/server/engine.cjs');
  const { setupPage } = await import('../../../services/console/web/pages/setup.js');
  const { restartText } = await import('../../../services/console/web/pages/status.js');
  const { createTranslator } = await import('../../../services/console/web/i18n.js');
  require('../../helpers/console-dom.cjs').installConsoleDom(t);
  const engine = createEngineControl();
  assert.equal((await engine.status()).state, 'unknown');
  for (const [dict, pattern] of [
    [require('../../../services/console/web/i18n/zh-CN.json'), /先启动引擎.*再启动桥.*docs\/guide\/console\.md/],
    [require('../../../services/console/web/i18n/en.json'), /start the engine.*then start the bridge.*docs\/guide\/console\.en\.md/i],
  ]) {
    const translate = createTranslator(dict);
    const page = await setupPage({ session: {}, t: translate, api: { async request(route) {
      if (route === '/setup/state') return { steps: [{ id: 'finish', status: 'todo' }], current: 'finish' };
      assert.equal(route, '/setup/finish');
      return engine.restart();
    } } }, { signal: new AbortController().signal });
    await page.querySelector('[class="primary"]').listeners.click();
    assert.match(page.textContent, pattern);
    assert.match(restartText(await engine.restart(), translate), pattern);
    assert.equal(restartText({ restarted: true }, translate), translate('engine.restarted'));
    assert.equal(restartText({ restarted: false, instructions: '自定义' }, translate), '自定义');
  }
});

test('明显错格式在请求前可见，仍按原策略尝试五次', t => {
  const output = launch(t, 'bridge.js', (root, _, preload) => {
    nativeConfig(root);
    fs.writeFileSync(path.join(root, '.env'), 'WORKDIR=' + root + '\nBOT_TOKEN=SENSITIVE');
    fs.appendFileSync(preload, `
      const wait = global.setTimeout;
      global.setTimeout = (fn, ms, ...args) => wait(fn, ms === 2000 ? 1 : ms, ...args);
      global.fetch = async url => {
        if (!url.endsWith('/getMe')) throw Error('禁止联网');
        console.error('离线请求');
        return new Response('SENSITIVE', { status: 404 });
      };`);
  });
  assert.equal(output.match(/离线请求/g)?.length, 5);
  assert.match(output.split('离线请求')[0], /BOT_TOKEN.*BotFather.*冒号/);
});
