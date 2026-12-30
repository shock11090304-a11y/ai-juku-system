#!/usr/bin/env python3
"""⏱ 2026-12-30: カリキュラム生成が 5 分 (Railway の上限) で切れて届かなかった事故の回帰テスト。

固定する性質 (外部通信なし・Anthropic は偽物・DB は一時 SQLite):
  [1] kind=curriculum は effort=low・本文 9000 以上の枠で送り、内部キー (_ で始まる) を API に送らない。
  [2] 最初の Opus が返らなくても枠の 65% で切り、Sonnet 5.5 が答える。
  [3] どれも返らないとき、待ち時間の合計が 200 秒を超えない (+ Gemini 45 秒 × 最大 2 回 < 300 秒)。
  [4] diagnostic / problems にも上限 (200 秒) が付く。effort は変えない。chat は今までどおり。
  [5] 空の返事の記録に stop_reason と出力の量が残る。
実行: python3 scripts/health_check/test_curriculum_timeout.py   # exit 0 = PASS
"""
import io
import json
import os
import socket
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from test_sapuri_lessons import load_main  # noqa: E402

FAILURES = []


def check(label, cond, detail=""):
    print(f"  {'✅' if cond else '❌'} {label}" + (f"  — {str(detail)[:300]}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(label)


class R(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def main():
    for k in ("CLAUDE_DEFAULT_OPUS", "CLAUDE_MODERN_MODELS", "CLAUDE_DEFAULT_EFFORT"):
        os.environ.pop(k, None)
    mod = load_main()
    mod.ANTHROPIC_API_KEY, mod.GEMINI_API_KEY, mod.OPENAI_API_KEY = "test", "", ""
    import time as _time
    clock = {"t": 1_800_000_000.0}
    _time.time = lambda: clock["t"]
    _time.sleep = lambda s=0, *_a: clock.__setitem__("t", clock["t"] + s)
    sent, hang, empty, events = [], set(), set(), []

    def fake(req, *a, timeout=None, **kw):
        assert "api.anthropic.com/v1/messages" in req.full_url, req.full_url
        b = json.loads(req.data.decode())
        sent.append(b)
        if b["model"] in hang:
            clock["t"] += timeout
            raise socket.timeout("timed out")
        clock["t"] += 60
        txt = [] if b["model"] in empty else [{"type": "text", "text": "ok"}]
        return R(json.dumps({"content": [{"type": "thinking", "thinking": ""}] + txt, "model": b["model"],
                             "stop_reason": "end_turn" if txt else "max_tokens",
                             "usage": {"input_tokens": 10, "output_tokens": 777}}).encode())
    mod.urllib.request.urlopen = fake
    mod._origin_allowed = lambda r: True
    mod._get_current_student = lambda a: {"id": 1, "status": "paid"}
    mod._check_ai_budget = lambda sid: None
    mod._check_quota = lambda *a: None
    mod._increment_usage = lambda *a: None
    mod._student_tier = lambda sid: "full"
    mod._is_impersonation_auth = lambda a: False
    mod._record_ai_call_failure = lambda *a, **k: None
    mod._record_ai_critical_event = lambda n, p: events.append((n, p)) or True

    def call(kind, **kw):
        sent.clear(); events.clear()
        t0 = clock["t"]
        p = mod.AIProxyRequest(**dict(dict(system="s", messages=[{"role": "user", "content": "hi"}], model="claude-opus-4-7",
                                           max_tokens=6000, thinking=True, thinking_budget=5000, kind=kind, student_id=1), **kw))
        try:
            d = mod.ai_proxy(p, None, authorization="Bearer x")
        except mod.HTTPException as e:
            d = {"status": e.status_code}
        return d, clock["t"] - t0

    d, _ = call("curriculum")
    b = sent[0]
    check("[1] Opus 5.5・effort=low・枠 9000 以上", b["model"] == "claude-opus-5-5" and b["output_config"]["effort"] == "low"
          and b["max_tokens"] >= 9000, b)
    check("[1] 内部キーを送らない", not [k for k in b if k.startswith("_")], list(b))
    hang.add("claude-opus-5-5")
    d, el = call("curriculum")
    check("[2] Opus が返らない → Sonnet 5.5 が 200 秒以内に答える", d.get("_actual_model") == "claude-sonnet-5-5" and el <= 200, (d, el))
    hang.update({"claude-sonnet-5-5", "claude-sonnet-4-6", "claude-haiku-5-5"})
    d, el = call("curriculum")
    check("[3] 全滅でも 200 秒ほどで 503", d.get("status") == 503 and el <= 203, (d, el))
    for k in ("diagnostic", "problems"):
        d, el = call(k)
        check(f"[4] {k}: 全滅でも 200 秒ほどで返る・effort はそのまま", d.get("status") == 503 and el <= 203
              and sent[0]["output_config"]["effort"] == "high", (d, el))
    used = []
    mod.OPENAI_API_KEY = "test"
    mod._call_openai = lambda *a, **k: used.append(1) or {"content": [{"type": "text", "text": "x"}]}
    d, _ = call("curriculum")
    check("[3] 枠を使い切ったあとは OpenAI を待たない", d.get("status") == 503 and not used, (d, used))
    mod.OPENAI_API_KEY = ""
    hang.clear()
    d, _ = call("chat", thinking=False)
    check("[4] chat は枠を変えない", sent[0]["max_tokens"] == 8000, sent[0]["max_tokens"])
    empty.add("claude-opus-5-5")
    d, _ = call("curriculum")
    ev = dict(events).get("ai_modern_empty") or {}
    check("[5] 空の返事に stop_reason と量が残り、次のモデルが答える", ev.get("stop_reason") == "max_tokens" and ev.get("output_tokens") == 777
          and ev.get("max_tokens") and d.get("_actual_model") == "claude-sonnet-5-5", ev)
    print("\nALL PASS" if not FAILURES else f"\n❌ {len(FAILURES)} 件")
    sys.exit(1 if FAILURES else 0)


if __name__ == "__main__":
    main()
