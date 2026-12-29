#!/usr/bin/env python3
import argparse
import importlib.util
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

MANAGE_PATH = Path(__file__).resolve().parent / 'manage.py'
SPEC = importlib.util.spec_from_file_location('manage', MANAGE_PATH)
manage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(manage)


def make_server_args(root: Path) -> argparse.Namespace:
    return argparse.Namespace(
        root=root,
        node=None,
        url='https://token.example.com',
        port=17320,
        tls_port=9443,
        http_port=80,
        timezone='Asia/Shanghai',
        service='token-usage',
        user=['wty=Tester'],
    )


class ManageSystemdUnitTests(unittest.TestCase):
    def test_unit_path_formats_unquoted_and_rejects_newlines(self):
        self.assertEqual(
            manage.unit_path(Path('/root/token_usage/config/cloudflare.env')),
            '/root/token_usage/config/cloudflare.env',
        )
        self.assertEqual(
            manage.unit_path('/tmp/dir with space/100%/cloudflare.env'),
            '/tmp/dir with space/100%%/cloudflare.env',
        )
        with self.assertRaises(ValueError):
            manage.unit_path('/tmp/bad\npath')
        with self.assertRaises(ValueError):
            manage.unit_path('/tmp/bad\rpath')

    def test_server_cf_push_unit_uses_unquoted_absolute_environment_file(self):
        with tempfile.TemporaryDirectory(prefix='manage-unit-test-') as tmp:
            root = Path(tmp) / 'token usage 100%'
            manage.server(make_server_args(root))

            cf_push_unit = root / 'deploy/token-usage-cf-push.service'
            text = cf_push_unit.read_text(encoding='utf-8')
            env_lines = [line for line in text.splitlines() if line.startswith('EnvironmentFile=')]
            self.assertEqual(len(env_lines), 1)
            expected_path = str((root.resolve() / 'config/cloudflare.env')).replace('%', '%%')
            self.assertEqual(env_lines[0], f'EnvironmentFile={expected_path}')
            self.assertFalse(env_lines[0].startswith('EnvironmentFile="'))
            self.assertTrue(env_lines[0].startswith('EnvironmentFile=/'))

            for service_file in sorted((root / 'deploy').glob('*.service')):
                content = service_file.read_text(encoding='utf-8')
                self.assertNotIn('EnvironmentFile="', content, service_file.name)
                self.assertNotIn('WorkingDirectory="', content, service_file.name)

            if shutil.which('systemd-analyze'):
                res = subprocess.run(
                    ['systemd-analyze', 'verify', str(cf_push_unit)],
                    capture_output=True,
                    text=True,
                )
                unit_diagnostics = [
                    line for line in res.stderr.splitlines()
                    if cf_push_unit.name in line and ('EnvironmentFile=' in line or 'path is not absolute' in line)
                ]
                self.assertEqual(unit_diagnostics, [], '\n'.join(unit_diagnostics))


if __name__ == '__main__':
    unittest.main()
