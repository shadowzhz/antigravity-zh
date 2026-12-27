const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const bundle = JSON.parse(fs.readFileSync(path.join(__dirname, '../dicts/zh_cn.json'), 'utf8'));
function buildSource(readingTheme, titleBar = false) {
  const injection = execFileSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    ['-c', 'import install, sys; print(install.build_injection(install.load_dictionary(), reading_theme=sys.argv[1] or None, reading_title_bar=sys.argv[2] == "true"))',
      readingTheme, String(titleBar)],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  return injection.replace(/\}\)\(\);\s*$/, `
  globalThis.api = { translateString, translateNode, applyExternalDictionary, startObserver,
    get dictionary() { return dictionary; } };
})();`);
}
const source = buildSource('');

function harness(initial = null, sandboxed = false, prefix = '', code = source, titleBar = null) {
  let external = initial;
  let reads = 0;
  let fileRevision = 0;
  const observers = [];
  const timers = new Map();
  const events = new Map();
  let nextTimer = 0;
  class Element {
    constructor(tag = 'DIV', attrs = {}) {
      this.nodeType = 1; this.tagName = tag; this.attrs = { ...attrs };
      this.childNodes = []; this.parentElement = null; this.className = '';
      this.classList = { contains: key => this.className.split(/\s+/).includes(key) };
    }
    getAttribute(key) { return Object.hasOwn(this.attrs, key) ? this.attrs[key] : null; }
    setAttribute(key, value) { this.attrs[key] = value; }
    get firstChild() { return this.childNodes[0]; }
    get lastChild() { return this.childNodes.at(-1); }
    append(child) { child.parentElement = this; this.childNodes.push(child); return child; }
    getRootNode() { return this.parentElement ? this.parentElement.getRootNode() : this; }
    attachShadow() {
      const root = new Element(); root.nodeType = 11; root.host = this;
      this.shadowRoot = root;
      return root;
    }
  }
  const body = new Element('BODY');
  const head = new Element('HEAD');
  head.appendChild = child => head.append(child);
  const documentElement = new Element('HTML');
  const document = { body, head, documentElement, readyState: 'complete',
    createElement: tag => new Element(tag.toUpperCase()), addEventListener() {} };
  const window = { addEventListener: (name, callback) => events.set(name, callback) };
  window.top = window;
  if (titleBar) {
    window.matchMedia = () => titleBar.forcedColors;
    window.getComputedStyle = () => ({
      getPropertyValue: prop => (body.classList.contains('dark') ? titleBar.dark : titleBar.light)[prop] || '',
    });
    body.className = titleBar.bodyClass;
  }
  const raw = () => typeof external === 'string' ? external : JSON.stringify(external ?? {});
  const context = vm.createContext({
    document, Element, Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_FRAGMENT_NODE: 11 },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe(root, options) { this.root = root; this.options = options; }
    },
    console: { warn() {}, error(...args) { throw new Error(args.map(String).join(' ')); } },
    window,
    setTimeout: callback => { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout: id => timers.delete(id),
    require: name => {
      if (sandboxed || name !== 'electron') throw new Error('module unavailable');
      return { ipcRenderer: { invoke(channel, ...args) {
        if (channel === 'window:set-title-bar-overlay' && titleBar) {
          titleBar.calls.push(args);
          return Promise.resolve();
        }
        assert.equal(channel, 'agzh:dictionary');
        reads++;
        return Promise.resolve(args[0] === fileRevision ? null : { revision: fileRevision, contents: raw() });
      } } };
    },
  });
  vm.runInContext(prefix + '\n\n' + code, context);
  context.api.applyExternalDictionary(raw());
  return {
    ...context.api, body, head, documentElement, Element, observers, timers, original: context.original,
    text(value, parent = body) { return parent.append({ nodeType: 3, nodeValue: value, getRootNode() { return this.parentElement.getRootNode(); } }); },
    setExternal(value) { external = value; context.api.applyExternalDictionary(raw()); },
    editFile(value) { external = value; fileRevision++; },
    flush() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(fn => fn()); },
    unload() { events.get('unload')(); },
    get reads() { return reads; },
  };
}

test('translates delete-project messages rendered whole or in separate text nodes', () => {
  const h = harness();
  assert.equal(h.translateString('Are you sure you want to delete the project oma?'), '您确定要删除项目 oma 吗？');
  assert.equal(h.translateString('This will permanently delete 2 active conversations within it.'),
    '这将永久删除该项目中的 2 个活跃对话。');

  const confirmation = h.body.append(new h.Element('P'));
  const question = h.text('Are you sure you want to delete the ', confirmation);
  const type = h.text('project', confirmation);
  const nameSpace = h.text(' ', confirmation);
  const project = h.text('Settings', confirmation.append(new h.Element('STRONG')));
  const questionMark = h.text('?', confirmation);
  h.translateNode(confirmation);
  assert.equal([question, type, nameSpace, project, questionMark].map(node => node.nodeValue).join(''),
    '您确定要删除项目 Settings？');

  const paragraph = h.body.append(new h.Element('P'));
  const prefix = h.text('This will permanently delete ', paragraph);
  const count = h.text('1 active conversation', paragraph.append(new h.Element('STRONG')));
  const space = h.text(' ', paragraph);
  const suffix = h.text('within it.', paragraph);
  h.translateNode(paragraph);
  assert.equal(prefix.nodeValue, '这将永久删除该项目中的 ');
  assert.equal(count.nodeValue, '1 个活跃对话');
  assert.equal(space.nodeValue, '');
  assert.equal(suffix.nodeValue, '。');
});

test('generated injection compiles and uses calibrated JSON when fs is unavailable', () => {
  const h = harness(null, true);
  for (const key of ['Account', 'Actuation Permissions', 'Settings']) {
    assert.equal(h.translateString(key), bundle[key]);
  }
  assert.equal(h.translateString('toString'), 'toString');
  assert.equal(h.translateString('hasOwnProperty'), 'hasOwnProperty');
});

test('home and composer settings labels translate while selected project names stay intact', () => {
  const h = harness();
  const greeting = h.text("Good to see you, 林$&. What's next?");
  const age = h.text('3d');
  const section = h.text('Input Box');
  const sendHelp = h.text('Choose which key sends a message in the chat composer.');
  const selector = h.body.append(new h.Element('BUTTON', { 'data-testid': 'project-selector-trigger' }));
  const label = h.text('No Project', selector.append(new h.Element('SPAN')));

  h.translateNode(h.body);
  assert.equal(greeting.nodeValue, '很高兴见到你，林$&。接下来想做什么？');
  assert.equal(age.nodeValue, '3 天前');
  assert.equal(section.nodeValue, '输入框');
  assert.equal(sendHelp.nodeValue, '选择在对话输入框中按哪个键发送消息。');
  assert.equal(label.nodeValue, '无项目');

  h.startObserver();
  for (const [original, expected] of [['Settings', 'Settings'], ['No Project', '无项目']]) {
    label.nodeValue = original;
    h.observers[0].callback([{ type: 'characterData', target: label }]);
    assert.equal(label.nodeValue, expected);
  }
});

test('model usage translates compact quota labels and both percentage text layouts', () => {
  const h = harness();
  assert.equal(h.translateString('5h limit'), '5 小时限额');
  assert.equal(h.translateString('Weekly limit, resets in 6d 7h'), '每周限额，6 天 7 小时后重置');
  assert.equal(h.translateString('69% left'), '剩余 69%');
  const percentage = h.body.append(new h.Element('SPAN'));
  h.text('69', percentage);
  h.text('% left', percentage);
  h.translateNode(h.body);
  assert.equal(percentage.childNodes.map(node => node.nodeValue).join(''), '69% 剩余');
});

test('quota messages translate the reset countdown', () => {
  const h = harness();
  assert.equal(h.translateString('You have used some of your weekly limit, it will fully refresh in 6 days, 22 hours.'),
    '您已消耗了部分每周额度，将在 6 天 22 小时 后完全重置刷新。');
  assert.equal(h.translateString('You have used some of your 5-hour limit, it will fully refresh in 3 hours, 51 minutes.'),
    '您已消耗了部分 5 小时额度，将在 3 小时 51 分钟 后完全重置刷新。');
  assert.equal(h.translateString('You have hit your weekly limit, it will refresh in 1 day, 1 hour.'),
    '您已达到每周上限，将在 1 天 1 小时 后重置刷新。');
  assert.equal(h.translateString('You have hit your 5-hour limit, it will refresh in 1 minute, 2 seconds.'),
    '您已达到 5 小时上限，将在 1 分钟 2 秒 后重置刷新。');
});

test('automation empty state translates split text and model effort options stay in English', () => {
  const h = harness();
  const empty = h.body.append(new h.Element('DIV', { 'data-testid': 'sidecar-list-empty' }));
  const heading = empty.append(new h.Element('P'));
  const parts = ['No ', 'automations', ' yet'].map(text => h.text(text, heading));
  const description = h.text(
    "Run a prompt on a schedule, like a morning summary of yesterday's changes. Runs show up here.",
    empty.append(new h.Element('P')),
  );
  for (const name of ['Low', 'Medium', 'High', 'Extra High']) {
    for (const id of ['model-selector-effort-option', 'orchestrator-picker-effort']) {
      const option = h.body.append(new h.Element('SPAN', { 'data-testid': id }));
      const label = h.text(name, option);
      h.translateNode(option);
      assert.equal(label.nodeValue, name);
    }
  }
  const picker = h.body.append(new h.Element('DIV', { 'data-testid': 'orchestrator-picker-row' }));
  const pickerContent = picker.append(new h.Element('SPAN'));
  const pickerEffort = h.text('Medium', pickerContent.append(new h.Element('SPAN')));
  const model = h.body.append(new h.Element('DIV'));
  const modelName = model.append(new h.Element('SPAN', { 'data-testid': 'model-selector-effort-group' }));
  const modelEffort = h.text('Medium', model.append(new h.Element('SPAN')));
  modelEffort.parentElement.previousElementSibling = modelName;
  const trigger = h.body.append(new h.Element('BUTTON', { 'data-testid': 'model-selector-trigger' }));
  const triggerEffort = h.text('High', trigger.append(new h.Element('SPAN')).append(new h.Element('SPAN')));
  const settingsEfforts = ['orchestrator-model', 'orchestrator-executor-model'].map(id => {
    const setting = h.body.append(new h.Element('DIV', { 'data-testid': id }));
    const button = setting.append(new h.Element('DIV')).append(new h.Element('BUTTON'));
    return h.text('High', button.append(new h.Element('SPAN')).append(new h.Element('SPAN')));
  });
  const combinedName = h.text('GPT-OSS 120B (Medium)');
  const unrelated = h.text('High');
  h.translateNode(h.body);
  assert.equal(parts.map(part => part.nodeValue).join(''), '暂无自动化任务');
  assert.equal(description.nodeValue, '可以设置提示词按计划运行，例如每天早上汇总昨天的改动。运行记录会显示在这里。');
  assert.equal(unrelated.nodeValue, '高');
  assert.equal(pickerEffort.nodeValue, 'Medium');
  assert.equal(modelEffort.nodeValue, 'Medium');
  assert.equal(triggerEffort.nodeValue, 'High');
  assert.deepEqual(settingsEfforts.map(label => label.nodeValue), ['High', 'High']);
  assert.equal(combinedName.nodeValue, 'GPT-OSS 120B (Medium)');
});

test('injection is isolated from semicolon-free preload expressions', () => {
  for (const prefix of ['globalThis.original = 1', 'globalThis.original = (() => 1)()']) {
    const h = harness(null, true, prefix);
    assert.equal(h.original, 1);
    assert.equal(h.translateString('Settings'), bundle.Settings);
  }
});

test('reading theme installs the bundled stylesheet only when enabled', () => {
  const regular = harness();
  assert.equal(regular.documentElement.getAttribute('data-agzh-reading-theme'), null);
  assert.equal(regular.head.childNodes.length, 0);

  const themed = harness(null, false, '', buildSource('warm'));
  assert.equal(themed.documentElement.getAttribute('data-agzh-reading-theme'), 'warm');
  assert.equal(themed.head.childNodes.length, 1);
  assert.equal(themed.head.childNodes[0].id, 'agzh-reading-style');
  assert.equal(themed.head.childNodes[0].textContent,
    fs.readFileSync(path.join(__dirname, '../dicts/reading.css'), 'utf8').replace(/\r\n/g, '\n'));
  assert.equal(themed.translateString('Settings'), bundle.Settings);
});

test('reading theme updates the native buttons on appearance changes and clears them in forced colors', () => {
  for (const theme of ['warm', 'slate']) {
    const css = fs.readFileSync(path.join(__dirname, '../dicts/reading.css'), 'utf8');
    const palette = selector => Object.fromEntries(
      Array.from(css.split(selector + ' {')[1].split('}')[0].matchAll(/(--agzh-[\w-]+): (#[\da-f]+);/g),
        ([, prop, value]) => [prop, value]));
    const selector = `:root[data-agzh-reading-theme="${theme}"]`;
    const forcedColors = { matches: false, addEventListener(_, callback) { this.change = callback; } };
    const titleBar = { light: palette(selector), dark: palette(selector + ' body.dark'),
      forcedColors, calls: [], bodyClass: '' };
    const h = harness(null, false, '', buildSource(theme, true), titleBar);
    const update = h.observers.find(o => o.root === h.body && o.options.attributeFilter?.includes('class')
      && !o.options.childList).callback;
    assert.equal(titleBar.calls.length, 0);
    h.body.className = 'theme-standalone';
    update();
    h.body.className += ' dark';
    update();
    update();
    forcedColors.matches = true;
    forcedColors.change();
    forcedColors.matches = false;
    forcedColors.change();
    assert.deepEqual(JSON.parse(JSON.stringify(titleBar.calls)), [
      [{ color: titleBar.light['--agzh-sidebar'], symbolColor: titleBar.light['--agzh-text'] }, true],
      [{ color: titleBar.dark['--agzh-sidebar'], symbolColor: titleBar.dark['--agzh-text'] }, true],
      [{ color: '#131313', symbolColor: '#FAFAFA' }, null],
      [{ color: titleBar.dark['--agzh-sidebar'], symbolColor: titleBar.dark['--agzh-text'] }, true],
    ]);
  }
});

test('thinking triggers translate on full traversal and reload while prose stays original', () => {
  const h = harness();
  const container = h.body.append(new h.Element('DIV', { 'data-testid': 'thinking-collapsible', title: 'Settings' }));
  const wrapper = container.append(new h.Element());
  const prose = h.text('Settings', wrapper);
  const labels = [];
  for (const id of ['thinking-collapsible-trigger', 'worked-for-collapsible', 'tool-group-collapsible']) {
    const trigger = wrapper.append(new h.Element('BUTTON', { 'data-testid': id, title: 'Settings' }));
    const label = h.text('Thinking for 3s', trigger.append(new h.Element('SPAN')));
    labels.push({ trigger, label });
  }
  h.translateNode(h.body);
  for (const { trigger, label } of labels) {
    assert.equal(label.nodeValue, '已思考 3 秒');
    assert.equal(trigger.getAttribute('title'), bundle.Settings);
  }
  h.setExternal({ 'Thinking for 3s': '新的状态', Settings: '新的设置' });
  for (const { trigger, label } of labels) {
    assert.equal(label.nodeValue, '新的状态');
    assert.equal(trigger.getAttribute('title'), '新的设置');
  }
  assert.equal(prose.nodeValue, 'Settings');
  assert.equal(container.getAttribute('title'), 'Settings');
  h.setExternal({});
  for (const { label } of labels) assert.equal(label.nodeValue, '已思考 3 秒');
  const added = wrapper.append(new h.Element('BUTTON', { 'data-testid': 'thinking-collapsible-trigger' }));
  const addedText = h.text('Thinking for 3s', added);
  h.observers.find(o => o.root === h.body).callback([{ type: 'childList', addedNodes: [wrapper] }]);
  assert.equal(addedText.nodeValue, '已思考 3 秒');
  assert.equal(prose.nodeValue, 'Settings');
});

test('thinking traversal exceptions never bypass code, editable, or reply protection', () => {
  for (const [tag, attrs] of [['CODE', {}], ['DIV', {contenteditable: 'true'}],
      ['DIV', {'data-testid': 'planner-response-text'}]]) {
    const h = harness();
    const container = h.body.append(new h.Element('DIV', {'data-testid': 'thinking-collapsible'}));
    const protectedNode = container.append(new h.Element(tag, attrs));
    const trigger = protectedNode.append(new h.Element('SPAN', {'data-testid': 'thinking-collapsible-trigger'}));
    const label = h.text('Thinking for 3s', trigger);
    h.translateNode(h.body);
    h.translateNode(label);
    h.setExternal({'Thinking for 3s': '不应写入'});
    assert.equal(label.nodeValue, 'Thinking for 3s');
  }
});

test('hot reload updates existing text and translated attributes', () => {
  const h = harness();
  const label = h.text('Settings');
  const button = h.body.append(new h.Element('BUTTON', { title: 'Settings' }));
  h.translateNode(h.body);
  assert.equal(label.nodeValue, bundle.Settings);
  h.setExternal({ Settings: '新的设置' });
  assert.equal(label.nodeValue, '新的设置');
  assert.equal(button.getAttribute('title'), '新的设置');
});

test('deleting override restores bundled translation and unknown original', () => {
  const h = harness({ Settings: '定制设置', 'Audit Unique Label': '专用标签' });
  const known = h.text('Settings');
  const unknown = h.text('Audit Unique Label');
  h.translateNode(h.body);
  h.setExternal({});
  assert.equal(known.nodeValue, bundle.Settings);
  assert.equal(unknown.nodeValue, 'Audit Unique Label');
  assert.equal(h.translateString('Audit Unique Label'), 'Audit Unique Label');
});

test('deleting external file resets overrides', () => {
  const h = harness({ Settings: '定制设置' });
  const label = h.text('Settings'); h.translateNode(h.body);
  h.setExternal(null);
  assert.equal(label.nodeValue, bundle.Settings);
});

test('invalid JSON and invalid values keep last valid snapshot', () => {
  const h = harness({ Settings: '有效设置' });
  for (const invalid of ['{', { Settings: 4 }, [], null, { translations: [] }]) {
    if (invalid === null) continue; // A missing file intentionally clears overrides.
    h.setExternal(invalid);
    assert.equal(h.translateString('Settings'), '有效设置');
  }
});

test('wrapper format and replacement metacharacters are literal', () => {
  const h = harness({ translations: { Settings: '$& $$ $1' } });
  assert.equal(h.translateString(' Settings '), ' $& $$ $1 ');
});

test('application text changes become the new source rather than resurrecting old text', () => {
  const h = harness(); const label = h.text('Settings'); h.translateNode(label);
  label.nodeValue = 'Account'; h.translateNode(label);
  h.setExternal({ Settings: '其他设置', Account: '新账户' });
  assert.equal(label.nodeValue, '新账户');
});

test('all editable forms and inherited descendants are protected', () => {
  for (const value of ['', 'true', 'TRUE', 'plaintext-only']) {
    const h = harness(); const editable = h.body.append(new h.Element('DIV', { contenteditable: value }));
    const child = editable.append(new h.Element('SPAN')); const label = h.text('Settings', child);
    h.translateNode(h.body); assert.equal(label.nodeValue, 'Settings');
    h.setExternal({ Settings: '不应写入' }); assert.equal(label.nodeValue, 'Settings');
  }
});

test('business value attributes remain untouched while UI attributes translate', () => {
  const h = harness();
  for (const tag of ['OPTION', 'BUTTON', 'INPUT', 'TEXTAREA']) {
    const el = h.body.append(new h.Element(tag, { value: 'Settings', title: 'Settings' }));
    h.translateNode(el);
    assert.equal(el.getAttribute('value'), 'Settings');
    assert.equal(el.getAttribute('title'), bundle.Settings);
  }
});

test('code ancestor overrides a thinking trigger exception', () => {
  const h = harness(); const pre = h.body.append(new h.Element('PRE'));
  const trigger = pre.append(new h.Element('SPAN', { 'data-testid': 'thinking-collapsible-trigger' }));
  const label = h.text('Settings', trigger);
  h.translateNode(label); assert.equal(label.nodeValue, 'Settings');
});

test('empty data markers also protect user content', () => {
  const h = harness();
  for (const key of ['data-code', 'data-project-name', 'data-turn-content', 'data-mention-menu']) {
    const el = h.body.append(new h.Element('DIV', { [key]: '' }));
    const label = h.text('Settings', el);
    h.translateNode(label); assert.equal(label.nodeValue, 'Settings');
  }
});

test('breadcrumb segments preserve project and conversation names that match dictionary keys', () => {
  const h = harness();
  const project = h.body.append(new h.Element('SPAN', { 'data-testid': 'breadcrumb-segment' }));
  const conversation = h.body.append(new h.Element('SPAN', { 'data-testid': 'breadcrumb-segment' }));
  const projectName = h.text('Voice', project.append(new h.Element('SPAN')));
  const conversationName = h.text('Settings', conversation.append(new h.Element('SPAN')));
  const voiceSetting = h.text('Voice');

  h.translateNode(h.body);
  assert.equal(projectName.nodeValue, 'Voice');
  assert.equal(conversationName.nodeValue, 'Settings');
  assert.equal(voiceSetting.nodeValue, bundle.Voice);

  conversationName.nodeValue = 'Account';
  h.observers.find(observer => observer.root === h.body).callback([
    { type: 'characterData', target: conversationName },
  ]);
  assert.equal(conversationName.nodeValue, 'Account');

  h.setExternal({ Voice: '自定义音色' });
  assert.equal(projectName.nodeValue, 'Voice');
  assert.equal(voiceSetting.nodeValue, '自定义音色');
});

test('shadow roots are translated on reload and obey host code protection', () => {
  const h = harness(); const host = h.body.append(new h.Element()); const shadow = host.attachShadow();
  const label = h.text('Settings', shadow); h.translateNode(h.body);
  h.setExternal({ Settings: '影子设置' }); assert.equal(label.nodeValue, '影子设置');
  const code = h.body.append(new h.Element('CODE')); const protectedRoot = code.attachShadow();
  const protectedLabel = h.text('Settings', protectedRoot);
  h.translateNode(protectedLabel); assert.equal(protectedLabel.nodeValue, 'Settings');
});

test('sandboxed preload reloads via IPC and stops on unload', async () => {
  const h = harness(); const label = h.text('Settings'); h.translateNode(label);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.equal(h.reads, 1);
  h.editFile({ Settings: '新词条' });
  assert.equal(h.timers.size, 1); h.flush();
  await settle();
  assert.equal(label.nodeValue, '新词条');
  h.flush();
  await settle();
  assert.equal(label.nodeValue, '新词条');
  h.editFile(null); h.flush();
  await settle();
  assert.equal(label.nodeValue, bundle.Settings);
  h.unload(); assert.equal(h.timers.size, 0);
});

test('direct shadow text changes respect the host protection', () => {
  const h = harness({ Settings: '新的设置' });
  const host = h.body.append(new h.Element('DIV', { 'data-testid': 'planner-response-text' }));
  const shadow = host.attachShadow();
  const label = { nodeType: 3, nodeValue: 'Settings', parentElement: null, getRootNode: () => shadow };
  shadow.childNodes.push(label);
  const observer = h.observers.find(item => item.root === shadow);
  observer.callback([{ type: 'childList', addedNodes: [label] }, { type: 'characterData', target: label }]);
  assert.equal(label.nodeValue, 'Settings');
});

test('observer self notifications are idempotent and roots are not observed twice', () => {
  const h = harness(); const label = h.text('Settings');
  const observer = h.observers.find(o => o.root === h.body);
  const records = [{ type: 'characterData', target: label }];
  observer.callback(records); observer.callback(records);
  assert.equal(label.nodeValue, bundle.Settings);
  h.startObserver(); h.startObserver();
  assert.equal(h.observers.filter(o => o.root === h.body).length, 1);
});

test('dynamic parameters and lowercase identifiers preserve intended behavior', () => {
  const h = harness();
  assert.equal(h.translateString('project'), 'project');
  assert.match(h.translateString('Worked for 1m 2s'), /1.*2/);
  assert.equal(h.translateString('scheduled tasks run as AuditModel'), '所有计划任务均以 AuditModel 模型运行。');
  assert.ok(h.translateString("Yes, allow 'echo $HOME' this time").includes('echo $HOME'));
});

test('git worktree and branch modal UI elements and attributes translate without exclusion', () => {
  const h = harness();

  // 1. 直接字符串与动态规则翻译验证
  assert.equal(h.translateString('Work in a New Worktree'), '在新的 Git 工作树中工作');
  assert.equal(h.translateString('Keeps your checkout untouched'), '保持当前检出目录不变');
  assert.equal(h.translateString('Keeps your checkout untouched.'), '保持当前检出目录不变。');
  assert.equal(h.translateString('Worktree Branches'), '工作树分支');
  assert.equal(h.translateString('Worktree branch'), '工作树分支');
  assert.equal(h.translateString('Base branch for new worktree'), '新工作树的基准分支');
  assert.equal(h.translateString('Select branch'), '选择分支');
  assert.equal(h.translateString('Remote branch'), '远程分支');
  assert.equal(h.translateString('Branch, current: main'), '分支，当前：main');
  assert.equal(h.translateString('Branch, current: Select branch'), '分支，当前：选择分支');
  assert.equal(h.translateString('Branch, current: main, new worktree'), '分支，当前：main，新工作树');

  // 2. DOM 树及属性翻译验证（Worktree / 分支选择器弹窗结构）
  const modal = h.body.append(new h.Element('DIV', { class: 'select-container modal-dialog' }));
  modal.className = 'select-container modal-dialog';

  // 标题
  const title = modal.append(new h.Element('H2', { title: 'Worktree Branches' }));
  const titleText = h.text('Worktree Branches', title);

  // 模式选择按钮及其 aria-label 属性
  const pillBtn = modal.append(new h.Element('BUTTON', {
    'aria-label': 'Base branch for new worktree',
    title: 'Worktree branch',
    'data-testid': 'branch-pill-trigger'
  }));
  const pillLabel = pillBtn.append(new h.Element('SPAN'));
  pillLabel.className = 'select-none truncate max-w-40';
  const pillText = h.text('Select branch', pillLabel);

  // Worktree 复选框选项
  const optionWrapper = modal.append(new h.Element('SPAN'));
  optionWrapper.className = 'flex flex-col min-w-0';
  const optTitle = optionWrapper.append(new h.Element('SPAN'));
  optTitle.className = 'truncate';
  const optTitleText = h.text('Work in a New Worktree', optTitle);
  const optDesc = optionWrapper.append(new h.Element('SPAN'));
  optDesc.className = 'text-xs text-muted-foreground truncate';
  const optDescText = h.text('Keeps your checkout untouched', optDesc);

  // Diff 视图行（确认 select-contain 保护代码行不受翻译影响）
  const diffLine = h.body.append(new h.Element('DIV'));
  diffLine.className = 'code-line group flex flex-nowrap min-h-[1.2rem] select-contain';
  const diffCodeText = h.text('Select branch', diffLine);

  h.translateNode(h.body);

  // 验证弹窗各区域正常翻译，未被误伤
  assert.equal(titleText.nodeValue, '工作树分支');
  assert.equal(title.getAttribute('title'), '工作树分支');
  assert.equal(pillBtn.getAttribute('aria-label'), '新工作树的基准分支');
  assert.equal(pillBtn.getAttribute('title'), '工作树分支');
  assert.equal(pillText.nodeValue, '选择分支');
  assert.equal(optTitleText.nodeValue, '在新的 Git 工作树中工作');
  assert.equal(optDescText.nodeValue, '保持当前检出目录不变');

  // 验证 diff 保护区域不受误翻
  assert.equal(diffCodeText.nodeValue, 'Select branch');
});

test('user overrides unlock lowercase identifiers, beat bundled casing, and preserve ellipses', () => {
  const h = harness({ project: '工程', 'active model': '用户模型' });
  assert.equal(h.translateString('project'), '工程');
  assert.equal(h.translateString('project.'), '工程。');
  assert.equal(h.translateString('workspace'), 'workspace');
  assert.equal(h.translateString('ACTIVE MODEL'), '用户模型');

  h.setExternal({});
  assert.equal(h.translateString('project'), 'project');
  assert.equal(h.translateString('project.'), 'project.');
  assert.equal(h.translateString('Active Model: Settings'), '当前模型: ' + bundle.Settings);
  assert.equal(h.translateString('Active model: Settings'), '当前活跃模型: ' + bundle.Settings);

  assert.equal(h.translateString('...'), '...');
  assert.equal(h.translateString('..'), '..');
  assert.equal(h.translateString('?'), '？');
  assert.equal(h.translateString('Compact conversation history'), '压缩对话历史');
  assert.equal(h.translateString('Failed to save image: '), '保存图片失败： ');
});

test('Explored dictionary entries take priority over dynamic fallback and long-text preserves brand terms', () => {
  const h = harness();
  assert.equal(h.translateString('Explored'), '已浏览');
  assert.equal(h.translateString('Explored.'), '已浏览。');
  assert.equal(h.translateString('Explored files, ran commands'), '已探索文件、已执行命令');
  assert.equal(h.translateString('Explored 3 files'), '浏览了 3 个文件');
  assert.equal(h.translateString('Explored src/app.js'), '浏览了 src/app.js');

  h.setExternal({ 'Explored 3 files': '已浏览三个文件' });
  assert.equal(h.translateString('Explored 3 files'), '已浏览三个文件');
  h.setExternal({});

  assert.equal(h.translateString('Open Antigravity Settings Window'), '打开 Antigravity 设置窗口');
  assert.equal(h.translateString('Open Antigravity Settings to configure'), 'Open Antigravity Settings to configure');
  assert.equal(h.translateString('已打开 Antigravity Settings Window'), '已打开 Antigravity Settings Window');

  assert.equal(h.translateString('Your quota for this model is running low.'), bundle['Your quota for this model is running low.']);
  assert.equal(h.translateString('Your quota for this model has run out.'), bundle['Your quota for this model has run out.']);
  assert.equal(h.translateString('of the customization budget is available.'), bundle['of the customization budget is available.']);
  assert.equal(h.translateString('Undo to here.'), '撤销到此处。');
  assert.equal(h.translateString('Undo to this point.'), '撤销到此节点。');
  assert.equal(h.translateString('View archived in the sidebar'), bundle['View archived in the sidebar']);
  assert.equal(h.translateString('menu).'), bundle['menu).']);
  assert.equal(h.translateString('menu)'), bundle['menu)']);
});
