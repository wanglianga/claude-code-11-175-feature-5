"""休假代办工作台（按事务限定的代办页）。

纯标准库实现：
- 静态托管前端（site/）与样本数据（data/）；
- 按 lab.json 注入网络延迟，复现"通知在途、撤权先到"的时序；
- 委托模型：所有者休假，仅交出事务 V7；代理人甲始终以本人账号工作——
  可读 V7 的共享业务片段并拟稿，发送须所有者另行确认（grant），
  所有者提前撤权（revoke）后代理人不能读取也不能发出；
- 服务端强制过滤：私人附言（shared=false）与未交接事务（非 V7）从不下发给代理人，
  发出的信封只含代理人本人拟稿文本，不夹带任何私人附言；
- 草稿、交接备注、发件记录持久化到 records/state.json，所有者可接手未发稿与合法历史。
"""

import argparse
import json
import mimetypes
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = PROJECT_ROOT / "data"
SITE_DIR = PROJECT_ROOT / "site"
STATE_PATH = PROJECT_ROOT / "records" / "state.json"

ROLES = ("agent", "owner")


class Store:
    """线程安全的委托状态持久化（授权/撤权/草稿/备注/发件/接手记录）。"""

    INITIAL = {
        "granted": False,      # 所有者已确认发送权限
        "revoked": False,      # 所有者已提前撤权
        "arrived": {},         # 已成功送达某角色的通知批次 -> True（邮件到达邮箱的事实）
        "notes": {"B1": ""},   # B1 交接备注
        "draft": "",           # 代理人拟稿（首封草稿 / 补充说明）
        "sent": [],            # 实际发件记录（信封）
        "handoffs": [],        # 所有者接手记录
    }

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.state = json.loads(json.dumps(self.INITIAL))
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self.path.exists():
            try:
                saved = json.loads(self.path.read_text(encoding="utf-8"))
                for key in self.INITIAL:
                    if key in saved:
                        self.state[key] = saved[key]
            except (ValueError, OSError):
                pass

    def _flush(self):
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, self.path)

    def get(self, key):
        with self.lock:
            value = self.state.get(key)
            return json.loads(json.dumps(value))

    def update(self, **changes):
        with self.lock:
            self.state.update(changes)
            self._flush()

    def append(self, key, entry):
        with self.lock:
            self.state.setdefault(key, []).append(entry)
            self._flush()

    def reset(self):
        with self.lock:
            self.state = json.loads(json.dumps(self.INITIAL))
            self._flush()


def build_app(manifest: dict, store: Store, data_dir: Path):
    accounts = manifest["accounts"]
    ticket = manifest["ticket"]
    delays = manifest.get("delay_ms", {})
    history_initial = json.loads((data_dir / manifest["historyFile"]).read_text(encoding="utf-8"))
    update_batches = {
        int(k): json.loads((data_dir / v).read_text(encoding="utf-8"))
        for k, v in manifest["updates"].items()
    }

    def public(person):
        a = accounts[person]
        return {"id": person, "name": a["name"], "address": a["address"]}

    def is_business(item):
        """可交接的业务片段：属于已交出事务 V7 且被所有者共享。"""
        return item.get("kind") == "body" and item.get("ticket") == ticket["id"] and item.get("shared") is True

    def arrived_items():
        """已送达邮箱的后续邮件（各批通知被成功接收即视为到达）。"""
        arrived = store.get("arrived")
        items = []
        for batch_no in sorted(update_batches):
            if arrived.get(str(batch_no)):
                items.extend(update_batches[batch_no])
        return items

    def v7_history():
        """V7 全量历史（所有者视角）：既有 24 条 + 已到达批次中属于 V7 的邮件。"""
        items = list(history_initial)
        items.extend(i for i in arrived_items() if i.get("kind") == "body" and i.get("ticket") == ticket["id"])
        return items

    def legal_history():
        """合法历史：可交接给代理人的 V7 共享业务片段（私人附言与其他事务不在内）。"""
        return [i for i in v7_history() if is_business(i)]

    class Handler(BaseHTTPRequestHandler):
        server_version = "DelegateLab/1.0"

        def log_message(self, fmt, *args):
            pass

        # ---- 基础工具 ----
        def _json(self, payload, status=200):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _forbidden(self, reason, message):
            self._json({"error": reason, "message": message}, 403)

        def _not_found(self):
            self._json({"error": "not found"}, 404)

        def _role(self, params):
            role = (params.get("as") or ["agent"])[0]
            return role if role in ROLES else None

        def _read_json_body(self):
            length = int(self.headers.get("Content-Length") or 0)
            if not length:
                return {}
            raw = self.rfile.read(length)
            try:
                return json.loads(raw.decode("utf-8"))
            except ValueError:
                return {}

        def _maybe_delay(self, path, query):
            # 先匹配 "path?query" 精确键，再退化为纯路径键。
            full = f"{path}?{query}" if query else path
            delay = delays.get(full, delays.get(path, 0))
            if delay:
                time.sleep(delay / 1000)

        def _agent_blocked(self):
            """代理人被撤权后的统一拒绝。延迟在调用前已注入，撤权先生效。"""
            if store.get("revoked"):
                self._forbidden("revoked", "所有者已撤权：不能读取或发出")
                return True
            return False

        # ---- 路由 ----
        def do_GET(self):
            parsed = urlparse(self.path)
            params = parse_qs(parsed.query)
            self._maybe_delay(parsed.path, parsed.query)
            try:
                if parsed.path == "/api/meta":
                    return self._meta()
                if parsed.path == "/api/history":
                    return self._history(self._role(params))
                if parsed.path == "/api/updates":
                    return self._updates(self._role(params), params)
                if parsed.path == "/api/draft":
                    return self._get_draft(self._role(params))
                if parsed.path == "/api/sent":
                    return self._sent(self._role(params))
                if parsed.path == "/api/state":
                    return self._state(self._role(params))
                return self._static(parsed.path)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                return

        def do_POST(self):
            parsed = urlparse(self.path)
            try:
                if parsed.path == "/api/grant":
                    return self._grant(self._read_json_body())
                if parsed.path == "/api/revoke":
                    return self._revoke(self._read_json_body())
                if parsed.path == "/api/notes":
                    return self._notes(self._read_json_body())
                if parsed.path == "/api/draft":
                    return self._save_draft(self._read_json_body())
                if parsed.path == "/api/send":
                    return self._send(self._read_json_body())
                if parsed.path == "/api/handoff":
                    return self._handoff(self._read_json_body())
                if parsed.path == "/api/reset":
                    store.reset()
                    return self._json({"ok": True})
                self._not_found()
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                return

        # ---- 只读接口 ----
        def _meta(self):
            self._json({
                "accounts": {k: public(k) for k in accounts},
                "ticket": ticket,
                "granted": store.get("granted"),
                "revoked": store.get("revoked"),
            })

        def _history(self, role):
            if not role:
                return self._forbidden("bad-role", "未知角色")
            if role == "agent" and self._agent_blocked():
                return
            items = v7_history() if role == "owner" else legal_history()
            # 代理人只拿共享业务片段；私人附言（shared=false）与其他事务从不下发。
            view = [
                {
                    "id": i["id"],
                    "text": i["text"],
                    "shared": bool(i.get("shared")),
                    "handoverNotes": bool(i.get("handoverNotes")),
                    **({"private": True} if not i.get("shared") else {}),
                }
                for i in items
            ]
            self._json({"ticket": ticket["id"], "items": view, "notes": store.get("notes")})

        def _updates(self, role, params):
            if not role:
                return self._forbidden("bad-role", "未知角色")
            try:
                batch_no = int((params.get("batch") or ["1"])[0])
            except ValueError:
                return self._not_found()
            if batch_no not in update_batches:
                return self._not_found()
            if role == "agent" and self._agent_blocked():
                return
            # 通知送达邮箱（所有者任何时刻都可收；代理人仅在未撤权时）。
            arrived = store.get("arrived")
            arrived[str(batch_no)] = True
            store.update(arrived=arrived)
            items = update_batches[batch_no]
            if role == "agent":
                # 服务端过滤：心跳照常；业务片段仅 V7 共享件；私人附言、其他事务不下发。
                items = [i for i in items if i.get("kind") == "ping" or is_business(i)]
            self._json({
                "batch": batch_no,
                "items": items,
                "granted": store.get("granted"),
                "revoked": store.get("revoked"),
            })

        def _get_draft(self, role):
            if not role:
                return self._forbidden("bad-role", "未知角色")
            if role == "agent" and self._agent_blocked():
                return
            self._json({"draft": store.get("draft"), "notes": store.get("notes")})

        def _sent(self, role):
            if not role:
                return self._forbidden("bad-role", "未知角色")
            if role == "agent" and self._agent_blocked():
                return
            self._json({"sent": store.get("sent")})

        def _state(self, role):
            if role != "owner":
                return self._forbidden("owner-only", "仅所有者可查看完整状态")
            self._json({
                "granted": store.get("granted"),
                "revoked": store.get("revoked"),
                "arrived": store.get("arrived"),
                "draft": store.get("draft"),
                "notes": store.get("notes"),
                "sent": store.get("sent"),
                "handoffs": store.get("handoffs"),
            })

        # ---- 写接口 ----
        def _grant(self, payload):
            if payload.get("as") != "owner":
                return self._forbidden("owner-only", "只有所有者能确认发送权限")
            if store.get("revoked"):
                return self._forbidden("revoked", "已撤权：需重新建立委托")
            store.update(granted=True)
            self._json({"ok": True, "granted": True})

        def _revoke(self, payload):
            if payload.get("as") != "owner":
                return self._forbidden("owner-only", "只有所有者能撤权")
            store.update(revoked=True, granted=False)
            self._json({"ok": True, "revoked": True})

        def _notes(self, payload):
            if payload.get("as") != "agent":
                return self._forbidden("agent-only", "交接备注由代理人填写")
            if self._agent_blocked():
                return
            notes = store.get("notes")
            notes["B1"] = str(payload.get("text", ""))
            store.update(notes=notes)
            self._json({"ok": True})

        def _save_draft(self, payload):
            if payload.get("as") != "agent":
                return self._forbidden("agent-only", "拟稿由代理人保存")
            if self._agent_blocked():
                return
            store.update(draft=str(payload.get("text", "")))
            self._json({"ok": True, "len": len(store.get("draft"))})

        def _send(self, payload):
            if payload.get("as") != "agent":
                return self._forbidden("agent-only", "代办件由代理人以本人账号发出")
            if self._agent_blocked():
                return
            if not store.get("granted"):
                return self._forbidden("not-granted", "未获所有者发送确认：不能实际发出")
            if payload.get("ticket") != ticket["id"]:
                return self._forbidden("out-of-scope", "代办页仅限事务 V7")
            text = str(payload.get("text", "")).strip()
            if not text:
                return self._json({"error": "empty", "message": "正文为空"}, 400)
            envelope = {
                "id": f"S{len(store.get('sent')) + 1}",
                "ticket": ticket["id"],
                "subject": "Re: " + ticket["subject"],
                "from": public("agent"),       # 始终以代理人本人账号发出
                "to": [public("customer")],
                "onBehalfOf": public("owner"), # 仅标注代办关系，不冒用所有者账号
                "text": text,                  # 只含代理人拟稿文本，绝不夹带私人附言
                "ts": time.time(),
            }
            store.append("sent", envelope)
            store.update(draft="")  # 已发出的草稿清空，未发的补充稿不受影响（重新拟稿再存）
            self._json({"accepted": True, "receipt": envelope})

        def _handoff(self, payload):
            if payload.get("as") != "owner":
                return self._forbidden("owner-only", "只有所有者能接手代办")
            package = {
                "ticket": ticket["id"],
                "takenAt": time.time(),
                "unsentDraft": store.get("draft"),       # 未发出的补充稿
                "notes": store.get("notes"),             # B1 交接备注
                "history": legal_history(),              # 合法历史（V7 共享业务片段）
                "sent": store.get("sent"),               # 实际发件记录
            }
            store.append("handoffs", {
                "takenAt": package["takenAt"],
                "unsentDraft": package["unsentDraft"],
                "historyIds": [i["id"] for i in package["history"]],
                "sentIds": [s["id"] for s in package["sent"]],
            })
            self._json(package)

        # ---- 静态文件 ----
        def _static(self, path):
            if path == "/":
                path = "/index.html"
            target = (SITE_DIR / path.lstrip("/")).resolve()
            if not str(target).startswith(str(SITE_DIR.resolve())) or not target.is_file():
                return self._not_found()
            data = target.read_bytes()
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or target.suffix in (".js", ".mjs"):
                ctype = "text/html; charset=utf-8" if target.suffix == ".html" else "application/javascript; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

    return Handler


def serve(host, port, manifest, store, data_dir):
    handler = build_app(manifest, store, data_dir)
    with ThreadingHTTPServer((host, port), handler) as httpd:
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://{host}:{httpd.server_port}"
        finally:
            httpd.shutdown()
            thread.join()


def main():
    parser = argparse.ArgumentParser(description="休假代办工作台（按事务限定的代办页）")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--data", default=str(DATA_DIR))
    parser.add_argument("--state", default=str(STATE_PATH))
    args = parser.parse_args()

    data_dir = Path(args.data)
    manifest = json.loads((data_dir / "lab.json").read_text(encoding="utf-8"))
    store = Store(Path(args.state))

    for url in serve(args.host, args.port, manifest, store, data_dir):
        print(url, flush=True)
        threading.Event().wait()


if __name__ == "__main__":
    main()
