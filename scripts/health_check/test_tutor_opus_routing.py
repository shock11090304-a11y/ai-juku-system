#!/usr/bin/env python3
"""🧮 案4 (2026-12-10 塾長決定): AI チューターの写真・数学だけ Opus 5.5 (考える深さ medium)・ふつうの会話は Sonnet のまま。

固定する性質:
  [1] app.js: MODEL_MAP.vision は Opus・thinking あり (budget 2000 = medium)。chat は Sonnet のまま
  [2] app.js: _ajLooksMath (JS エンジンで実際に動かす) — 数式・数学の用語は true、英語・進路相談・「二次試験」・「単語数100」は false
  [3] app.js: 文字の質問は _ajLooksMath のときだけ Opus を渡す・写真/PDF は kind 'vision'・答えの最後に「途中の式を自分でも確かめよう」
  [4] サーバ (/api/ai/call を実際に呼ぶ・Anthropic は偽物): 写真 (Opus 4.7 + thinking 2000) → claude-opus-5-5・effort medium・
      temperature なし / 数学の会話も同じ / ふつうの会話 (Sonnet・thinking なし) → 基本 Opus で claude-opus-5-5・effort low (CLAUDE_DEFAULT_OPUS=0 で Sonnet・ライトは Sonnet) /
      ライトの生徒の写真 → Opus を使わない
実行: python3 scripts/health_check/test_tutor_opus_routing.py   # exit 0 = PASS
"""
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
FAILURES = []


def check(label, cond, detail=""):
    print(f"  {'✅' if cond else '❌'} {label}" + (f"  — {str(detail)[:300]}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(label)


def run_js(src):
    out = "var __s = 'RESULT ' + JSON.stringify(__o);\nif (typeof console !== 'undefined' && console.log) console.log(__s); else if (typeof print === 'function') print(__s);\n__s;"
    f = tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8")
    f.write(src + "\n" + out)
    f.close()
    for cmd in (["node", f.name], ["osascript", "-l", "JavaScript", f.name],
                ["/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc", f.name]):
        if not shutil.which(cmd[0]) and not os.path.exists(cmd[0]):
            continue
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        for line in (r.stdout + "\n" + r.stderr).splitlines():
            if line.startswith("RESULT "):
                return json.loads(line[7:]), cmd[0]
    return None, None


def main():
    print("🧮 AI チューター: 写真・数学だけ Opus 5.5 回帰テスト\n")
    app = open(os.path.join(REPO, "app.js"), encoding="utf-8").read()

    print("[1] MODEL_MAP")
    vis = re.search(r"^\s*vision:\s*\{([^}]*)\}", app, re.M)
    chat = re.search(r"^\s*chat:\s*\{([^}]*)\}", app, re.M)
    check("vision は Opus・thinking あり・budget 2000", vis and "MODEL_PREMIUM" in vis.group(1)
          and "thinking: true" in vis.group(1) and "budget: 2000" in vis.group(1), vis and vis.group(1))
    check("chat は Sonnet のまま (thinking なし)", chat and "MODEL_STANDARD" in chat.group(1) and "thinking: false" in chat.group(1),
          chat and chat.group(1))

    print("\n[2] _ajLooksMath (JS エンジンで実行)")
    m1 = re.search(r"const _AJ_MATH_WORDS = .*?;\n", app)
    m2 = re.search(r"function _ajLooksMath\(text\) \{.*?\n\}\n", app, re.S)
    check("関数を切り出せた", bool(m1 and m2))
    yes = ["二次関数 y=x^2-4x+3 の最小値を求めたい", "この積分のやり方がわかりません", "\\(\\frac{1}{2}\\) の意味",
           "sin30° はいくつ？", "確率の問題です。サイコロを2回", "x=3 のとき 2x+1 は？", "√2 の近似値", "数IA の範囲で証明せよ",
           "ベクトルの内積", "log2 8 を計算"]
    no = ["関係代名詞 which と that の違いは？", "二次試験の対策を教えて", "単語数100の英作文を添削して",
          "滑り止めの大学はどこがいい？", "古文の助動詞「けり」", "明日のテストが不安です", "rain の意味は？", "東大の英語の勉強法",
          "blog の書き方を英語で", "login できません", "化学の mol の考え方"]
    res, eng = (None, None)
    if m1 and m2:
        cases = json.dumps(yes + no, ensure_ascii=False)
        res, eng = run_js(m1.group(0) + m2.group(0) + f"var __c = {cases}; var __o = __c.map(function (t) {{ return _ajLooksMath(t); }});")
    check("JS の実行環境がある (node / osascript / jsc)", res is not None, eng)
    if res is not None:
        for t, r in zip(yes + no, res):
            want = t in yes
            check(f"{'数学' if want else 'ちがう'}: {t}", r is want, r)

    syn, _e = run_js("var __src = " + json.dumps(app) + "; var __o; try { new Function(__src); __o = 'ok'; } catch (e) { __o = String(e); }")
    check("app.js 全体が JS として読める", syn == "ok", syn)

    print("\n[3] 送り方")
    check("文字の質問は _ajLooksMath のときだけ Opus を渡す",
          "const _mathOpts = _ajLooksMath(text) ? { model: MODEL_PREMIUM, thinking: true, thinkingBudget: 2000 } : {};" in app
          and "kind: 'chat', maxTokens: 4000, ..._mathOpts }" in app)
    check("写真/PDF は kind 'vision'", "kind: 'vision',  // Use Sonnet" in app or re.search(r"kind: 'vision',", app) is not None)
    check("答えの最後に「途中の式を自分でも確かめよう」と添える指示", "途中の式を自分でも確かめよう" in app)
    idx = open(os.path.join(REPO, "index.html"), encoding="utf-8").read()
    check("index.html の app.js?v= を上げた", (re.search(r"app\.js\?v=(\d{8})", idx) or [0, "0"])[1] >= "20261210", re.findall(r"app\.js\?v=[^\"']+", idx))

    print("\n[4] サーバ (/api/ai/call・Anthropic は偽物)")
    from test_sapuri_lessons import load_main
    mod = load_main()
    mod.ANTHROPIC_API_KEY = "test-anthropic"
    sent = []

    class R(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def fake(req, *a, **kw):
        if "api.anthropic.com/v1/messages" in getattr(req, "full_url", ""):
            sent.append(json.loads(req.data.decode("utf-8")))
            return R(json.dumps({"content": [{"type": "text", "text": "ok"}], "model": sent[-1]["model"],
                                 "stop_reason": "end_turn", "usage": {"input_tokens": 10, "output_tokens": 10}}).encode())
        raise AssertionError(getattr(req, "full_url", req))
    mod.urllib.request.urlopen = fake
    from fastapi.testclient import TestClient
    client = TestClient(mod.app)

    def mk(sid, tier=None):
        conn = mod.db(); c = conn.cursor()
        c.execute("INSERT INTO students (id, name, email, status, ai_disabled, feature_tier, trial_end) VALUES (?,?,?,?,?,?,?)",
                  (sid, "テスト生徒", f"t{sid}@example.org", "trial", 0, tier, "2099-01-01 00:00:00"))
        conn.commit(); conn.close()
        return {"Authorization": "Bearer " + mod._sign_session_token(sid), "Origin": "https://trillion-ai-juku.com"}
    HF = mk(9201)
    HL = mk(9202, "light")
    img = [{"role": "user", "content": [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}},
                                        {"type": "text", "text": "この問題を解説して"}]}]

    def call(h, **kw):
        sent.clear()
        mod._RATE_LIMIT_STORE.clear()
        body = {"system": "s", "messages": [{"role": "user", "content": "hi"}], "max_tokens": 2000}
        body.update(kw)
        r = client.post("/api/ai/call", json=body, headers=h)
        return r, (sent[0] if sent else {})

    r, b = call(HF, kind="vision", model="claude-opus-4-7", thinking=True, thinking_budget=2000, messages=img)
    check("写真: claude-opus-5-5・effort medium・temperature / thinking を送らない",
          r.status_code == 200 and b.get("model") == "claude-opus-5-5" and (b.get("output_config") or {}).get("effort") == "medium"
          and "temperature" not in b and "thinking" not in b, (r.status_code, {k: v for k, v in b.items() if k != "messages"}))
    r, b = call(HF, kind="chat", model="claude-opus-4-7", thinking=True, thinking_budget=2000)
    check("数学の会話: claude-opus-5-5・effort medium", r.status_code == 200 and b.get("model") == "claude-opus-5-5"
          and (b.get("output_config") or {}).get("effort") == "medium", b)
    r, b = call(HF, kind="chat", model="claude-sonnet-4-6", thinking=False)
    check("ふつうの会話: 基本 Opus (2026-12-10 塾長「基本Opusにする」) = claude-opus-5-5・effort low",
          r.status_code == 200 and b.get("model") == "claude-opus-5-5" and (b.get("output_config") or {}).get("effort") == "low", b)
    os.environ["CLAUDE_DEFAULT_OPUS"] = "0"
    r, b = call(HF, kind="chat", model="claude-sonnet-4-6", thinking=False)
    check("CLAUDE_DEFAULT_OPUS=0 → ふつうの会話は claude-sonnet-5-5 に戻る", r.status_code == 200 and b.get("model") == "claude-sonnet-5-5", b)
    os.environ.pop("CLAUDE_DEFAULT_OPUS", None)
    r, b = call(HL, kind="chat", model="claude-sonnet-4-6", thinking=False)
    check("ライトの生徒のふつうの会話は Sonnet のまま (基本 Opus にしない)", r.status_code == 200 and b.get("model") == "claude-sonnet-5-5",
          (r.status_code, b.get("model"), r.text[:200]))
    r, b = call(HL, kind="vision", model="claude-opus-4-7", thinking=True, thinking_budget=2000, messages=img)
    check("ライトの生徒の写真は Opus を使わない", r.status_code == 200 and b.get("model") and not b["model"].startswith("claude-opus"),
          (r.status_code, b.get("model"), r.text[:200]))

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
