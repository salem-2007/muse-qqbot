#!/usr/bin/env python3
"""Muse-local task, channel and status adapter for Weixin and QQ workflows."""
import argparse
import fcntl
import html
import json
import os
import subprocess
import sys
import tempfile
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CONFIG = ROOT / "config.json"
DATA = ROOT / "data"
STATE = DATA / "state.json"
REMINDERS = DATA / "reminders.json"
LOGIN_ENTRIES = DATA / "login-entries"
ALLOWED_CHANNELS = {"weixin", "qq"}
OUTBOUND_KEYS = {"share", "greeting", "autoReply", "proactiveMessage", "comment"}


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read_json(path, default):
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def write_json_atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            output.write(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def load_state():
    return read_json(STATE, {"tasks": [], "events": []})


def save_state(state):
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def load_config():
    return read_json(CONFIG, {})


def status(_args):
    cfg = load_config()
    state = load_state()
    channels = cfg.get("channels", {})
    for name, filename, command in (("weixin", "weixin_client.mjs", "weixin-status"),
                                    ("qq", "qq_client.mjs", "qq-status")):
        try:
            result = subprocess.run(
                ["node", str(ROOT / filename), command],
                check=False, capture_output=True, text=True, timeout=20,
            )
            live = json.loads(result.stdout) if result.returncode == 0 else {}
            if live.get("channel") == name and live.get("status"):
                channels.setdefault(name, {})["status"] = live["status"]
                if live.get("detail"):
                    channels[name]["detail"] = live["detail"]
                else:
                    channels[name].pop("detail", None)
        except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
            channels.setdefault(name, {})["status"] = "error"
            channels[name]["detail"] = "status_check_failed"
    for channel in channels.values():
        entry = channel.get("entryPath")
        entry_path = None
        if entry:
            entry_path = Path(entry)
            if not entry_path.is_absolute():
                entry_path = ROOT / entry_path
        channel["entryExists"] = bool(entry_path and entry_path.exists())
    print(json.dumps({
        "version": cfg.get("version", "unknown"),
        "upstream": cfg.get("upstream", {}),
        "channels": channels,
        "outbound": cfg.get("outbound", {}),
        "outboundEnforcement": "network sends require proactiveMessage=true and explicit command confirmation",
        "tasks": {"total": len(state["tasks"]), "pending": sum(t["status"] == "pending" for t in state["tasks"]),
                  "completed": sum(t["status"] == "completed" for t in state["tasks"])},
        "latestEvents": state["events"][-10:]
    }, ensure_ascii=False, indent=2))


def login_entry(args):
    if args.channel not in ALLOWED_CHANNELS:
        raise ValueError("channel must be weixin or qq")
    state = load_state()
    cfg = load_config()
    channel = cfg.setdefault("channels", {}).setdefault(args.channel, {})
    channel["status"] = "awaiting_user_setup"
    channel["entryCreatedAt"] = now()
    channel["note"] = "入口已登记；本工具不会生成可用二维码、收取凭证或连接平台。"
    LOGIN_ENTRIES.mkdir(parents=True, exist_ok=True)
    entry = LOGIN_ENTRIES / f"{args.channel}.html"
    try:
        entry_ref = str(entry.relative_to(ROOT))
    except ValueError:
        entry_ref = str(entry)
    channel["entryPath"] = entry_ref
    title = "微信扫码入口（未接入）" if args.channel == "weixin" else "QQ AppID 入口（未接入）"
    detail = (
        "本机尚未接入微信登录协议，无法生成有效二维码。请在具备安全扫码能力后由用户本人扫码。"
        if args.channel == "weixin"
        else "本机尚未接入 QQ 开放平台。AppID 安全录入入口尚未接入，且本页不收集 AppSecret。"
    )
    entry.write_text(f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>{html.escape(title)}</title>
<style>body{{font:16px/1.7 system-ui,sans-serif;max-width:680px;margin:48px auto;padding:0 20px;background:#11151c;color:#e8edf4}}section{{border:1px solid #303a49;border-radius:12px;padding:24px;background:#1b222d}}small{{color:#9aa7b8}}button{{padding:8px 14px;border:0;border-radius:6px;background:#344153;color:#9aa7b8}}</style></head>
<body><section><h1>{html.escape(title)}</h1><p>{html.escape(detail)}</p>
<p><small>状态：awaiting_user_setup · 仅入口登记，不登录账号、不发送消息、不保存密钥。</small></p>
<p><button disabled>等待安全接入</button></p></section></body></html>
""", encoding="utf-8")
    CONFIG.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    state["events"].append({"at": now(), "type": "login_entry_created", "channel": args.channel})
    save_state(state)
    print(json.dumps({"channel": args.channel, "status": channel["status"], "entryPath": channel["entryPath"],
                      "next": "用户需在未来获批的安全接入界面自行完成；当前无登录能力。"}, ensure_ascii=False, indent=2))


def create_task(args):
    if args.channel != "both" and args.channel not in ALLOWED_CHANNELS:
        raise ValueError("channel must be weixin, qq, or both")
    state = load_state()
    task = {"id": str(uuid.uuid4()), "channel": args.channel, "kind": args.kind,
            "description": args.description, "status": "pending", "createdAt": now(),
            "result": None}
    state["tasks"].append(task)
    state["events"].append({"at": now(), "type": "task_created", "taskId": task["id"]})
    save_state(state)
    print(json.dumps(task, ensure_ascii=False, indent=2))


def list_tasks(_args):
    print(json.dumps(load_state()["tasks"], ensure_ascii=False, indent=2))


def complete_task(args):
    state = load_state()
    for task in state["tasks"]:
        if task["id"] == args.task_id:
            if task["status"] != "pending":
                raise ValueError("only pending tasks can be completed")
            task["status"] = "completed"
            task["result"] = args.result
            task["completedAt"] = now()
            state["events"].append({"at": now(), "type": "task_completed", "taskId": task["id"]})
            save_state(state)
            print(json.dumps(task, ensure_ascii=False, indent=2))
            return
    raise ValueError("task not found")


def set_outbound(args):
    if args.feature not in OUTBOUND_KEYS:
        raise ValueError("unknown outbound feature")
    if args.enabled and not args.confirm:
        raise ValueError("enabling requires --confirm-user-request")
    cfg = load_config()
    cfg.setdefault("outbound", {})[args.feature] = args.enabled
    write_json_atomic(CONFIG, cfg)
    print(json.dumps({"feature": args.feature, "enabled": args.enabled,
                      "explicitSendConfirmationRequired": True,
                      "channelCredentialsRequired": True}, ensure_ascii=False))


def outbound_send(_args):
    raise PermissionError("blocked: Muse adapter has no network sender; no outbound message can be sent")


def client_command(args):
    script = "qq_client.mjs" if args.action.startswith("qq-") else "weixin_client.mjs"
    command = ["node", str(ROOT / script), args.action]
    if args.once:
        command.append("--once")
    if args.confirm:
        command.append("--confirm-user-request")
    for key, value in (("to", args.to), ("text", args.text), ("message-id", args.message_id),
                       ("quote", args.quote), ("voice-path", args.voice_path),
                       ("media-path", args.media_path), ("media-kind", args.media_kind),
                       ("feature", args.feature)):
        if value is not None:
            command.extend([f"--{key}", value])
    if args.explicit_quote:
        command.append("--explicit-quote")
    result = subprocess.run(command, check=False)
    raise SystemExit(result.returncode)


def reminders_read():
    return read_json(REMINDERS, [])


def reminder_add(args):
    if args.channel not in ALLOWED_CHANNELS:
        raise ValueError("channel must be weixin or qq")
    try:
        at = datetime.fromisoformat(args.at.replace("Z", "+00:00"))
    except ValueError as error:
        raise ValueError("--at must be an ISO-8601 timestamp with timezone") from error
    if at.tzinfo is None:
        raise ValueError("--at must include a timezone")
    reminder = {"id": str(uuid.uuid4()), "channel": args.channel, "target": args.target,
                "text": args.text, "at": at.astimezone(timezone.utc).isoformat(timespec="seconds"),
                "status": "pending", "createdAt": now(), "authorizedAtCreation": args.confirm}
    if not args.confirm:
        raise ValueError("remind add requires --confirm-user-request to authorize later delivery")
    items = reminders_read()
    items.append(reminder)
    write_json_atomic(REMINDERS, items)
    print(json.dumps(reminder, ensure_ascii=False, indent=2))


def reminder_list(_args):
    print(json.dumps(reminders_read(), ensure_ascii=False, indent=2))


def reminder_cancel(args):
    items = reminders_read()
    for item in items:
        if item["id"] == args.reminder_id:
            if item["status"] not in {"pending", "retry_wait"}:
                raise ValueError("only pending or retrying reminders can be cancelled")
            item["status"] = "cancelled"
            write_json_atomic(REMINDERS, items)
            print(json.dumps({"id": item["id"], "status": item["status"]}, ensure_ascii=False))
            return
    raise ValueError("reminder not found")


def dispatch_client(channel, target, text):
    script = "weixin_client.mjs" if channel == "weixin" else "qq_client.mjs"
    action = "weixin-send" if channel == "weixin" else "qq-send"
    return subprocess.run(["node", str(ROOT / script), action, "--to", target, "--text", text,
                           "--confirm-user-request"], check=False, capture_output=True, text=True, timeout=120)


def reminder_dispatch(args):
    current = datetime.now(timezone.utc)
    REMINDERS.parent.mkdir(parents=True, exist_ok=True)
    lock_path = REMINDERS.with_suffix(".lock")
    results = []
    had_failure = False
    with lock_path.open("a+") as lock:
        os.fchmod(lock.fileno(), 0o600)
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        items = reminders_read()
        cfg = load_config()
        for item in items:
            if item.get("status") == "dispatching":
                item.update(status="unknown", completedAt=now(), detail="interrupted_delivery_not_retried")
                results.append({"id": item["id"], "status": "unknown"})
                had_failure = True
                continue
            if item.get("status") not in {"pending", "retry_wait"} or datetime.fromisoformat(item["at"]) > current:
                continue
            due_at = datetime.fromisoformat(item["at"])
            if current - due_at > timedelta(hours=24):
                item.update(status="expired", expiredAt=now())
                results.append({"id": item["id"], "status": "expired"})
                continue
            retry_at = item.get("retryAt")
            if retry_at and datetime.fromisoformat(retry_at) > current:
                continue
            if not item.get("authorizedAtCreation") or cfg.get("outbound", {}).get("proactiveMessage") is not True:
                item.update(status="blocked", completedAt=now(), detail="outbound_blocked")
                results.append({"id": item["id"], "status": "blocked"})
                had_failure = True
                continue
            item["attempts"] = item.get("attempts", 0) + 1
            item.update(status="dispatching", lastAttemptAt=now())
            write_json_atomic(REMINDERS, items)
            try:
                outcome = args.dispatcher(item["channel"], item["target"], item["text"])
                success = outcome.returncode == 0
            except (OSError, subprocess.TimeoutExpired):
                success = False
            if success:
                item.update(status="sent", completedAt=now())
                item.pop("retryAt", None)
            elif item["attempts"] < 6 and current - due_at <= timedelta(hours=23):
                retry_at = current + timedelta(minutes=5)
                item.update(status="retry_wait", retryAt=retry_at.isoformat(timespec="seconds"))
                had_failure = True
            else:
                item.update(status="failed", completedAt=now(), detail="delivery_attempts_exhausted")
                item.pop("retryAt", None)
                had_failure = True
            results.append({"id": item["id"], "status": item["status"], "attempts": item["attempts"]})
        write_json_atomic(REMINDERS, items)
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    print(json.dumps({"mode": "delivery", "dueCount": len(results), "reminders": results}, ensure_ascii=False))
    if had_failure:
        raise RuntimeError("one or more reminder deliveries failed or were blocked")


def share_prepare(args):
    cfg = load_config()
    if not args.confirm:
        raise ValueError("share requires --confirm-user-request")
    if cfg.get("outbound", {}).get("share") is not True:
        raise PermissionError("share_blocked")
    if args.source_channel == args.target_channel:
        raise ValueError("share target must be another channel")
    if not args.target:
        raise ValueError("--to target channel recipient is required")
    if cfg.get("outbound", {}).get("proactiveMessage") is not True:
        raise PermissionError("proactiveMessage_blocked")
    source_file = DATA / "channels" / f"{args.source_channel}-messages.jsonl"
    record = None
    if source_file.exists():
        for line in source_file.read_text(encoding="utf-8").splitlines():
            try:
                candidate = json.loads(line)
            except json.JSONDecodeError:
                continue
            if candidate.get("messageId") == args.message_id:
                record = candidate
                break
    if not record:
        raise ValueError("source message not found")
    media_path = args.media_path
    media_kind = args.media_kind
    if not media_path and record.get("imagePath"):
        media_path, media_kind = record["imagePath"], "image"
    if media_path and media_kind not in {None, "image"}:
        raise ValueError("cross-channel media share currently supports images only")
    command = ["node", str(ROOT / ("weixin_client.mjs" if args.target_channel == "weixin" else "qq_client.mjs")),
               "weixin-send" if args.target_channel == "weixin" else "qq-send", "--to", args.target,
               "--feature", "share", "--confirm-user-request"]
    if record.get("text"):
        command.extend(["--text", record["text"]])
    if media_path:
        command.extend(["--media-path", media_path])
        if media_kind:
            command.extend(["--media-kind", media_kind])
    if not record.get("text") and not media_path:
        raise ValueError("source message has no shareable text or media")
    result = subprocess.run(command, check=False)
    if result.returncode:
        raise RuntimeError(f"share delivery failed with exit code {result.returncode}")
    print(json.dumps({"status": "sent", "from": args.source_channel, "to": args.target_channel,
                      "messageId": args.message_id, "mediaKind": media_kind if media_path else None}, ensure_ascii=False))


def parser():
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="command", required=True)
    sub.add_parser("status").set_defaults(run=status)
    login = sub.add_parser("login-entry")
    login.add_argument("channel", choices=sorted(ALLOWED_CHANNELS))
    login.set_defaults(run=login_entry)
    task = sub.add_parser("task-create")
    task.add_argument("--channel", choices=["weixin", "qq", "both"], required=True)
    task.add_argument("--kind", default="inspect", choices=["inspect", "draft", "status"])
    task.add_argument("--description", required=True)
    task.set_defaults(run=create_task)
    sub.add_parser("task-list").set_defaults(run=list_tasks)
    done = sub.add_parser("task-complete")
    done.add_argument("task_id")
    done.add_argument("--result", required=True)
    done.set_defaults(run=complete_task)
    outbound = sub.add_parser("outbound-set")
    outbound.add_argument("feature", choices=sorted(OUTBOUND_KEYS))
    outbound.add_argument("enabled", choices=["on", "off"])
    outbound.add_argument("--confirm-user-request", action="store_true")
    outbound.set_defaults(run=lambda a: set_outbound(argparse.Namespace(feature=a.feature, enabled=a.enabled == "on", confirm=a.confirm_user_request)))
    send = sub.add_parser("send")
    send.set_defaults(run=outbound_send)
    client = sub.add_parser("channel")
    client.add_argument("channel", choices=sorted(ALLOWED_CHANNELS))
    client.add_argument("action", choices=["weixin-login", "weixin-status", "weixin-monitor", "weixin-send",
                                            "qq-status", "qq-monitor", "qq-send", "qq-credentials"])
    client.add_argument("--once", action="store_true")
    client.add_argument("--confirm-user-request", dest="confirm", action="store_true")
    client.add_argument("--to")
    client.add_argument("--text")
    client.add_argument("--message-id")
    client.add_argument("--quote", choices=["auto", "always", "never"], default="auto")
    client.add_argument("--voice-path")
    client.add_argument("--media-path")
    client.add_argument("--media-kind", choices=["image", "video", "file", "voice"])
    client.add_argument("--feature", choices=["proactiveMessage", "share"], default="proactiveMessage")
    client.add_argument("--explicit-quote", action="store_true")
    client.set_defaults(run=client_command)
    share = sub.add_parser("share")
    share.add_argument("--source-channel", choices=sorted(ALLOWED_CHANNELS), required=True)
    share.add_argument("--target-channel", choices=sorted(ALLOWED_CHANNELS), required=True)
    share.add_argument("--message-id", required=True)
    share.add_argument("--media-path")
    share.add_argument("--media-kind", choices=["image", "video", "file", "voice"])
    share.add_argument("--to", dest="target", required=True)
    share.add_argument("--confirm-user-request", dest="confirm", action="store_true")
    share.set_defaults(run=share_prepare)
    remind = sub.add_parser("remind")
    remind_sub = remind.add_subparsers(dest="remind_command", required=True)
    add = remind_sub.add_parser("add")
    add.add_argument("--channel", choices=sorted(ALLOWED_CHANNELS), required=True)
    add.add_argument("--target", required=True)
    add.add_argument("--at", required=True)
    add.add_argument("--text", required=True)
    add.add_argument("--confirm-user-request", dest="confirm", action="store_true")
    add.set_defaults(run=reminder_add)
    remind_sub.add_parser("list").set_defaults(run=reminder_list)
    cancel = remind_sub.add_parser("cancel")
    cancel.add_argument("reminder_id")
    cancel.set_defaults(run=reminder_cancel)
    dispatch = remind_sub.add_parser("dispatch")
    dispatch.set_defaults(run=reminder_dispatch, dispatcher=dispatch_client)
    return ap


if __name__ == "__main__":
    try:
        arguments = parser().parse_args()
        arguments.run(arguments)
    except (ValueError, PermissionError, RuntimeError) as error:
        print(f"ERROR: {error}", file=sys.stderr)
        raise SystemExit(2)
    except SystemExit as error:
        raise error
