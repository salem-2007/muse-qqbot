import importlib.util
import io
import json
import os
import stat
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from subprocess import run
from unittest.mock import patch

import sys

SPEC = importlib.util.spec_from_file_location("muse_bot", Path(__file__).with_name("muse_bot.py"))
bot = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bot)


class MuseBotTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.config = root / "config.json"
        self.state = root / "data" / "state.json"
        self.reminders = root / "data" / "reminders.json"
        self.entries = root / "data" / "login-entries"
        self.config.write_text(json.dumps({"outbound": {"share": False}, "channels": {"qq": {"status": "not_logged_in"}}}))
        self.patches = [patch.object(bot, "CONFIG", self.config), patch.object(bot, "STATE", self.state),
                        patch.object(bot, "REMINDERS", self.reminders),
                        patch.object(bot, "LOGIN_ENTRIES", self.entries),
                        patch.object(bot, "DATA", root / "data")]
        for item in self.patches:
            item.start()
        self.channel_dir = Path(self.temp.name) / "data" / "channels"

    def tearDown(self):
        for item in self.patches:
            item.stop()
        self.temp.cleanup()

    def test_task_round_trip(self):
        with redirect_stdout(io.StringIO()):
            bot.create_task(type("Args", (), {"channel": "qq", "kind": "inspect", "description": "查看状态"})())
        task = bot.load_state()["tasks"][0]
        with redirect_stdout(io.StringIO()):
            bot.complete_task(type("Args", (), {"task_id": task["id"], "result": "状态未登录"})())
        stored = bot.load_state()["tasks"][0]
        self.assertEqual(stored["status"], "completed")
        self.assertEqual(stored["result"], "状态未登录")

    def test_outbound_requires_confirmation_and_sender_is_blocked(self):
        with self.assertRaises(ValueError):
            bot.set_outbound(type("Args", (), {"feature": "share", "enabled": True, "confirm": False})())
        self.assertFalse(json.loads(self.config.read_text())["outbound"]["share"])
        with self.assertRaises(PermissionError):
            bot.outbound_send(None)

    def test_login_entry_does_not_create_credentials(self):
        with redirect_stdout(io.StringIO()):
            bot.login_entry(type("Args", (), {"channel": "qq"})())
        config = json.loads(self.config.read_text())
        self.assertEqual(config["channels"]["qq"]["status"], "awaiting_user_setup")
        self.assertFalse(config["channels"]["qq"].get("secretConfigured", False))
        self.assertEqual(bot.load_state()["events"][0]["type"], "login_entry_created")
        entry = Path(self.temp.name) / config["channels"]["qq"]["entryPath"]
        page = entry.read_text(encoding="utf-8")
        self.assertIn("AppID", page)
        self.assertNotIn("AppSecret</", page)
        self.assertNotIn("<form", page)
        self.assertNotIn("http://", page)
        self.assertNotIn("https://", page)
        output = io.StringIO()
        with redirect_stdout(output):
            bot.status(None)
        status = json.loads(output.getvalue())
        self.assertTrue(status["channels"]["qq"]["entryExists"])

    def test_outbound_on_is_only_an_intent(self):
        with redirect_stdout(io.StringIO()):
            bot.set_outbound(type("Args", (), {"feature": "autoReply", "enabled": True, "confirm": True})())
        config = json.loads(self.config.read_text())
        self.assertTrue(config["outbound"]["autoReply"])
        with self.assertRaises(PermissionError):
            bot.outbound_send(None)

    def test_status_merges_real_client_status_without_secrets(self):
        calls = []
        def fake_run(command, **kwargs):
            calls.append(command)
            channel = "weixin" if "weixin_client.mjs" in command[1] else "qq"
            status = "not_logged_in" if channel == "weixin" else "missing_credentials"
            return type("Result", (), {"returncode": 0, "stdout": json.dumps({"channel": channel, "status": status})})()
        with patch.object(bot.subprocess, "run", fake_run), redirect_stdout(io.StringIO()) as output:
            bot.status(None)
        value = json.loads(output.getvalue())
        self.assertEqual(value["channels"]["weixin"]["status"], "not_logged_in")
        self.assertEqual(value["channels"]["qq"]["status"], "missing_credentials")

    def test_channel_private_store_permissions_and_symlink_rejection(self):
        source = Path(__file__).with_name("channel_common.mjs")
        script = """
import { privateStore } from './channel_common.mjs';
const store = privateStore(process.argv[1]);
store.write('secret.json', {token:'do-not-print'});
console.log((await import('node:fs')).statSync(store.path('secret.json')).mode & 0o777);
"""
        result = run(["node", "--input-type=module", "-e", script, str(self.channel_dir)],
                     cwd=source.parent, capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), str(0o600))
        self.assertEqual(json.loads((self.channel_dir / "secret.json").read_text())["token"], "do-not-print")
        os.symlink(self.channel_dir / "secret.json", self.channel_dir / "link.json")
        symlink_script = """
import { privateStore } from './channel_common.mjs';
try { privateStore(process.argv[1]).read('link.json'); process.exit(1); }
catch { console.log('rejected'); }
"""
        rejected = run(["node", "--input-type=module", "-e", symlink_script, str(self.channel_dir)],
                       cwd=source.parent, capture_output=True, text=True, check=True)
        self.assertEqual(rejected.stdout.strip(), "rejected")

    def test_client_send_double_gate_blocks_before_any_network_request(self):
        source = Path(__file__).with_name("channel_common.mjs")
        script = """
import { hasSendPermission } from './channel_common.mjs';
const policy = () => ({outbound:{proactiveMessage:false}});
if (hasSendPermission('proactiveMessage', true, policy)) process.exit(1);
if (hasSendPermission('proactiveMessage', false, () => ({outbound:{proactiveMessage:true}}))) process.exit(1);
if (hasSendPermission('proactiveMessage', true, () => ({outbound:{proactiveMessage:true}})) !== true) process.exit(1);
console.log('blocked-default-and-unconfirmed');
"""
        result = run(["node", "--input-type=module", "-e", script], cwd=source.parent,
                     capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), "blocked-default-and-unconfirmed")

    def test_qq_credentials_missing_is_truthful(self):
        script = """
import { readCredentials, verifyCredentials } from './qq_client.mjs';
if (readCredentials({ read: () => null }, {}) !== null) process.exit(1);
const result = await verifyCredentials(null);
if (result.status !== 'missing_credentials') process.exit(1);
console.log(result.status);
"""
        env = {key: value for key, value in os.environ.items() if key not in {"QQBOT_APP_ID", "QQBOT_APP_SECRET"}}
        result = run(["node", "--input-type=module", "-e", script], cwd=Path(__file__).parent,
                     capture_output=True, text=True, env=env, check=True)
        self.assertEqual(result.stdout.strip(), "missing_credentials")

    def test_share_requires_both_switches_confirmation_and_executes_real_client_command(self):
        args = type("Args", (), {"confirm": True, "source_channel": "weixin", "target_channel": "qq",
                                 "message_id": "local-message", "media_path": None, "media_kind": None,
                                 "target": "qqbot:c2c:target"})()
        with self.assertRaises(PermissionError):
            bot.share_prepare(args)
        cfg = json.loads(self.config.read_text())
        cfg["outbound"]["share"] = True
        cfg["outbound"]["proactiveMessage"] = True
        self.config.write_text(json.dumps(cfg))
        source = self.channel_dir / "weixin-messages.jsonl"
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_text(json.dumps({"messageId": "local-message", "text": "relay me"}) + "\n")
        calls = []
        completed = type("Result", (), {"returncode": 0})()
        output = io.StringIO()
        with patch.object(bot.subprocess, "run", lambda command, **kwargs: calls.append(command) or completed):
            with redirect_stdout(output):
                bot.share_prepare(args)
        self.assertEqual(json.loads(output.getvalue())["status"], "sent")
        self.assertIn("qq-send", calls[0])
        self.assertIn("--feature", calls[0])
        self.assertIn("share", calls[0])
        self.assertIn("relay me", calls[0])

    def test_share_routes_in_both_directions_and_preserves_local_media_path(self):
        cfg = json.loads(self.config.read_text())
        cfg["outbound"] = {"share": True, "proactiveMessage": True}
        self.config.write_text(json.dumps(cfg))
        calls = []
        completed = type("Result", (), {"returncode": 0})()
        with patch.object(bot.subprocess, "run", lambda command, **kwargs: calls.append(command) or completed):
            for source_channel, target_channel in (("weixin", "qq"), ("qq", "weixin")):
                source = self.channel_dir / f"{source_channel}-messages.jsonl"
                source.parent.mkdir(parents=True, exist_ok=True)
                source.write_text(json.dumps({"messageId": f"{source_channel}-message", "text": "cross share",
                                              "imagePath": "/private/source.jpg"}) + "\n")
                args = type("Args", (), {"confirm": True, "source_channel": source_channel,
                    "target_channel": target_channel, "message_id": f"{source_channel}-message",
                    "media_path": None, "media_kind": None, "target": "explicit-target"})()
                with redirect_stdout(io.StringIO()):
                    bot.share_prepare(args)
        self.assertEqual(len(calls), 2)
        self.assertIn("qq-send", calls[0])
        self.assertIn("weixin-send", calls[1])
        for command in calls:
            self.assertIn("--media-path", command)
            self.assertIn("/private/source.jpg", command)
            self.assertIn("--media-kind", command)
            self.assertIn("image", command)
        source = self.channel_dir / "weixin-messages.jsonl"
        source.write_text(json.dumps({"messageId": "explicit-path", "text": "image"}) + "\n")
        args = type("Args", (), {"confirm": True, "source_channel": "weixin", "target_channel": "qq",
            "message_id": "explicit-path", "media_path": "/tmp/photo.png", "media_kind": None,
            "target": "explicit-target"})()
        with patch.object(bot.subprocess, "run", lambda command, **kwargs: calls.append(command) or completed):
            with redirect_stdout(io.StringIO()):
                bot.share_prepare(args)
        self.assertIn("/tmp/photo.png", calls[-1])
        self.assertNotIn("--media-kind", calls[-1])

    def test_reminder_dispatch_delivers_due_authorized_reminder_and_persists_result(self):
        at = (bot.datetime.now(bot.timezone.utc) - bot.timedelta(minutes=1)).isoformat()
        args = type("Args", (), {"channel": "qq", "target": "qqbot:c2c:target", "at": at,
                                 "text": "reminder", "confirm": True})()
        with redirect_stdout(io.StringIO()):
            bot.reminder_add(args)
        reminder_id = bot.reminders_read()[0]["id"]
        cfg = json.loads(self.config.read_text())
        cfg["outbound"]["proactiveMessage"] = True
        self.config.write_text(json.dumps(cfg))
        sent = []
        dispatcher = lambda channel, target, text: sent.append((channel, target, text)) or type("Result", (), {"returncode": 0})()
        output = io.StringIO()
        with redirect_stdout(output):
            bot.reminder_dispatch(type("Args", (), {"dispatcher": staticmethod(dispatcher)})())
        dispatched = json.loads(output.getvalue())
        self.assertEqual(dispatched["mode"], "delivery")
        self.assertEqual(dispatched["dueCount"], 1)
        self.assertEqual(bot.reminders_read()[0]["status"], "sent")
        self.assertEqual(sent, [("qq", "qqbot:c2c:target", "reminder")])
        self.assertEqual(bot.reminders_read()[0]["id"], reminder_id)

    def test_reminder_failure_schedules_bounded_retry_without_real_send(self):
        at = (bot.datetime.now(bot.timezone.utc) - bot.timedelta(minutes=1)).isoformat()
        args = type("Args", (), {"channel": "weixin", "target": "local-target", "at": at,
                                 "text": "retry me", "confirm": True})()
        with redirect_stdout(io.StringIO()):
            bot.reminder_add(args)
        cfg = json.loads(self.config.read_text())
        cfg["outbound"]["proactiveMessage"] = True
        self.config.write_text(json.dumps(cfg))
        dispatcher = lambda *_args: type("Result", (), {"returncode": 2})()
        with redirect_stdout(io.StringIO()):
            with self.assertRaises(RuntimeError):
                bot.reminder_dispatch(type("Args", (), {"dispatcher": staticmethod(dispatcher)})())
        reminder = bot.reminders_read()[0]
        self.assertEqual(reminder["status"], "retry_wait")
        self.assertEqual(reminder["attempts"], 1)
        self.assertIsNotNone(reminder["retryAt"])

    def test_interrupted_reminder_is_unknown_and_never_automatically_resent(self):
        bot.write_json_atomic(self.reminders, [{"id": "interrupted", "channel": "qq", "target": "target",
            "text": "maybe delivered", "at": "2020-01-01T00:00:00+00:00", "status": "dispatching",
            "authorizedAtCreation": True, "attempts": 1}])
        dispatcher = lambda *_args: self.fail("ambiguous in-flight send must not be retried")
        with redirect_stdout(io.StringIO()):
            with self.assertRaises(RuntimeError):
                bot.reminder_dispatch(type("Args", (), {"dispatcher": staticmethod(dispatcher)})())
        reminder = bot.reminders_read()[0]
        self.assertEqual(reminder["status"], "unknown")
        self.assertEqual(reminder["detail"], "interrupted_delivery_not_retried")


if __name__ == "__main__":
    unittest.main()
