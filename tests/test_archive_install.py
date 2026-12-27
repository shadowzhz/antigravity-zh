import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import asar
import install


def make_archive(root, version='v1'):
    root = Path(root)
    src = root / 'source'
    resources = root / 'resources'
    resources.mkdir(parents=True)
    files = {
        'package.json': json.dumps({'version': version}),
        'dist/preload.js': 'globalThis.fixture = %s;\n' % json.dumps(version),
        'dist/main.js': 'globalThis.fixtureMain = %s;\n' % json.dumps(version),
        'dist/ideInstall/wizardPreload.js': 'globalThis.wizard = true;\n',
        'dist/loadingOverlay.js': 'module.exports = "<svg></svg>";\n',
        'dist/native/helper.bin': 'native-' + version,
        'node_modules/chrome-devtools-mcp/helper': '#!/bin/sh\necho ' + version,
        'packed.txt': 'packed-' + version,
        'empty.txt': '',
    }
    for name, data in files.items():
        target = src / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(data, encoding='utf-8')
    executable = src / 'node_modules/chrome-devtools-mcp/helper'
    executable.chmod(0o755)
    archive = resources / 'app.asar'
    asar.pack(src, archive, ['dist/native/**', '**/node_modules/chrome-devtools-mcp/**'],
              metadata={'node_modules/chrome-devtools-mcp/helper': {'executable': True}})
    return archive


def raw_archive(path, entries, payload=b''):
    header = json.dumps({'files': entries}).encode()
    padded = header + b'\0' * (-len(header) % 4)
    Path(path).write_bytes(struct.pack('<IIII', 4, 8 + len(padded), 4 + len(padded), len(header)) + padded + payload)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.archive = make_archive(self.root)

    def test_roundtrip_preserves_payload_layout_and_executable(self):
        metadata = asar.manifest(self.archive)
        out = self.root / 'out'
        asar.extract(self.archive, out)
        new = self.root / 'new.asar'
        asar.pack(out, new, metadata=metadata)
        self.assertEqual(asar.list_files(self.archive), asar.list_files(new))
        for rel in metadata:
            self.assertEqual(asar.read_file(self.archive, rel), asar.read_file(new, rel))
        helper = Path(str(new) + '.unpacked/node_modules/chrome-devtools-mcp/helper')
        self.assertTrue(asar.manifest(new)['node_modules/chrome-devtools-mcp/helper'].get('executable'))
        if os.name != 'nt':
            self.assertTrue(helper.stat().st_mode & 0o111)

    def test_missing_unpacked_fails_without_placeholders(self):
        Path(str(self.archive) + '.unpacked/dist/native/helper.bin').unlink()
        with self.assertRaises(FileNotFoundError):
            asar.extract(self.archive, self.root / 'out')
        self.assertFalse((self.root / 'out').exists())

    def test_skip_unpacked_does_not_create_empty_files(self):
        asar.extract(self.archive, self.root / 'out', with_unpacked=False)
        self.assertFalse((self.root / 'out/dist/native/helper.bin').exists())
        self.assertTrue((self.root / 'out/dist/preload.js').exists())

    def test_empty_directories_survive_roundtrip(self):
        raw_archive(self.root / 'empty.asar', {'empty': {'files': {}}})
        asar.extract(self.root / 'empty.asar', self.root / 'out')
        self.assertTrue((self.root / 'out/empty').is_dir())
        asar.pack(self.root / 'out', self.root / 'empty2.asar')
        asar.extract(self.root / 'empty2.asar', self.root / 'out2')
        self.assertTrue((self.root / 'out2/empty').is_dir())

    def test_truncated_payload_rejected(self):
        self.archive.write_bytes(self.archive.read_bytes()[:-1])
        with self.assertRaisesRegex(ValueError, '截断'):
            asar.extract(self.archive, self.root / 'out')

    def test_path_traversal_variants_rejected_before_writing(self):
        for name in ['../escape', '/absolute', 'a/b', 'a\\b', 'C:escape', '..', 'NUL', 'trailing.']:
            with self.subTest(name=name):
                raw_archive(self.root / 'bad.asar', {name: {'size': 1, 'offset': '0'}}, b'x')
                with self.assertRaises(ValueError):
                    asar.extract(self.root / 'bad.asar', self.root / 'out')
        self.assertFalse((self.root / 'out').exists())

    @unittest.skipIf(os.name == 'nt', 'symlink creation requires Windows privileges')
    def test_destination_symlink_escape_rejected(self):
        out = self.root / 'out'
        outside = self.root / 'outside'
        out.mkdir(); outside.mkdir()
        (out / 'dist').symlink_to(outside, target_is_directory=True)
        with self.assertRaises(ValueError):
            asar.extract(self.archive, out)
        self.assertEqual(list(outside.iterdir()), [])

    def test_unpack_directory_flag_is_inherited(self):
        raw_archive(self.root / 'dir.asar', {'dir': {'unpacked': True, 'files': {'x': {'size': 1}}}})
        sidecar = self.root / 'dir.asar.unpacked/dir/x'
        sidecar.parent.mkdir(parents=True); sidecar.write_bytes(b'x')
        self.assertTrue(asar.manifest(self.root / 'dir.asar')['dir/x']['unpacked'])
        asar.extract(self.root / 'dir.asar', self.root / 'out')
        self.assertEqual((self.root / 'out/dir/x').read_bytes(), b'x')

    def test_single_read_does_not_need_unrelated_sidecars(self):
        shutil.rmtree(str(self.archive) + '.unpacked')
        self.assertIn(b'fixture', asar.read_file(self.archive, 'dist/preload.js'))

    def test_invalid_header_lengths_rejected(self):
        for lengths in [(4, 8, 4, 0xffffffff), (4, 12, 5, 2), (4, 0xfffffffc, 4, 2)]:
            with self.subTest(lengths=lengths):
                bad = self.root / 'bad.asar'
                bad.write_bytes(struct.pack('<IIII', *lengths) + b'{}\0\0')
                with self.assertRaises(ValueError):
                    asar.manifest(bad)

    def test_integrity_uses_streaming_blocks_and_handles_empty(self):
        path = self.root / 'large'
        path.write_bytes(b'a' * (asar.BLOCK_SIZE + 3))
        result = asar._file_integrity(path)
        self.assertEqual(result['hash'], hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertEqual(len(result['blocks']), 2)
        path.write_bytes(b'')
        self.assertEqual(asar._file_integrity(path)['blocks'], [hashlib.sha256(b'').hexdigest()])


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.archive = make_archive(self.root)
        self.home = self.root / 'home'
        self.output = io.StringIO()
        for patcher in [patch.object(install, 'check_app_running', return_value=False),
                        patch.object(install, 'codesign_macos', return_value=True),
                        patch.object(install.os.path, 'expanduser', return_value=str(self.home)),
                        contextlib.redirect_stdout(self.output)]:
            patcher.__enter__()
            self.addCleanup(patcher.__exit__, None, None, None)

    def run_install(self):
        install.cmd_install(str(self.archive))

    def run_restore(self):
        install.cmd_restore(str(self.archive))

    def test_install_repeat_restore_complete_pair(self):
        original = self.archive.read_bytes()
        entries = asar.manifest(self.archive)
        payloads = {rel: asar.read_file(self.archive, rel) for rel in entries}
        self.run_install()
        first = self.archive.read_bytes()
        self.assertEqual(asar.read_file(self.archive, 'dist/loadingOverlay.js'), payloads['dist/loadingOverlay.js'])
        self.run_install()
        self.assertEqual(first, self.archive.read_bytes())
        self.assertEqual(original, Path(str(self.archive) + '.bak').read_bytes())
        self.assertTrue(Path(str(self.archive) + '.bak.unpacked/dist/native/helper.bin').exists())
        code = asar.read_file(self.archive, 'dist/preload.js').decode()
        self.assertEqual(code.count(install.ENGINE_START_MARKER), 1)
        self.run_restore()
        self.assertEqual(original, self.archive.read_bytes())
        for rel, data in payloads.items():
            self.assertEqual(asar.read_file(self.archive, rel), data)
        self.assertFalse(Path(str(self.archive) + '.agzh.lock').exists())

    def test_builds_and_validates_the_patched_archive_in_the_target_staging_directory(self):
        built = []
        repack = asar.repack_patched

        def repack_in_stage(source, overlay, destination, *args, **kwargs):
            staged = Path(destination)
            self.assertEqual(staged.parent.parent, self.archive.parent)
            self.assertTrue(staged.parent.name.startswith('.agzh_stage_'))
            built.append(staged)
            return repack(source, overlay, destination, *args, **kwargs)

        with patch.object(asar, 'repack_patched', side_effect=repack_in_stage), \
                patch.object(install.shutil, 'copy2', wraps=shutil.copy2) as copy, \
                patch.object(asar, 'validate_archive', wraps=asar.validate_archive) as validate:
            self.run_install()
        self.assertEqual(len(built), 1)
        self.assertFalse(any(Path(call.args[0]) == built[0] for call in copy.call_args_list))
        self.assertEqual([call.kwargs for call in validate.call_args_list
                          if Path(call.args[0]) == built[0]], [{}])
        self.assertFalse(built[0].parent.exists())

    def test_install_checks_for_client_restart_after_building_the_staged_archive(self):
        original = self.archive.read_bytes()
        with patch.object(install, 'check_app_running', side_effect=[False, True]):
            with self.assertRaisesRegex(RuntimeError, '正在运行'):
                self.run_install()
        self.assertEqual(self.archive.read_bytes(), original)
        self.assertEqual(asar.read_file(self.archive, 'dist/native/helper.bin'), b'native-v1')
        self.assertEqual(list(self.archive.parent.glob('.agzh_stage_*')), [])

    def test_custom_dictionary_is_preserved(self):
        ext = self.home / '.antigravity-zh/zh-CN.json'
        ext.parent.mkdir(parents=True)
        ext.write_text('{"Settings":"个人设置"}', encoding='utf-8')
        before = ext.read_bytes()
        self.run_install()
        self.assertEqual(before, ext.read_bytes())

    def test_new_user_dictionary_is_empty_override(self):
        self.run_install()
        self.assertEqual(json.loads((self.home / '.antigravity-zh/zh-CN.json').read_text()), {})

    def test_restore_checks_running_process(self):
        with patch.object(install, 'check_app_running', return_value=True):
            with self.assertRaisesRegex(RuntimeError, '正在运行'):
                self.run_restore()
        self.assertFalse(Path(str(self.archive) + '.agzh.lock').exists())

    def test_install_and_restore_require_complete_backup(self):
        self.run_install()
        backup = Path(str(self.archive) + '.bak')
        backup_unpacked = Path(str(backup) + '.unpacked')
        original_backup = backup.read_bytes()
        backup_unpacked.rename(self.root / 'detached-unpacked')
        before = self.archive.read_bytes()
        for action in (self.run_install, self.run_restore):
            with self.subTest(action=action.__name__):
                with self.assertRaisesRegex(FileNotFoundError, '缺少 unpacked 文件'):
                    action()
        self.assertEqual(before, self.archive.read_bytes())
        self.assertEqual(backup.read_bytes(), original_backup)
        self.assertFalse(backup_unpacked.exists())

    def test_vendor_update_with_older_mtime_gets_current_backup(self):
        self.run_install()
        newer = make_archive(self.root / 'vendor', 'v2')
        install._replace_archive(str(newer), str(self.archive))
        os.utime(self.archive, (1, 1))
        expected = self.archive.read_bytes()
        self.run_install()
        self.assertEqual(expected, Path(str(self.archive) + '.bak').read_bytes())
        self.run_restore()
        self.assertEqual(asar.read_file(self.archive, 'dist/native/helper.bin'), b'native-v2')

    def test_restore_keeps_vendor_update_and_rejects_mismatched_patched_version(self):
        self.run_install()
        newer = make_archive(self.root / 'vendor', 'v2')
        install._replace_archive(str(newer), str(self.archive))
        expected = self.archive.read_bytes()
        self.run_restore()
        self.assertEqual(self.archive.read_bytes(), expected)
        target = self.root / 'overlay'
        asar.extract_files(self.archive, target, ('dist/preload.js',))
        install.patch_file(str(target / 'dist/preload.js'), {'Settings': 'settings'})
        patched = self.root / 'patched.asar'
        asar.repack_patched(self.archive, target, patched, ('dist/preload.js',))
        self.archive.write_bytes(patched.read_bytes())
        with self.assertRaisesRegex(ValueError, '版本不一致'):
            self.run_restore()
        self.assertEqual(self.archive.read_bytes(), patched.read_bytes())

    def test_restore_rejects_corrupted_packed_backup(self):
        self.run_install()
        bak = str(self.archive) + '.bak'
        entry = asar.manifest(bak)['packed.txt']
        _, _, pickle_size = asar._read_header(bak)
        with open(bak, 'r+b') as output:
            output.seek(8 + pickle_size + int(entry['offset']))
            output.write(b'X')
        expected = self.archive.read_bytes()
        with self.assertRaisesRegex(ValueError, '校验失败.*packed.txt'):
            self.run_restore()
        self.assertEqual(self.archive.read_bytes(), expected)

    def test_restore_accepts_matching_original_when_live_preload_is_corrupt(self):
        expected = self.archive.read_bytes()
        self.run_install()
        entry = asar.manifest(self.archive)['dist/preload.js']
        _, _, pickle_size = asar._read_header(self.archive)
        with self.archive.open('r+b') as output:
            output.seek(8 + pickle_size + int(entry['offset']))
            output.write(b'X')
        self.run_restore()
        self.assertEqual(self.archive.read_bytes(), expected)

    def test_permission_or_signing_failure_rolls_back_pair(self):
        before = self.archive.read_bytes()
        before_sidecar = asar.read_file(self.archive, 'dist/native/helper.bin')
        with patch.object(install, '_reset_windows_acl', side_effect=lambda p, **kw: p != str(self.archive)):
            with self.assertRaisesRegex(RuntimeError, '权限'):
                self.run_install()
        self.assertNotIn('[DONE]', self.output.getvalue())
        self.assertEqual(self.archive.read_bytes(), before)
        self.assertEqual(asar.read_file(self.archive, 'dist/native/helper.bin'), before_sidecar)

        app = self.root / 'signed' / 'Antigravity.app'
        mac_archive = make_archive(app / 'Contents')
        mac_resources = app / 'Contents/Resources'
        mac_archive.parent.rename(mac_resources)
        mac_archive = mac_resources / 'app.asar'
        before = mac_archive.read_bytes()

        def fail_sign(path):
            self.assertEqual(Path(path), app)
            self.assertFalse(list(app.rglob('.agzh*')))
            return False

        with patch.object(install.sys, 'platform', 'darwin'), patch.object(install, 'codesign_macos', side_effect=fail_sign):
            with self.assertRaisesRegex(RuntimeError, '重签名失败'):
                install.cmd_install(str(mac_archive))
        self.assertNotIn('[DONE]', self.output.getvalue())
        self.assertEqual(mac_archive.read_bytes(), before)
        self.assertEqual(asar.read_file(mac_archive, 'dist/native/helper.bin'), before_sidecar)

    def test_install_and_restore_reject_legacy_patch_before_writing(self):
        self.run_install()
        backup = Path(str(self.archive) + '.bak')
        original_backup = backup.read_bytes()
        overlay = self.root / 'legacy'
        target = overlay / 'dist' / 'preload.js'
        target.parent.mkdir(parents=True)
        legacy = self.root / 'legacy.asar'
        for marker in ('// Antigravity Chinese Translation Injection v2',
                       install.LEGACY_ENGINE_START_MARKER,
                       install.LEGACY_ENGINE_START_MARKER.replace('\n', '\r\n')):
            with self.subTest(marker=marker):
                target.write_bytes((marker + '\n').encode('utf-8'))
                asar.repack_patched(backup, overlay, legacy, ('dist/preload.js',))
                before = legacy.read_bytes()
                self.archive.write_bytes(before)
                for action in (self.run_install, self.run_restore):
                    with self.assertRaisesRegex(ValueError, '旧版汉化补丁'):
                        action()
                self.assertEqual(self.archive.read_bytes(), before)
                self.assertEqual(backup.read_bytes(), original_backup)

    def test_status_never_extracts_archive(self):
        with patch.object(asar, 'extract', side_effect=AssertionError('must not extract')):
            install.cmd_status(str(self.archive))
        self.assertIn('未注入', self.output.getvalue())

    def test_quit_dialog_patch_preserves_inline_and_multiline_javascript(self):
        dist = self.root / 'dist'
        dist.mkdir()
        main = dist / 'main.js'
        for separator in (' ', '\n'):
            for trailing_comma in ('', ','):
                with self.subTest(separator=separator, trailing_comma=trailing_comma):
                    code = ("module.exports = {buttons: ['Cancel', 'Quit']," + separator +
                            "title: 'Confirm Quit'" + trailing_comma + "};")
                    main.write_text(code, encoding='utf-8')
                    install.patch_quit_dialog(str(self.root))
                    first = main.read_bytes()
                    install.patch_quit_dialog(str(self.root))
                    self.assertEqual(main.read_bytes(), first)
                    result = subprocess.run(
                        ['node', '-e', 'console.log(JSON.stringify(require(process.argv[1])))', str(main)],
                        capture_output=True, encoding='utf-8', check=True)
                    self.assertEqual(json.loads(result.stdout),
                                     {'buttons': ['取消', '退出'], 'title': '确认退出'})

    def test_quit_dialog_buttons_as_final_property(self):
        dist = self.root / 'dist'
        dist.mkdir()
        main = dist / 'main.js'
        main.write_text("module.exports = {buttons: ['Cancel', 'Quit']};", encoding='utf-8')
        install.patch_quit_dialog(str(self.root))
        subprocess.run(['node', '--check', str(main)], capture_output=True, check=True)

    def test_failed_sidecar_or_archive_switch_rolls_back(self):
        newer = make_archive(self.root / 'new', 'v2')
        original = self.archive.read_bytes()
        real_replace = os.replace
        for fail_archive in (False, True):
            def replace(src, dst):
                fail = (str(dst) == str(self.archive) if fail_archive else
                        Path(src).name == 'app.asar.unpacked' and str(dst) == str(self.archive) + '.unpacked')
                if fail:
                    raise OSError('simulated switch failure')
                return real_replace(src, dst)
            with self.subTest(fail_archive=fail_archive):
                with patch.object(install.os, 'replace', side_effect=replace):
                    with self.assertRaises(OSError):
                        install._replace_archive(str(newer), str(self.archive))
                self.assertEqual(original, self.archive.read_bytes())
                self.assertEqual(asar.read_file(self.archive, 'dist/native/helper.bin'), b'native-v1')
                self.assertEqual(list(self.archive.parent.glob('.agzh_stage_*')), [])

    def test_copy_failure_does_not_touch_live_paths(self):
        newer = make_archive(self.root / 'new', 'v2')
        before = self.archive.read_bytes()
        with patch.object(install.shutil, 'copytree', side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                install._replace_archive(str(newer), str(self.archive))
        self.assertEqual(before, self.archive.read_bytes())
        self.assertEqual(asar.read_file(self.archive, 'dist/native/helper.bin'), b'native-v1')

    def test_interruption_after_archive_rename_restores_both_parts(self):
        newer = make_archive(self.root / 'new', 'v2')
        before = self.archive.read_bytes()
        real_replace = os.replace
        def interrupt_after_replace(src, dst):
            real_replace(src, dst)
            if Path(src).name == 'app.asar' and str(dst) == str(self.archive):
                raise KeyboardInterrupt()
        with patch.object(install.os, 'replace', side_effect=interrupt_after_replace):
            with self.assertRaises(KeyboardInterrupt):
                install._replace_archive(str(newer), str(self.archive))
        self.assertEqual(before, self.archive.read_bytes())
        self.assertEqual(asar.read_file(self.archive, 'dist/native/helper.bin'), b'native-v1')

    def test_interruption_after_each_sidecar_rename_restores_both_parts(self):
        newer = make_archive(self.root / 'new', 'v2')
        before = self.archive.read_bytes()
        real_replace = os.replace
        for step in ('save_old', 'install_new'):
            def interrupt_after_replace(src, dst):
                real_replace(src, dst)
                if ((step == 'save_old' and Path(dst).name == 'previous.unpacked') or
                        (step == 'install_new' and Path(src).name == 'app.asar.unpacked'
                         and str(dst) == str(self.archive) + '.unpacked')):
                    raise KeyboardInterrupt()
            with self.subTest(step=step):
                with patch.object(install.os, 'replace', side_effect=interrupt_after_replace):
                    with self.assertRaises(KeyboardInterrupt):
                        install._replace_archive(str(newer), str(self.archive))
                self.assertEqual(before, self.archive.read_bytes())
                self.assertEqual(asar.read_file(self.archive, 'dist/native/helper.bin'), b'native-v1')
                self.assertEqual(list(self.archive.parent.glob('.agzh_stage_*')), [])

    def test_rollback_failure_keeps_recovery_files(self):
        newer = make_archive(self.root / 'new', 'v2')
        real_replace = os.replace
        def fail_switch_and_rollback(src, dst):
            if str(dst) == str(self.archive) or Path(src).name == 'previous.unpacked':
                raise OSError('filesystem refuses operation')
            return real_replace(src, dst)
        with patch.object(install.os, 'replace', side_effect=fail_switch_and_rollback):
            with self.assertRaisesRegex(RuntimeError, '恢复文件保留'):
                install._replace_archive(str(newer), str(self.archive))
        stages = list(self.archive.parent.glob('.agzh_stage_*'))
        self.assertEqual(len(stages), 1)
        self.assertTrue((stages[0] / 'previous.unpacked/dist/native/helper.bin').exists())
        self.assertTrue((stages[0] / 'previous.asar').exists())

    def test_refuses_patched_backup(self):
        self.run_install()
        shutil.copy2(self.archive, str(self.archive) + '.bak')
        with self.assertRaisesRegex(ValueError, '备份中含有'):
            self.run_restore()

    def test_lock_blocks_concurrent_mutation(self):
        lock = Path(str(self.archive) + '.agzh.lock')
        lock.write_text('another process')
        with self.assertRaisesRegex(RuntimeError, '安装锁'):
            self.run_install()
        self.assertEqual(lock.read_text(), 'another process')

    def test_cli_actions_are_mutually_exclusive(self):
        result = subprocess.run([sys.executable, 'install.py', '--status', '--restore'], capture_output=True)
        self.assertEqual(result.returncode, 2)


    def test_metrics_reinstall_disable_and_restore_preserve_main_process(self):
        original_archive = self.archive.read_bytes()
        original_main = asar.read_file(self.archive, 'dist/main.js')
        install.cmd_install(str(self.archive), metrics=True)
        self.assertIn(b'const metricsEnabled = true;', asar.read_file(self.archive, 'dist/preload.js'))
        self.assertIn(b'const metricsEnabled = false;', asar.read_file(self.archive, 'dist/ideInstall/wizardPreload.js'))
        with_metrics = self.archive.read_bytes()
        install.cmd_install(str(self.archive), metrics=True)
        self.assertEqual(with_metrics, self.archive.read_bytes())
        install.cmd_status(str(self.archive))
        self.assertIn('实时指标: 已启用', self.output.getvalue())
        self.run_install()
        main = asar.read_file(self.archive, 'dist/main.js')
        self.assertTrue(main.startswith(original_main.rstrip()))
        self.assertIn(b"require('./agzh-runtime.cjs').register()", main)
        self.assertNotIn(b'AGZH METRICS START', main)
        self.assertIn('dist/agzh-runtime.cjs', asar.manifest(self.archive))
        self.assertNotIn('dist/agzh-metrics.cjs', asar.manifest(self.archive))
        self.output.truncate(0)
        self.output.seek(0)
        install.cmd_status(str(self.archive))
        self.assertIn('实时指标: 未启用', self.output.getvalue())
        self.run_restore()
        self.assertEqual(original_archive, self.archive.read_bytes())

    def test_reading_theme_can_switch_and_be_removed_without_disabling_metrics(self):
        for key, label in install.READING_THEMES.items():
            install.cmd_install(str(self.archive),
                                metrics=True, reading_theme=key)
            preload = asar.read_file(self.archive, 'dist/preload.js')
            self.assertEqual(preload.count(b'// AGZH READING THEME '), 1)
            self.assertIn(('// AGZH READING THEME ' + key).encode(), preload)
            self.assertIn(b'const metricsEnabled = true;', preload)
            wizard = asar.read_file(self.archive, 'dist/ideInstall/wizardPreload.js')
            self.assertNotIn(b'// AGZH READING THEME ', wizard)
            self.output.truncate(0)
            self.output.seek(0)
            install.cmd_status(str(self.archive))
            self.assertIn('阅读主题: ' + label, self.output.getvalue())

        install.cmd_install(str(self.archive), metrics=True)
        preload = asar.read_file(self.archive, 'dist/preload.js')
        self.assertNotIn(b'// AGZH READING THEME ', preload)
        self.assertIn(b'const readingTheme = null;', preload)
        self.assertIn(b'const metricsEnabled = true;', preload)

    def test_installed_main_can_load_metrics_and_dictionary_modules(self):
        install.cmd_install(str(self.archive), metrics=True)
        modules = self.root / 'packaged'
        asar.extract_files(self.archive, modules, (
            'dist/main.js', 'dist/agzh-runtime.cjs', 'dist/agzh-metrics.cjs',
        ))
        bootstrap = """
            const assert = require('node:assert/strict');
            const Module = require('node:module');
            const originalLoad = Module._load;
            const channels = [];
            Module._load = function (id, ...args) {
                if (id === 'electron') return {
                    app: { getName: () => 'Antigravity', getAppPath: () => process.argv[1] },
                    ipcMain: { handle: name => channels.push(name) },
                };
                return originalLoad.call(this, id, ...args);
            };
            require(process.argv[1]);
            assert.deepEqual(channels, ['agzh:dictionary', 'agzh:metrics']);
        """
        subprocess.run(['node', '-e', bootstrap, str(modules / 'dist/main.js')], check=True)

    def test_reinstall_rebuilds_main_process_patches_from_backup(self):
        src = self.root / 'menu-src'
        resources = self.root / 'menu-resources'
        resources.mkdir()
        files = {
            'package.json': '{"version": "test"}',
            'dist/preload.js': 'globalThis.fixture = "menu";\n',
            'dist/main.js': "module.exports = {title: 'Confirm Quit'};\n",
            'dist/menu.js': 'electron_1.Menu.setApplicationMenu(menu);\n',
        }
        for name, data in files.items():
            target = src / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(data, encoding='utf-8')
        archive = resources / 'app.asar'
        asar.pack(src, archive)

        # Simulate a patched install whose menu has stale translations.
        stale_src = self.root / 'stale-src'
        asar.extract(archive, stale_src)
        install.patch_file(str(stale_src / 'dist/preload.js'), {'Settings': '设置'})
        (stale_src / 'dist/menu.js').write_text(
            'electron_1.Menu.setApplicationMenu(menu);\nfunction translateMenu() {}\nconst legacyMenu = true;\n',
            encoding='utf-8',
        )
        stale_asar = self.root / 'stale.asar'
        asar.pack(stale_src, stale_asar)
        shutil.copy2(archive, str(archive) + '.bak')
        shutil.copy2(stale_asar, archive)

        install.cmd_install(str(archive))
        rebuilt_menu = asar.read_file(archive, 'dist/menu.js').decode('utf-8')
        self.assertNotIn('legacyMenu', rebuilt_menu)
        self.assertIn('menuTranslationMap', rebuilt_menu)
        self.assertIn('确认退出', asar.read_file(archive, 'dist/main.js').decode('utf-8'))

    def test_quit_dialog_marks_partial_match_and_stays_idempotent(self):
        dist = self.root / 'dist'
        dist.mkdir()
        main = dist / 'main.js'
        main.write_text("module.exports = {title: 'Confirm Quit'};\n", encoding='utf-8')
        install.patch_quit_dialog(str(self.root))
        first = main.read_text(encoding='utf-8')
        self.assertIn('AG_ZH_QUIT_DIALOG', first)
        self.assertIn('确认退出', first)
        install.patch_quit_dialog(str(self.root))
        self.assertEqual(main.read_text(encoding='utf-8'), first)

    def test_reset_windows_acl_requires_zero_exit_code(self):
        fake = subprocess.CompletedProcess(['icacls'], 5)
        with patch.object(install.sys, 'platform', 'win32'), \
             patch.object(install, '_is_accessible', return_value=True), \
             patch.object(install.subprocess, 'run', return_value=fake) as run_mock:
            self.assertFalse(install._reset_windows_acl(str(self.archive), recursive=True))
        self.assertNotIn('/C', run_mock.call_args[0][0])


class PlatformChecksTests(unittest.TestCase):
    def test_check_app_running_matches_windows_insiders_image_name(self):
        fake = subprocess.CompletedProcess(
            ['tasklist'], 0,
            stdout=b'"Antigravity - Insiders.exe","123","Console","1","10,000 K"\r\n'
        )
        with patch.object(install.sys, 'platform', 'win32'), \
             patch.object(install.subprocess, 'run', return_value=fake):
            self.assertTrue(install.check_app_running())
        unrelated = subprocess.CompletedProcess(
            ['tasklist'], 0,
            stdout=b'"python.exe","123","Console","1","10,000 K"\r\n'
        )
        with patch.object(install.sys, 'platform', 'win32'), \
             patch.object(install.subprocess, 'run', return_value=unrelated):
            self.assertFalse(install.check_app_running())


if __name__ == '__main__':
    unittest.main()
