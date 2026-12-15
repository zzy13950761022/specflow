import subprocess
import sys
import tempfile
import unittest
import importlib.util
import os
from unittest.mock import patch
from pathlib import Path

INSTALLER = Path(__file__).resolve().parents[2] / 'scripts/install-specflow-skill.py'


class SkillInstallation(unittest.TestCase):
    def load_installer(self):
        spec = importlib.util.spec_from_file_location('specflow_installer', INSTALLER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_programmatic_install_uses_xdg_for_current_user_and_explicit_override_wins(self):
        installer = self.load_installer()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            source = root / 'source'
            source.mkdir()
            (source / 'SKILL.md').write_text('Current workspace skill')
            user_home = root / 'user'
            xdg = root / 'xdg'
            with patch.object(Path, 'home', return_value=user_home), patch.dict(os.environ, {'XDG_CONFIG_HOME': str(xdg)}):
                installer.install(source, user_home, apply=True)
                self.assertEqual((xdg / 'opencode/skills/specflow').resolve(), source)
                explicit = root / 'custom-opencode'
                installer.install(source, user_home, apply=True, opencode_config_dir=explicit)
                self.assertEqual((explicit / 'skills/specflow').resolve(), source)

    def test_duplicate_or_nested_client_targets_are_rejected_before_writing(self):
        installer = self.load_installer()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            source = root / 'source'
            source.mkdir()
            (source / 'SKILL.md').write_text('Current skill')
            for suffix in ['.agents', '.claude', '.agents/skills/specflow/nested']:
                user_home = root / ('user-' + suffix.replace('/', '-'))
                with self.assertRaises(ValueError):
                    installer.install(source, user_home, apply=True, opencode_config_dir=user_home / suffix)
                self.assertFalse(user_home.exists())

    def test_team_entry_and_all_clients_share_the_current_workspace_source(self):
        component = INSTALLER.parents[1] / 'skills/specflow'
        team_entry = INSTALLER.parents[3] / 'skills/specflow'
        self.assertTrue(team_entry.is_symlink())
        self.assertEqual(team_entry.resolve(), component.resolve())
        with tempfile.TemporaryDirectory() as directory:
            user_home = Path(directory).resolve()
            self.load_installer().install(team_entry, user_home, apply=True)
            for client in ['.agents', '.claude', '.config/opencode']:
                skill = user_home / client / 'skills/specflow/SKILL.md'
                self.assertEqual(skill.read_bytes(), (component / 'SKILL.md').read_bytes())
                self.assertIn('specId + scope + optional repoId', skill.read_text())

    def test_opencode_broken_link_is_backed_up_and_all_clients_share_assets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            source = root / 'source'
            (source / 'references').mkdir(parents=True)
            (source / 'SKILL.md').write_text('New skill')
            (source / 'references/guide.md').write_text('Shared reference')
            user_home = root / 'user'
            opencode = user_home / '.config/opencode/skills/specflow'
            opencode.parent.mkdir(parents=True)
            opencode.symlink_to(root / 'removed-checkout')
            args = [sys.executable, str(INSTALLER), '--source', str(source), '--user-home', str(user_home)]
            subprocess.run(args, check=True, capture_output=True, text=True)
            self.assertFalse(opencode.exists())
            subprocess.run(args + ['--apply'], check=True, capture_output=True, text=True)
            clients = [user_home / '.agents/skills/specflow', user_home / '.claude/skills/specflow', opencode]
            for target in clients:
                self.assertEqual(target.resolve(), source)
                self.assertEqual((target / 'references/guide.md').read_text(), 'Shared reference')
            backups = list((user_home / '.config/opencode/skill-backups').glob('specflow-*'))
            self.assertEqual(len(backups), 1)
            self.assertEqual(backups[0].readlink(), root / 'removed-checkout')
            subprocess.run(args + ['--apply'], check=True, capture_output=True, text=True)
            self.assertEqual(list((user_home / '.config/opencode/skill-backups').glob('specflow-*')), backups)

    def test_custom_opencode_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            source = root / 'source'
            source.mkdir()
            (source / 'SKILL.md').write_text('New skill')
            destination = root / 'custom/opencode'
            subprocess.run([sys.executable, str(INSTALLER), '--source', str(source), '--user-home', str(root / 'user'), '--opencode-config-dir', str(destination), '--apply'], check=True, capture_output=True, text=True)
            self.assertEqual((destination / 'skills/specflow').resolve(), source)

    def test_backups_shared_links_and_repeat_install(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'repository/skills/specflow'
            source.mkdir(parents=True)
            (source / 'SKILL.md').write_text(chr(10).join(['---', 'name: specflow', 'description: Test skill', '---', 'New skill']))
            user_home = root / 'user'
            old_claude = user_home / '.claude/skills/specflow'
            old_claude.mkdir(parents=True)
            (old_claude / 'SKILL.md').write_text('Original Claude skill')
            arguments = [sys.executable, str(INSTALLER), '--source', str(source), '--user-home', str(user_home)]
            subprocess.run(arguments, check=True, capture_output=True, text=True)
            self.assertFalse((user_home / '.agents/skills/specflow').exists())
            self.assertEqual((old_claude / 'SKILL.md').read_text(), 'Original Claude skill')
            subprocess.run(arguments + ['--apply'], check=True, capture_output=True, text=True)
            shared = user_home / '.agents/skills/specflow'
            self.assertTrue(shared.is_symlink())
            self.assertEqual(shared.resolve(), source.resolve())
            self.assertTrue(old_claude.is_symlink())
            self.assertEqual(old_claude.readlink(), shared.parent.resolve() / 'specflow')
            backups = list((user_home / '.claude/skill-backups').glob('specflow-*'))
            self.assertEqual(len(backups), 1)
            self.assertEqual((backups[0] / 'SKILL.md').read_text(), 'Original Claude skill')
            subprocess.run(arguments + ['--apply'], check=True, capture_output=True, text=True)
            self.assertEqual(list((user_home / '.claude/skill-backups').glob('specflow-*')), backups)
            (source / 'SKILL.md').write_text('Updated source')
            self.assertEqual((shared / 'SKILL.md').read_text(), 'Updated source')
            self.assertEqual((old_claude / 'SKILL.md').read_text(), 'Updated source')


    def test_rejects_installation_from_a_directory_it_would_replace(self):
        with tempfile.TemporaryDirectory() as directory:
            user_home = Path(directory).resolve()
            source = user_home / '.claude/skills/specflow'
            source.mkdir(parents=True)
            (source / 'SKILL.md').write_text('Original skill')
            result = subprocess.run([sys.executable, str(INSTALLER), '--source', str(source), '--user-home', str(user_home), '--apply'], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(source.is_symlink())
            self.assertEqual((source / 'SKILL.md').read_text(), 'Original skill')
            self.assertFalse((user_home / '.agents/skills/specflow').exists())

    def test_restores_all_existing_skills_if_the_last_link_fails(self):
        module_spec = importlib.util.spec_from_file_location('specflow_installer', INSTALLER)
        installer = importlib.util.module_from_spec(module_spec)
        module_spec.loader.exec_module(installer)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            source = root / 'source'
            source.mkdir()
            (source / 'SKILL.md').write_text('New skill')
            user_home = root / 'user'
            for client in ['.agents', '.claude', '.config/opencode']:
                target = user_home / client / 'skills/specflow'
                target.mkdir(parents=True)
                (target / 'SKILL.md').write_text('Original ' + client)
            rename = Path.rename

            def fail_second_link(path, target):
                if path.name.startswith('.specflow-link-') and 'opencode' in path.parts:
                    raise OSError('Simulated link failure')
                return rename(path, target)

            with patch.object(Path, 'rename', fail_second_link):
                with self.assertRaises(OSError):
                    installer.install(source, user_home, apply=True)
            for client in ['.agents', '.claude', '.config/opencode']:
                target = user_home / client / 'skills/specflow'
                self.assertFalse(target.is_symlink())
                self.assertEqual((target / 'SKILL.md').read_text(), 'Original ' + client)

    def test_existing_shared_skill_is_preserved_outside_discovery_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source'
            source.mkdir()
            (source / 'SKILL.md').write_text('New skill')
            user_home = root / 'user'
            shared = user_home / '.agents/skills/specflow'
            shared.mkdir(parents=True)
            (shared / 'SKILL.md').write_text('Original shared skill')
            subprocess.run([sys.executable, str(INSTALLER), '--source', str(source), '--user-home', str(user_home), '--apply'], check=True, capture_output=True, text=True)
            backups = list((user_home / '.agents/skill-backups').glob('specflow-*'))
            self.assertEqual(len(backups), 1)
            self.assertEqual((backups[0] / 'SKILL.md').read_text(), 'Original shared skill')
            self.assertEqual(shared.resolve(), source.resolve())


if __name__ == '__main__':
    unittest.main()
