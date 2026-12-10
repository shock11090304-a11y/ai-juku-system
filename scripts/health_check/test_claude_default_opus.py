#!/usr/bin/env python3
"""🆕 2026-12-10 塾長「1 基本Opusにする」: Sonnet 5.5 を頼んだ呼び出しは Opus 5.5 で答える。

固定する性質 (外部通信なし・Anthropic は偽物・DB は一時 SQLite):
  [1] Sonnet (4.6 / 5.5 / 日付つき) を頼む → claude-opus-5-5 で送る。降格の順は Opus 5.5 → Sonnet 5.5 → Sonnet 4.6 → Haiku 5.5。
      Haiku (JSON の直しなど) と Opus はそのまま。
  [2] 戻すスイッチ: CLAUDE_DEFAULT_OPUS=0 → Sonnet 5.5・CLAUDE_MODERN_MODELS=0 → Sonnet 4.6 (Opus にしない)。
  [3] AI学習アプリ (ライト) の生徒は Opus にしない: student_id で分かるとき・生徒の ID を渡さない経路でも
      (入口の middleware がライトのトークンを見たら覚える = 実際の HTTP で確かめる)・なりすましでもライトの生徒は Sonnet・
      週次の Batch もライトは Sonnet。ログインなしの公開ルートも Sonnet (定期処理 = X-Cron-Secret は Opus)。
  [4] Opus が駄目なら Sonnet 5.5 で答える (_actual_model)。
  [5] 時間の枠 (_deadline_s) があるとき、基本 Opus で替えた Opus は枠の 65% までしか待たない (Sonnet 5.5 の出番を残す)。
      頼んだのが最初から Opus のときは今までどおり (枠いっぱい)。
実行: python3 scripts/health_check/test_claude_default_opus.py   # exit 0 = PASS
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
    print("🆕 基本 Opus (CLAUDE_DEFAULT_OPUS) 回帰テスト\n")
    for k in ("CLAUDE_DEFAULT_OPUS", "CLAUDE_MODERN_MODELS"):
        os.environ.pop(k, None)
    mod = load_main()
    mod.ANTHROPIC_API_KEY = "test-anthropic"
    mod.GEMINI_API_KEY = ""
    mod.OPENAI_API_KEY = ""
    sent, timeouts, fail = [], [], set()

    def fake(req, *a, timeout=None, **kw):
        if "api.anthropic.com/v1/messages" in getattr(req, "full_url", ""):
            b = json.loads(req.data.decode("utf-8"))
            sent.append(b["model"])
            timeouts.append(timeout)
            if b["model"] in fail:
                raise socket.timeout("timed out")
            return R(json.dumps({"content": [{"type": "text", "text": "ok"}], "model": b["model"],
                                 "stop_reason": "end_turn", "usage": {"input_tokens": 10, "output_tokens": 10}}).encode())
        raise AssertionError(getattr(req, "full_url", req))
    mod.urllib.request.urlopen = fake
    mod.time.sleep = lambda *_a, **_k: None
    import time as _time
    _time.sleep = lambda *_a, **_k: None

    def run(model, sid=None, **extra):
        sent.clear(); timeouts.clear()
        body = {"model": model, "max_tokens": 500, "messages": [{"role": "user", "content": "hi"}]}
        body.update(extra)
        d = mod._call_anthropic_safe(body, kind="chat", student_id=sid)
        return list(sent), d

    conn = mod.db(); c = conn.cursor()
    for sid, tier in ((9301, None), (9302, "light")):
        c.execute("INSERT INTO students (id, name, email, status, ai_disabled, feature_tier, trial_end) VALUES (?,?,?,?,?,?,?)",
                  (sid, "テスト生徒", f"o{sid}@example.org", "trial", 0, tier, "2099-01-01 00:00:00"))
    conn.commit(); conn.close()

    print("[1] Sonnet を頼む → Opus 5.5")
    for m in ("claude-sonnet-4-6", "claude-sonnet-5-5", "claude-sonnet-4-5-20250929"):
        s, _ = run(m)
        check(f"{m} → claude-opus-5-5", s == ["claude-opus-5-5"], s)
    s, _ = run("claude-sonnet-4-6", sid=9301)
    check("ふつうの生徒 (student_id あり) → claude-opus-5-5", s == ["claude-opus-5-5"], s)
    s, _ = run("claude-haiku-4-5")
    check("Haiku (JSON の直しなど) は Haiku 5.5 のまま", s == ["claude-haiku-5-5"], s)
    s, _ = run("claude-opus-4-7")
    check("Opus はそのまま Opus 5.5", s == ["claude-opus-5-5"], s)
    s, _ = run("claude-sonnet-4-6", messages=[{"role": "user", "content": "hi"}, {"role": "assistant", "content": "{"}])
    check("最後が assistant (prefill) は替えない = 旧世代の Sonnet 4.6 (Opus 4.7 に行かない)", s == ["claude-sonnet-4-6"], s)
    s, _ = run("claude-sonnet-5-5", _keep_model=True)
    check("内部キー _keep_model (添削の見直し) は替えない・API には送らない", s == ["claude-sonnet-5-5"], s)
    check("降格の順: Opus 5.5 → Sonnet 5.5 → Sonnet 4.6 → Haiku 5.5",
          mod._claude_fallback_chain("claude-opus-5-5", {"messages": [{"role": "user", "content": "x"}]})
          == ["claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-4-6", "claude-haiku-5-5"])

    print("\n[2] 戻すスイッチ")
    os.environ["CLAUDE_DEFAULT_OPUS"] = "0"
    s, _ = run("claude-sonnet-4-6", sid=9301)
    check("CLAUDE_DEFAULT_OPUS=0 → claude-sonnet-5-5", s == ["claude-sonnet-5-5"], s)
    os.environ.pop("CLAUDE_DEFAULT_OPUS")
    os.environ["CLAUDE_MODERN_MODELS"] = "0"
    s, _ = run("claude-sonnet-4-6")
    check("CLAUDE_MODERN_MODELS=0 → claude-sonnet-4-6 (Opus にしない)", s == ["claude-sonnet-4-6"], s)
    os.environ.pop("CLAUDE_MODERN_MODELS")

    print("\n[3] ライトの生徒は Opus にしない")
    s, _ = run("claude-sonnet-4-6", sid=9302)
    check("student_id がライト → claude-sonnet-5-5", s == ["claude-sonnet-5-5"], s)
    tok = mod._REQ_CALLER_LIGHT.set(True)
    s, _ = run("claude-sonnet-4-6")
    mod._REQ_CALLER_LIGHT.reset(tok)
    check("生徒の ID を渡さない経路でも、入口がライトと覚えていれば Sonnet", s == ["claude-sonnet-5-5"], s)
    # 実際の HTTP: middleware が覚えた値が、生徒の ID を渡さないルートの中まで届くか (同期ルート = スレッドの中)
    from fastapi.testclient import TestClient

    @mod.app.get("/api/zz-test-default-opus")
    def _zz_route():
        sent.clear()
        mod._call_anthropic_safe({"model": "claude-sonnet-4-6", "max_tokens": 50,
                                  "messages": [{"role": "user", "content": "hi"}]}, kind="chat")
        return {"model": sent[0] if sent else None}
    mod.app.router.routes.insert(0, mod.app.router.routes.pop())   # 「どのパスでも」の受け口より前に置く
    client = TestClient(mod.app)

    def hdr(sid, impersonation=False):
        t = mod._sign_session_token(sid, token_type="impersonation") if impersonation else mod._sign_session_token(sid)
        return {"Authorization": "Bearer " + t}
    r = client.get("/api/zz-test-default-opus", headers=hdr(9302))
    check("HTTP: ライトの生徒のトークン → ルートの中の呼び出しは Sonnet 5.5", r.status_code == 200 and r.json().get("model") == "claude-sonnet-5-5", r.text)
    r = client.get("/api/zz-test-default-opus", headers=hdr(9301))
    check("HTTP: ふつうの生徒 → Opus 5.5", r.status_code == 200 and r.json().get("model") == "claude-opus-5-5", r.text)
    r = client.get("/api/zz-test-default-opus")
    check("HTTP: ログインなし (公開ルート) → Sonnet 5.5 (誰が叩いたか分からない)", r.status_code == 200 and r.json().get("model") == "claude-sonnet-5-5", r.text)
    r = client.get("/api/zz-test-default-opus", headers={"X-Cron-Secret": "x"})
    check("HTTP: 定期処理 (X-Cron-Secret) → Opus 5.5", r.status_code == 200 and r.json().get("model") == "claude-opus-5-5", r.text)
    r = client.get("/api/zz-test-default-opus", headers=hdr(9302, impersonation=True))
    check("HTTP: 塾長がライトの生徒になりすまし → Sonnet 5.5", r.status_code == 200 and r.json().get("model") == "claude-sonnet-5-5", r.text)
    r = client.get("/api/zz-test-default-opus", headers=hdr(9301, impersonation=True))
    check("HTTP: ふつうの生徒になりすまし → Opus 5.5", r.status_code == 200 and r.json().get("model") == "claude-opus-5-5", r.text)
    check("週次の Batch (案3・案6): ライトの生徒は Sonnet 5.5・ふつうの生徒は Opus 5.5",
          mod._weekly_batch_model("claude-opus-5-5", 9302) == "claude-sonnet-5-5"
          and mod._weekly_batch_model("claude-opus-5-5", 9301) == "claude-opus-5-5")
    r = client.get("/api/zz-test-default-opus", headers=hdr(9302))
    r2 = client.get("/api/zz-test-default-opus", headers=hdr(9301))
    check("HTTP: 前の要求 (ライト) の印が次の要求に残らない", r2.json().get("model") == "claude-opus-5-5", r2.text)
    s, _ = run("claude-sonnet-4-6", sid=9302)
    check("なりすまし等で student_id だけ分かる場合もライトは Sonnet", s == ["claude-sonnet-5-5"], s)

    print("\n[4] Opus が駄目なら Sonnet 5.5")
    fail.add("claude-opus-5-5")
    s, d = run("claude-sonnet-4-6")
    check("Opus 5.5 が時間切れ → Sonnet 5.5 で答える", s and s[0] == "claude-opus-5-5" and s[-1] == "claude-sonnet-5-5"
          and d.get("_actual_model") == "claude-sonnet-5-5", (s, d.get("_actual_model")))

    print("\n[5] 時間の枠")
    s, d = run("claude-sonnet-4-6", _deadline_s=100)
    opus_to = [t for m, t in zip(s, timeouts) if m == "claude-opus-5-5"]
    check("基本 Opus: 枠 100 秒なら Opus は 65 秒まで → Sonnet 5.5 で答える",
          opus_to and max(opus_to) <= 65 and d.get("_actual_model") == "claude-sonnet-5-5", (s, timeouts, d.get("_actual_model")))
    s, d = run("claude-opus-4-7", _deadline_s=100)
    opus_to = [t for m, t in zip(s, timeouts) if m == "claude-opus-5-5"]
    check("最初から Opus を頼んだときは枠いっぱい (100 秒)", opus_to and opus_to[0] >= 98, (s, timeouts))
    fail.clear()

    print()
    if FAILURES:
        print(f"❌ FAIL {len(FAILURES)} 件")
        for f in FAILURES:
            print("   - " + f)
        return 1
    print("✅ ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
