# -*- coding: utf-8 -*-
"""
Antigravity 中文汉化安装器（纯 Python 零外部依赖）
====================================================
为 Google Antigravity 桌面客户端（Agent Manager）注入中文翻译引擎。

原理：解包 app.asar -> 向 dist/preload.js 与 dist/ideInstall/wizardPreload.js
注入 DOM 翻译引擎与全量字典 -> 重新打包 -> （macOS）ad-hoc 重签名。

用法：
    python3 install.py              # 安装汉化
    python3 install.py --metrics    # 安装汉化与实时指标胶囊
    python3 install.py --reading-theme warm  # 安装暖灰阅读主题
    python3 install.py --restore    # 还原官方原版
    python3 install.py --status     # 查看当前状态
    python3 install.py --asar PATH  # 指定 app.asar 路径（非默认安装时）

说明：本工具修改本地 app.asar，非 Google 官方语言包；Antigravity 官方
升级后汉化会失效，重新运行本脚本即可。安装前会自动备份 app.asar.bak。
"""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile

# 允许 install.py 从任意工作目录运行
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import asar  # noqa: E402

TAG = "Antigravity Chinese Translation Injection v3-full"
DICT_PLACEHOLDER = "__DICT_ITEMS__"
METRICS_ENABLED_PLACEHOLDER = "__METRICS_ENABLED__"
METRICS_PLACEHOLDER = "__METRICS_RUNTIME__"
READING_THEME_PLACEHOLDER = "__READING_THEME__"
READING_THEME_MARKER = "// AGZH READING THEME "
READING_THEMES = {"warm": "暖灰", "slate": "蓝灰"}


def _load_engine_template():
    """读取翻译引擎模板（含 __DICT_ITEMS__ 占位符）。"""
    p = os.path.join(HERE, "dicts", "engine.js")
    if not os.path.exists(p):
        sys.exit("[ERR] 找不到引擎模板: %s" % p)
    with open(p, "r", encoding="utf-8") as f:
        return f.read()


# 引擎标记用于区分官方原版和已注入的安装包。
ENGINE_START_MARKER = "// AGZH ENGINE START"
LEGACY_ENGINE_START_MARKER = "(function() {\n  const dictionary = {"


def build_injection(dictionary, metrics=False, reading_theme=None, reading_title_bar=False):
    """生成汉化引擎及可选的指标胶囊和阅读主题。"""
    compact_dict = json.dumps(dictionary, ensure_ascii=False, separators=(",", ":"))
    payload = (json.dumps(compact_dict, ensure_ascii=False)
               .replace("\u2028", "\\u2028")
               .replace("\u2029", "\\u2029"))
    dict_block = "// ===== %s =====\n  const bundledDictionary = JSON.parse(%s);" % (TAG, payload)
    template = _load_engine_template()
    if template.count(DICT_PLACEHOLDER) != 1:
        raise ValueError("引擎模板必须包含一个词典占位符")
    if template.count(METRICS_ENABLED_PLACEHOLDER) != 1:
        raise ValueError("引擎模板必须包含一个指标开关占位符")
    if template.count(METRICS_PLACEHOLDER) != 1:
        raise ValueError("引擎模板必须包含一个指标运行时占位符")
    if template.count(READING_THEME_PLACEHOLDER) != 1:
        raise ValueError("引擎模板必须包含一个阅读主题占位符")
    metrics_runtime = ""
    if metrics:
        with open(os.path.join(HERE, "dicts", "metrics.css"), encoding="utf-8") as source:
            css = (json.dumps(source.read(), ensure_ascii=False)
                   .replace("\u2028", "\\u2028")
                   .replace("\u2029", "\\u2029"))
        with open(os.path.join(HERE, "dicts", "metrics.js"), encoding="utf-8") as source:
            metrics_runtime = "  const metricsCss = %s;\n%s" % (css, source.read())
    theme_config = "  const readingTheme = null;"
    if reading_theme is not None:
        if reading_theme not in READING_THEMES:
            raise ValueError("未知阅读主题: %s" % reading_theme)
        with open(os.path.join(HERE, "dicts", "reading.css"), encoding="utf-8") as source:
            theme = {"name": reading_theme, "css": source.read(), "titleBar": reading_title_bar}
        theme_config = "  %s%s\n  const readingTheme = %s;" % (
            READING_THEME_MARKER, reading_theme, json.dumps(theme, ensure_ascii=True))
    content = template.replace(READING_THEME_PLACEHOLDER, theme_config)
    content = content.replace(METRICS_ENABLED_PLACEHOLDER, "true" if metrics else "false")
    content = content.replace(METRICS_PLACEHOLDER, metrics_runtime)
    return content.replace(DICT_PLACEHOLDER, dict_block)


# ---------------------------------------------------------------- 平台与路径
def detect_paths(asar_path=None):
    """返回 Antigravity 的 app.asar 路径。"""
    if asar_path:
        if not os.path.exists(asar_path):
            sys.exit("[ERR] 指定的 app.asar 不存在: %s" % asar_path)
        return os.path.abspath(asar_path)

    system = sys.platform
    candidates = []
    if system == "darwin":
        candidates = [
            "/Applications/Antigravity.app/Contents/Resources/app.asar",
            os.path.expanduser("~/Applications/Antigravity.app/Contents/Resources/app.asar"),
        ]
    elif system == "win32":
        base = os.environ.get("LOCALAPPDATA", "")
        candidates = [
            os.path.join(base, "Programs", "Antigravity", "resources", "app.asar"),
        ]
    elif system.startswith("linux"):
        import glob
        candidates = [
            os.path.expanduser("~/.local/opt/antigravity/resources/app.asar"),
            "/opt/Antigravity/resources/app.asar",
            os.path.expanduser("~/.local/share/Antigravity/resources/app.asar"),
            os.path.expanduser("~/Downloads/Antigravity-x64/resources/app.asar"),
        ]
        candidates.extend(glob.glob(os.path.expanduser("~/Downloads/Antigravity*/resources/app.asar")))
    for c in candidates:
        if os.path.exists(c):
            return c
    sys.exit(
        "[ERR] 未找到 Antigravity app.asar。\n"
        "      macOS: /Applications/Antigravity.app\n"
        "      Windows: %%LOCALAPPDATA%%\\Programs\\Antigravity\n"
        "      或使用 --asar 手动指定路径。"
    )


def check_app_running():
    """检测 Antigravity 是否在运行（覆盖写前应退出应用）。"""
    try:
        if sys.platform == "darwin":
            # 匹配应用主程序路径而非任意含 "Antigravity" 的命令行，
            # 避免误报（如打开了本仓库的编辑器进程）
            r = subprocess.run(["pgrep", "-f", "Antigravity.app/Contents/MacOS"],
                               capture_output=True)
            return r.returncode == 0
        elif sys.platform == "win32":
            # tasklist 输出使用控制台代码页，按 CSV 第一列（可执行文件名）匹配 ASCII 进程名
            r = subprocess.run(["tasklist", "/NH", "/FO", "CSV"],
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            names = {
                line.split(b",", 1)[0].strip(b'"').lower()
                for line in r.stdout.splitlines() if line
            }
            return bool(names & {
                b"antigravity.exe",
                b"antigravity - insiders.exe",
                b"antigravity-insiders.exe",
            })
        elif sys.platform.startswith("linux"):
            # /proc/<pid>/comm 最多保留 15 字符，antigravity-insiders 会截断为 antigravity-ins
            r = subprocess.run(["pgrep", "-x", "[Aa]ntigravity(-ins)?"], capture_output=True)
            return r.returncode == 0
    except Exception:
        pass
    return False


def codesign_macos(app_path):
    """macOS ad-hoc 重签名，解决修改后“应用已损坏”问题。"""
    if sys.platform != "darwin":
        return True
    try:
        r = subprocess.run(["codesign", "--force", "--deep", "--sign", "-", app_path],
                           capture_output=True, text=True)
        if r.returncode != 0:
            print("[!] 重签名失败，请保留错误信息并检查客户端能否启动: %s" % r.stderr.strip()[:200])
            return False
        print("[OK] macOS 重签名完成")
        return True
    except FileNotFoundError:
        print("[!] 未找到 codesign，未完成重签名")
        return False


# ---------------------------------------------------------------- 字典与注入
def load_dictionary():
    dict_path = os.path.join(HERE, "dicts", "zh_cn.json")
    if not os.path.exists(dict_path):
        sys.exit("[ERR] 找不到字典文件: %s" % dict_path)
    with open(dict_path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict) or not data:
        raise ValueError("字典为空")
    if any(not isinstance(k, str) or not k.strip() or not isinstance(v, str) for k, v in data.items()):
        raise ValueError("词典必须由非空字符串键和字符串译文组成")
    return data


def patch_file(path, dictionary, metrics=False, reading_theme=None, reading_title_bar=False):
    """向原版 preload 或 wizardPreload 追加汉化与可选功能。"""
    with open(path, "r", encoding="utf-8") as f:
        content = f.read()
    if _is_patched(content):
        raise ValueError("注入需要原版文件，检测到汉化引擎: %s" % path)

    new_engine = build_injection(dictionary, metrics=metrics, reading_theme=reading_theme,
                                 reading_title_bar=reading_title_bar)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content.rstrip() + "\n\n" + new_engine + "\n")
    print("[OK] %s 注入完成" % os.path.basename(path))


def patch_native_menu(tmp):
    """注入原生菜单翻译（menu.js：File/Edit/View… 菜单栏）。"""
    menu_path = os.path.join(tmp, "dist", "menu.js")
    if not os.path.exists(menu_path):
        print("[!] menu.js 不存在，跳过菜单翻译")
        return
    with open(menu_path, "r", encoding="utf-8") as f:
        content = f.read()
    target_hook = "electron_1.Menu.setApplicationMenu(menu);"
    if "translateMenu" in content:
        print("[*] menu.js 已注入菜单翻译，跳过")
        return
    if target_hook not in content:
        print("[!] menu.js 未找到注入钩子，跳过")
        return
    content = content.replace(
        target_hook,
        "if (typeof translateMenu === 'function') { menu.items.forEach(translateMenu); } " + target_hook)
    content += "\n" + MENU_TRANSLATION_CODE
    with open(menu_path, "w", encoding="utf-8") as f:
        f.write(content)
    print("[OK] 注入 原生菜单翻译: menu.js")


def patch_tray(tmp):
    """注入托盘菜单翻译（tray.js：智能体数量/打开/退出）。"""
    tray_path = os.path.join(tmp, "dist", "tray.js")
    if not os.path.exists(tray_path):
        print("[!] tray.js 不存在，跳过托盘翻译")
        return
    with open(tray_path, "r", encoding="utf-8") as f:
        content = f.read()
    if "translatedActions" in content:
        print("[*] tray.js 已注入托盘翻译，跳过")
        return
    old_template = "contextMenu = electron_1.Menu.buildFromTemplate(actions);"
    new_template = (
        "const translatedActions = actions.map(action => {\n"
        "        if (action.label === 'No agents running') action.label = '没有智能体在运行';\n"
        "        if (action.label && /^Open Antigravity\\b/.test(action.label)) action.label = action.label.replace(/^Open /, '打开 ');\n"
        "        if (action.label === 'Quit') action.label = '退出';\n"
        "        return action;\n"
        "    });\n"
        "    contextMenu = electron_1.Menu.buildFromTemplate(translatedActions);")
    old_label = "countItem.label = count > 0 ? `${count} active agents` : 'No agents running';"
    old_label_2 = "countItem.label = count > 0 ? `${count} active agents` : \"No agents running\";"
    new_label = "countItem.label = count > 0 ? `${count} 个智能体运行中` : '没有智能体在运行';"
    changed = False
    if old_template in content:
        content = content.replace(old_template, new_template)
        changed = True
    if old_label in content:
        content = content.replace(old_label, new_label)
        changed = True
    elif old_label_2 in content:
        content = content.replace(old_label_2, new_label)
        changed = True
    if changed:
        with open(tray_path, "w", encoding="utf-8") as f:
            f.write(content)
        print("[OK] 注入 托盘翻译: tray.js")
    else:
        print("[!] tray.js 钩子未匹配，跳过")


def patch_quit_dialog(tmp):
    """汉化主进程退出确认弹窗（main.js：原生 dialog，DOM 引擎无法触及）。"""
    main_path = os.path.join(tmp, "dist", "main.js")
    if not os.path.exists(main_path):
        print("[!] main.js 不存在，跳过退出弹窗翻译")
        return
    with open(main_path, "r", encoding="utf-8") as f:
        content = f.read()
    if "AG_ZH_QUIT_DIALOG" in content:
        print("[*] main.js 已注入退出弹窗翻译，跳过")
        return
    replacements = [
        ("buttons: ['Cancel', 'Quit']", "buttons: ['取消', '退出']"),
        ("title: 'Confirm Quit'", "title: '确认退出'"),
        ("message: 'Are you sure you want to quit?'", "message: '您确定要退出吗？'"),
        ("detail: 'There may be agents or background tasks running.'",
         "detail: '可能还有智能体或后台任务正在运行。'"),
    ]
    changed = False
    for old, new in replacements:
        if old in content:
            content = content.replace(old, new)
            changed = True
    if changed:
        content += "\n/* AG_ZH_QUIT_DIALOG */\n"
        with open(main_path, "w", encoding="utf-8") as f:
            f.write(content)
        print("[OK] 注入 退出弹窗翻译: main.js")
    else:
        print("[!] main.js 退出弹窗钩子未匹配，跳过")


def patch_runtime(tmp, metrics):
    """安装词典 IPC 和可选的 SQLite 指标读取器。"""
    main_path = os.path.join(tmp, "dist", "main.js")
    runtime_path = os.path.join(tmp, "dist", "agzh-runtime.cjs")
    module_path = os.path.join(tmp, "dist", "agzh-metrics.cjs")
    if not os.path.exists(main_path):
        raise FileNotFoundError("找不到主进程注入入口: %s" % main_path)
    shutil.copyfile(os.path.join(HERE, "dicts", "agzh-runtime.cjs"), runtime_path)
    with open(main_path, "a", encoding="utf-8") as target:
        target.write("\n;require('./agzh-runtime.cjs').register();\n")
        if metrics:
            shutil.copyfile(os.path.join(HERE, "dicts", "metrics.cjs"), module_path)
            target.write("\n// AGZH METRICS START\n;require('./agzh-metrics.cjs').register();\n// AGZH METRICS END\n")


def patch_reading_title_bar(tmp):
    """让 Windows 和 Linux 窗口控件沿用所属窗口的阅读主题。"""
    handler_path = os.path.join(tmp, "dist", "ipcHandlers.js")
    hook = (
        "    electron_1.ipcMain.handle('window:set-title-bar-overlay', async (%s, options) => {\n"
        "        const win = getTargetHubWindow(%s);\n"
        "        if (win && process.platform === 'win32') {"
    )
    own_window_hook = (
        "    electron_1.ipcMain.handle('window:set-title-bar-overlay', async (event, options) => {\n"
        "        // The sender's own window: each window has its own overlay, and a theme\n"
        "        // change reaches every window's renderer, focused or not.\n"
        "        const win = windowForSender(event?.sender);\n"
        "        // Windows and Linux windows both get a native caption-button overlay\n"
        "        // (see createWindow in utils.ts), so keep them in sync; macOS has none.\n"
        "        if (win && !(0, utils_1.isMacOS)()) {"
    )
    hub_window = "(0, utils_1.getHubWindows)().find(w => (0, utils_1.getHubWebContents)(w) === sender)"
    supported_hooks = {
        hook % ("event", "event?.sender"): hub_window,
        hook % ("_event", ""): hub_window,
        own_window_hook: "windowForSender(sender)",
    }
    replacement = """    // Keep the app's latest colors so leaving the reading palette restores them.
    const agzhTitleBarPalettes = new WeakMap();
    const agzhOriginalTitleBarColors = new WeakMap();
    electron_1.ipcMain.handle('window:set-title-bar-overlay', async (event, options, readingPalette) => {
        if (process.platform !== 'win32' && process.platform !== 'linux') return;
        const sender = event.sender;
        const win = __WINDOW_FOR_SENDER__;
        if (win && event.senderFrame === sender.mainFrame) {
            if (readingPalette === null) {
                agzhTitleBarPalettes.delete(win);
            } else if (readingPalette === true) {
                agzhTitleBarPalettes.set(win, options);
            } else {
                agzhOriginalTitleBarColors.set(win, options);
            }
            options = agzhTitleBarPalettes.get(win) ?? agzhOriginalTitleBarColors.get(win) ?? options;"""
    if not os.path.isfile(handler_path):
        print("[!] 未找到窗口控件 IPC，阅读主题仅应用于网页界面")
        return False
    with open(handler_path, encoding="utf-8") as source:
        content = source.read()
    matches = [candidate for candidate in supported_hooks if content.count(candidate) == 1]
    if len(matches) != 1:
        print("[!] 未匹配窗口控件 IPC，阅读主题仅应用于网页界面")
        return False
    matched_hook = matches[0]
    replacement = replacement.replace("__WINDOW_FOR_SENDER__", supported_hooks[matched_hook])
    with open(handler_path, "w", encoding="utf-8") as target:
        target.write(content.replace(matched_hook, replacement))
    print("[OK] 注入窗口控件配色")
    return True


MENU_TRANSLATION_CODE = r"""
const menuTranslationMap = {
  'File': '文件',
  'Edit': '编辑',
  'View': '视图',
  'Window': '窗口',
  'Help': '帮助',
  'New Window': '新建窗口',
  'Docs': '使用文档',
  'Toggle Developer Tools': '开发者工具',
  'Check for Updates': '检查更新',
  'Checking for Updates...': '正在检查更新...',
  'Downloading Update...': '正在下载更新...',
  'Restart to Update': '重启以应用更新',
  'Undo': '撤销',
  'Redo': '重做',
  'Cut': '剪切',
  'Copy': '复制',
  'Paste': '粘贴',
  'Select All': '全选',
  'Minimize': '最小化',
  'Close': '关闭',
  'Quit Antigravity': '退出 Antigravity',
  'About Antigravity': '关于 Antigravity',
  'Services': '服务',
  'Hide Antigravity': '隐藏 Antigravity',
  'Hide Others': '隐藏其他',
  'Show All': '显示全部',
  'Force Reload': '强制重新加载',
  'Reload': '重新加载',
  'Actual Size': '实际大小',
  'Zoom In': '放大',
  'Zoom Out': '缩小',
  'Toggle Full Screen': '切换全屏'
};
function translateMenu(menuItem) {
  if (menuItem.label && menuTranslationMap[menuItem.label]) {
    menuItem.label = menuTranslationMap[menuItem.label];
  }
  if (menuItem.submenu && menuItem.submenu.items) {
    menuItem.submenu.items.forEach(translateMenu);
  }
}
"""


# ---------------------------------------------------------------- 主流程
def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _require_app_stopped():
    if check_app_running():
        raise RuntimeError("检测到 Antigravity 正在运行，请完全退出后重试")


def _mac_app_path(asar_path):
    if sys.platform != "darwin":
        return None
    resources = os.path.dirname(os.path.abspath(asar_path))
    contents = os.path.dirname(resources)
    app = os.path.dirname(contents)
    if os.path.basename(resources) == "Resources" and os.path.basename(contents) == "Contents" and app.endswith(".app"):
        return app
    return None


@contextmanager
def _archive_lock(asar_path):
    app = _mac_app_path(asar_path)
    lock = (app if app else asar_path) + ".agzh.lock"
    try:
        handle = open(lock, "x", encoding="utf-8")
    except FileExistsError:
        raise RuntimeError("存在安装锁 %s；确认没有安装器运行后再移除残留锁" % lock)
    try:
        with handle:
            handle.write(str(os.getpid()))
        yield
    finally:
        os.remove(lock)


def _is_accessible(path):
    """Whether the current user can actually read this file or list this dir."""
    try:
        if os.path.isdir(path):
            os.listdir(path)
        else:
            with open(path, "rb") as probe:
                probe.read(1)
        return True
    except OSError:
        return False


def _reset_windows_acl(path, recursive=False):
    """Restore inherited permissions on Windows.

    ``tempfile.mkdtemp()`` creates 0o700 staging directories carrying a
    protected DACL that only grants SYSTEM, Administrators and the owner.
    Files copied there inherit that DACL and keep it across ``os.replace``,
    so swapping ``app.asar`` into place can leave an archive that an
    unelevated client cannot read. Electron then fails to mount the archive
    and falls back to its built-in default app (the plain "Electron"
    welcome page). Resetting to inherited permissions avoids that; when the
    installer itself ran elevated the owner is Administrators, so the
    elevated process can still reset what it created.

    The exit status is not trustworthy here: ``/C`` makes icacls report
    success even when it could not touch a protected entry, so the result is
    verified by trying to read the path afterwards.
    """
    if sys.platform != "win32" or not os.path.lexists(path):
        return True
    args = ["icacls", path, "/reset"]
    if recursive:
        args += ["/T", "/Q"]
    try:
        # icacls writes in the console code page on Chinese Windows, so keep the
        # output as bytes. Omit /C so any failed entry returns a non-zero exit status,
        # and also verify readability afterwards.
        result = subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        return False
    return result.returncode == 0 and _is_accessible(path)


def _replace_archive(source, destination, *, sign_app=None, build_archive=None, check_stopped=False):
    """Stage the complete pair on the target filesystem; roll back all switches.

    No live paths are moved until copying and validation have succeeded. If the
    OS also refuses rollback, retain the recovery directory instead of deleting
    the only remaining copy. This is exception-safe, not power-loss atomic.
    """
    source_unpacked = source + ".unpacked"
    app = _mac_app_path(destination)
    parent = os.path.dirname(app or os.path.abspath(destination))
    stage = tempfile.mkdtemp(prefix=".agzh_stage_", dir=parent)
    # Drop the protected mkdtemp DACL before any file is staged inside it, so
    # the copies inherit the normal permissions of the install directory.
    staged_asar = os.path.join(stage, "app.asar")
    staged_unpacked = staged_asar + ".unpacked"
    live_unpacked = destination + ".unpacked"
    old_unpacked = os.path.join(stage, "previous.unpacked")
    old_archive = os.path.join(stage, "previous.asar")
    keep_stage = False
    try:
        if not _reset_windows_acl(stage):
            raise RuntimeError("无法设置暂存目录权限: %s" % stage)
        if build_archive is None:
            shutil.copy2(source, staged_asar)
        else:
            build_archive(staged_asar)
        if os.path.isdir(source_unpacked):
            shutil.copytree(source_unpacked, staged_unpacked, symlinks=True)
        entries = asar.validate_archive(staged_asar)
        for rel, entry in entries.items():
            if entry["unpacked"] and entry.get("executable"):
                target = asar._safe_path(staged_unpacked, rel)
                os.chmod(target, os.stat(target).st_mode | 0o111)
        had_archive = os.path.exists(destination)
        if had_archive:
            shutil.copy2(destination, old_archive)
        had_staged_unpacked = os.path.isdir(staged_unpacked)
        if check_stopped:
            _require_app_stopped()
        try:
            if os.path.lexists(live_unpacked):
                if os.path.islink(live_unpacked) or not os.path.isdir(live_unpacked):
                    raise ValueError("unpacked 目标必须是普通目录: %s" % live_unpacked)
                os.replace(live_unpacked, old_unpacked)
            if had_staged_unpacked:
                os.replace(staged_unpacked, live_unpacked)
            os.replace(staged_asar, destination)
            if not _reset_windows_acl(destination) or not _reset_windows_acl(live_unpacked, recursive=True):
                raise RuntimeError("无法重置客户端文件权限: %s" % destination)
            if sign_app and not codesign_macos(sign_app):
                raise RuntimeError("macOS 重签名失败")
        except BaseException:
            try:
                # Inspect completed renames: interruption can occur before a
                # Python flag assignment following os.replace has executed.
                if had_staged_unpacked and not os.path.lexists(staged_unpacked):
                    shutil.rmtree(live_unpacked)
                if os.path.lexists(old_unpacked):
                    os.replace(old_unpacked, live_unpacked)
                if had_archive and not os.path.exists(staged_asar):
                    # Also cover an interruption immediately after the final
                    # rename, when the new archive may already be visible.
                    os.replace(old_archive, destination)
                    _reset_windows_acl(destination)
                elif not had_archive and not os.path.exists(staged_asar) and os.path.exists(destination):
                    os.remove(destination)
            except BaseException as rollback_error:
                keep_stage = True
                raise RuntimeError("自动回滚失败，恢复文件保留在 %s" % stage) from rollback_error
            raise
    finally:
        if not keep_stage:
            shutil.rmtree(stage, ignore_errors=True)


def _is_patched(content, *, reject_legacy=False):
    if ENGINE_START_MARKER in content:
        return True
    legacy = ("Antigravity Chinese Translation Injection" in content or
              LEGACY_ENGINE_START_MARKER in content.replace("\r\n", "\n"))
    if legacy and reject_legacy:
        raise ValueError("检测到旧版汉化补丁，请先通过官方安装包恢复原版客户端")
    return legacy


def _archive_version(asar_path):
    package = json.loads(asar.read_file(asar_path, "package.json"))
    version = package.get("version") if isinstance(package, dict) else None
    if not isinstance(version, str) or not version:
        raise ValueError("ASAR 缺少客户端版本: %s" % asar_path)
    return version


def _prepare_existing_backup(asar_path):
    bak = asar_path + ".bak"
    if not os.path.isfile(bak):
        raise FileNotFoundError("缺少原版备份 %s；请先恢复官方客户端" % bak)
    if _archive_version(asar_path) != _archive_version(bak):
        raise ValueError("原版备份与当前客户端版本不一致")
    asar.validate_archive(bak)
    if _is_patched(asar.read_file(bak, "dist/preload.js").decode("utf-8")):
        raise ValueError("备份中含有汉化引擎，不能作为官方原版还原")
    return bak


def _ensure_external_dictionary():
    ext_dir = os.path.join(os.path.expanduser("~"), ".antigravity-zh")
    os.makedirs(ext_dir, exist_ok=True)
    ext_dict = os.path.join(ext_dir, "zh-CN.json")
    try:
        with open(ext_dict, "x", encoding="utf-8") as target:
            target.write("{}\n")
        print("[OK] 已创建用户覆盖词典: %s" % ext_dict)
    except FileExistsError:
        print("[*] 保留已有用户词典: %s" % ext_dict)


PATCH_TARGETS = (
    "dist/preload.js",
    "dist/ideInstall/wizardPreload.js",
    "dist/menu.js",
    "dist/tray.js",
    "dist/main.js",
    "dist/agzh-runtime.cjs",
    "dist/agzh-metrics.cjs",
)


def cmd_install(asar_path, *, metrics=False, reading_theme=None):
    if reading_theme is not None and reading_theme not in READING_THEMES:
        raise ValueError("未知阅读主题: %s" % reading_theme)
    patch_title_bar = reading_theme is not None and sys.platform in ("win32", "linux")
    targets = PATCH_TARGETS + (("dist/ipcHandlers.js",) if patch_title_bar else ())
    with _archive_lock(asar_path):
        _require_app_stopped()
        dictionary = load_dictionary()
        asar.validate_archive(asar_path, check_integrity=False)
        current_preload = asar.read_file(asar_path, "dist/preload.js").decode("utf-8")
        if _is_patched(current_preload, reject_legacy=True):
            source_asar = _prepare_existing_backup(asar_path)
            print("[*] 保留已校验的官方原版备份（基于原版备份重建补丁）")
        else:
            # Back up the current pristine pair regardless of mtime; a
            # vendor update can preserve or backdate timestamps.
            source_asar = asar_path + ".bak"
            _replace_archive(asar_path, source_asar)
            print("[OK] 已成套备份当前原版 ASAR 与 unpacked 文件")
        with tempfile.TemporaryDirectory(prefix="agy_zh_") as tmp:
            extracted = os.path.join(tmp, "source")
            print("[*] 提取待修补文件 ...")
            asar.extract_files(source_asar, extracted, targets)
            print("[*] 字典词条: %d" % len(dictionary))
            if metrics:
                print("[*] 实时指标胶囊: 已启用")
            if reading_theme:
                print("[*] 阅读主题: %s" % READING_THEMES[reading_theme])
            reading_title_bar = patch_title_bar and patch_reading_title_bar(extracted)
            patch_file(os.path.join(extracted, "dist", "preload.js"), dictionary,
                       metrics=metrics, reading_theme=reading_theme, reading_title_bar=reading_title_bar)
            wizard = os.path.join(extracted, "dist", "ideInstall", "wizardPreload.js")
            if os.path.exists(wizard):
                patch_file(wizard, dictionary, metrics=False)
            patch_native_menu(extracted)
            patch_tray(extracted)
            patch_quit_dialog(extracted)
            patch_runtime(extracted, metrics)

            def build_archive(destination):
                print("[*] 增量流式打包（保留原始 unpacked 清单和执行标记）...")
                asar.repack_patched(source_asar, extracted, destination, targets)

            _ensure_external_dictionary()
            _replace_archive(source_asar, asar_path, sign_app=_mac_app_path(asar_path),
                             build_archive=build_archive, check_stopped=True)
        print("[DONE] 补丁注入完成（SHA256: %s），请启动 Antigravity。" % sha256(asar_path))


def cmd_restore(asar_path):
    with _archive_lock(asar_path):
        _require_app_stopped()
        try:
            current_preload = asar.read_file(asar_path, "dist/preload.js").decode("utf-8")
        except (FileNotFoundError, ValueError):
            # A damaged preload is recoverable if package.json still proves the version.
            pass
        else:
            if not _is_patched(current_preload, reject_legacy=True):
                print("[OK] 当前客户端未安装汉化")
                return
        bak = _prepare_existing_backup(asar_path)
        _replace_archive(bak, asar_path, sign_app=_mac_app_path(asar_path), check_stopped=True)
        print("[OK] 已成套还原原版 ASAR 与 unpacked 文件（SHA256: %s）" % sha256(asar_path))
        print("[OK] 用户词典已保留，请重新启动 Antigravity。")


def cmd_status(asar_path):
    print("asar 路径: %s" % asar_path)
    print("SHA256: %s" % sha256(asar_path))
    print("大小: %d bytes" % os.path.getsize(asar_path))
    bak = asar_path + ".bak"
    print("备份: %s" % ("存在" if os.path.exists(bak) else "无"))
    print("unpacked 备份: %s" % ("存在" if os.path.isdir(bak + ".unpacked") else "无（若原包有外置文件需校验）"))
    content = asar.read_file(asar_path, "dist/preload.js").decode("utf-8")
    print("汉化: %s" % ("已注入" if _is_patched(content) else "未注入（原版）"))
    theme_marker = "  " + READING_THEME_MARKER
    theme = next((line[len(theme_marker):] for line in content.splitlines()
                  if line.startswith(theme_marker)), "")
    print("阅读主题: %s" % READING_THEMES.get(theme, "未启用"))
    try:
        main_content = asar.read_file(asar_path, "dist/main.js").decode("utf-8")
        print("实时指标: %s" % ("已启用" if "// AGZH METRICS START" in main_content else "未启用"))
    except FileNotFoundError:
        pass


def cmd_repair_acl(asar_path):
    """修复历史版本遗留的文件权限问题（Windows 需管理员权限）。

    旧版安装器把暂存文件放在 ``tempfile.mkdtemp()`` 目录里，受保护 DACL 会
    随 ``os.replace`` 一起落到安装目录。若安装器本身是以管理员身份运行的，
    ``app.asar`` 的所有者会变成 Administrators，普通权限的客户端就完全读不
    到它 —— 现象是启动后只剩 Electron 默认欢迎页。
    """
    if sys.platform != "win32":
        print("[*] 仅 Windows 需要修复文件权限，当前平台跳过")
        return
    targets = [
        (asar_path, False),
        (asar_path + ".bak", False),
        (asar_path + ".unpacked", True),
        (asar_path + ".bak.unpacked", True),
    ]
    failed = []
    for path, recursive in targets:
        if not os.path.lexists(path):
            continue
        if _reset_windows_acl(path, recursive=recursive):
            print("[OK] 权限已重置: %s" % path)
        else:
            print("[!] 权限重置失败: %s" % path)
            failed.append(path)
    try:
        with open(asar_path, "rb") as probe:
            probe.read(16)
    except OSError as error:
        sys.exit("[ERR] 仍无法读取 app.asar: %s\n"
                 "      请以管理员身份重新运行本命令（右键终端 -> 以管理员身份运行）" % error)
    if failed:
        sys.exit("[ERR] 以下路径仍不可访问，请在管理员终端中重试:\n      " + "\n      ".join(failed))
    print("[DONE] app.asar 已可正常读取，现在可以启动客户端或重新执行安装")


def main(*, default_metrics=False, default_reading_theme=None):
    ap = argparse.ArgumentParser(description="Antigravity 汉化、实时指标与阅读主题安装器（零外部依赖）")
    actions = ap.add_mutually_exclusive_group()
    actions.add_argument("--restore", action="store_true", help="还原官方原版")
    actions.add_argument("--status", action="store_true", help="查看汉化状态")
    actions.add_argument("--repair-acl", action="store_true", help="修复被破坏的文件权限（Windows 管理员）")
    ap.add_argument("--asar", default=None, help="手动指定 app.asar 路径")
    ap.add_argument("--metrics", action="store_true", help="启用实时会话指标胶囊")
    ap.add_argument("--reading-theme", choices=READING_THEMES, help="启用阅读主题（warm 暖灰，slate 蓝灰）")
    args = ap.parse_args()
    if args.reading_theme and (args.restore or args.status or args.repair_acl):
        ap.error("--reading-theme 仅用于安装或更新")

    asar_path = detect_paths(args.asar)
    print("[*] 使用 app.asar: %s" % asar_path)

    if args.restore:
        cmd_restore(asar_path)
    elif args.status:
        cmd_status(asar_path)
    elif args.repair_acl:
        cmd_repair_acl(asar_path)
    else:
        cmd_install(asar_path, metrics=args.metrics or default_metrics,
                    reading_theme=args.reading_theme or default_reading_theme)


def run_cli(**defaults):
    try:
        main(**defaults)
    except (OSError, ValueError, RuntimeError) as error:
        sys.exit("[ERR] %s" % error)


if __name__ == "__main__":
    run_cli()
