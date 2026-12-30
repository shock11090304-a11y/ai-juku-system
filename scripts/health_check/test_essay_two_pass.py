#!/usr/bin/env python3
"""✏️ 案5 (2026-12-10 塾長決定): 答案 (写真も) の添削を Opus 5.5 で 2 回 (採点 → 見直し)。

固定する性質 (Anthropic は偽物・一時 SQLite):
  [1] /api/ai/call kind='essay' → 2 回呼ぶ。1 回目 Opus 5.5・effort medium・temperature なし・「AI の目安の点」「名前を書かない」の指示。
      2 回目は 1 回目の答えと見直しの指示を続けて送る。答え = 見直しの版 + 「AI の目安の点」の 1 行。本人の名前は「（名前）」。
  [2] 見直しが失敗したら 1 回目の答えを返す (止めない)。見直しが短すぎる (「直す所なし」だけ) ときも 1 回目
  [3] ライト (AI学習アプリ) の生徒: 2 回とも Opus を使わない・ライトの回数は 1 回だけ数える
  [4] env ESSAY_GRADE_TWO_PASS=0 → 従来の 1 回 (画面のモデル)。kind='chat' は 1 回のまま
  [5] 画面: app.js の添削は kind 'essay' のまま・index.html の ?v= を上げた
実行: python3 scripts/health_check/test_essay_two_pass.py   # exit 0 = PASS
"""
import io
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
FAILURES = []


def check(label, cond, detail=""):
    print(f"  {'✅' if cond else '❌'} {label}" + (f"  — {str(detail)[:300]}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(label)


PASS1 = "# ✏️ 添削結果\n## 総合評価\n- 得点: 12/20点\n## 改善点\n- 架空太郎 さんの答案は冠詞が抜けています。\n" + ("改善の説明。" * 40)
PASS2 = "# ✏️ 添削結果\n## 総合評価\n- 得点: 13/20点 (見直し済み)\n## 改善点\n- 架空 太郎さんの答案は冠詞が抜けています。\n" + ("見直した説明。" * 40)


class Fake:
    def __init__(self):
        self.sent = []
        self.fail_second = False
        self.short_second = False

    def __call__(self, req, *a, **kw):
        url = getattr(req, "full_url", "")
        if "api.anthropic.com/v1/messages" not in url:
            raise AssertionError(url)
        body = json.loads(req.data.decode("utf-8"))
        self.sent.append(body)
        second = any(m.get("role") == "assistant" for m in body.get("messages") or [])
        if second and self.fail_second:
            import urllib.error
            raise urllib.error.HTTPError(url, 500, "x", {}, io.BytesIO(b"{}"))
        text = ("直す所はありません。" if self.short_second else PASS2) if second else PASS1
        out = {"content": [{"type": "text", "text": text}], "model": body["model"], "stop_reason": "end_turn",
               "usage": {"input_tokens": 100, "output_tokens": 200}}

        class R(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False
        return R(json.dumps(out).encode())


def main():
    print("✏️ 答案の添削 (Opus 5.5・採点 → 見直し) 回帰テスト\n")
    from test_sapuri_lessons import load_main
    # 名前の読み替え・降格の順を見るテストなので「基本 Opus」(CLAUDE_DEFAULT_OPUS) は切る (基本 Opus は test_claude_default_opus.py)
    os.environ["CLAUDE_DEFAULT_OPUS"] = "0"
    mod = load_main()
    mod.ANTHROPIC_API_KEY = "test-anthropic"
    fake = Fake()
    mod.urllib.request.urlopen = fake
    import time as _time
    _time.sleep = lambda *_a, **_k: None   # 降格のリトライの待ちを飛ばす
    from fastapi.testclient import TestClient
    client = TestClient(mod.app)

    def mk(sid, tier=None):
        conn = mod.db(); c = conn.cursor()
        c.execute("INSERT INTO students (id, name, email, status, ai_disabled, feature_tier, trial_end) VALUES (?,?,?,?,?,?,?)",
                  (sid, "架空 太郎", f"t{sid}@example.org", "trial", 0, tier, "2099-01-01 00:00:00"))
        conn.commit(); conn.close()
        return {"Authorization": "Bearer " + mod._sign_session_token(sid), "Origin": "https://trillion-ai-juku.com"}
    HF = mk(9401)
    HL = mk(9402, "light")
    img = [{"role": "user", "content": [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}},
                                        {"type": "text", "text": "種類: 英作文\n詳細に添削してください。"}]}]

    def call(h, **kw):
        fake.sent.clear()
        mod._RATE_LIMIT_STORE.clear()
        body = {"system": "あなたは添削講師です。", "messages": img, "model": "claude-sonnet-4-6", "max_tokens": 3500,
                "kind": "essay", "feature": "essays", "temperature": 0.2}
        body.update(kw)
        r = client.post("/api/ai/call", json=body, headers=h)
        txt = "".join(x.get("text", "") for x in (r.json().get("content") or [])) if r.status_code == 200 else r.text
        return r, txt

    print("[1] 2 回 (採点 → 見直し)")
    r, txt = call(HF)
    s1 = fake.sent[0] if fake.sent else {}
    s2 = fake.sent[1] if len(fake.sent) > 1 else {}
    check("200・2 回呼ぶ", r.status_code == 200 and len(fake.sent) == 2, (r.status_code, len(fake.sent), r.text[:200]))
    check("1 回目: Opus 5.5・effort medium・temperature なし",
          s1.get("model") == "claude-opus-5-5" and (s1.get("output_config") or {}).get("effort") == "medium"
          and "temperature" not in s1, {k: v for k, v in s1.items() if k not in ("messages", "system")})
    sysx = json.dumps(s1.get("system"), ensure_ascii=False)
    check("1 回目: 「AI の目安の点」「名前を書かない」の指示", "AI の目安の点" in sysx and "名前" in sysx, sysx[-300:])
    m2 = s2.get("messages") or []
    check("2 回目: 1 回目の答えに続けて見直しを頼む (最後は user)", len(m2) == 3 and m2[1].get("role") == "assistant"
          and "架空太郎" in json.dumps(m2[1], ensure_ascii=False) and m2[2].get("role") == "user" and "見直" in m2[2].get("content", ""),
          [x.get("role") for x in m2])
    check("答え = 見直しの版 + AI の目安の点の 1 行", "13/20点" in txt and "AI の目安の点" in txt and "12/20点" not in txt, txt[:200])
    check("本人の名前を伏せる (「架空 太郎」「架空」「太郎」)", "架空" not in txt and "太郎" not in txt and "（名前）" in txt, txt[:300])

    print("\n[2] 見直しが駄目なら 1 回目")
    fake.fail_second = True
    r, txt = call(HF)
    check("見直しが失敗 → 1 回目の答え (200)", r.status_code == 200 and "12/20点" in txt and "AI の目安の点" in txt
          and "見直しています" not in txt, (r.status_code, txt[:200]))
    fake.fail_second = False
    fake.short_second = True
    r, txt = call(HF)
    check("見直しが短すぎる → 1 回目の答え", "12/20点" in txt and "直す所はありません" not in txt, txt[:200])
    fake.short_second = False

    print("\n[3] ライトの生徒")
    counted = []
    real_consume = mod._light_consume
    mod._light_consume = lambda sid, kind: counted.append((sid, kind))
    try:
        r, txt = call(HL)
    finally:
        mod._light_consume = real_consume
    models = [x.get("model") for x in fake.sent]
    check("ライト: Opus を使わない", r.status_code in (200, 429) and all(m and not m.startswith("claude-opus") for m in models),
          (r.status_code, models, r.text[:200]))
    if r.status_code == 200:
        check("ライト: 回数は 1 回だけ数える", len(counted) == 1, counted)

    print("\n[4] スイッチと他の kind")
    os.environ["ESSAY_GRADE_TWO_PASS"] = "0"
    r, txt = call(HF)
    check("ESSAY_GRADE_TWO_PASS=0 → 1 回・画面のモデル (Sonnet)", len(fake.sent) == 1 and fake.sent[0]["model"] == "claude-sonnet-5-5",
          [x.get("model") for x in fake.sent])
    os.environ.pop("ESSAY_GRADE_TWO_PASS", None)
    r, txt = call(HF, kind="chat", feature=None)
    check("kind='chat' は 1 回のまま", len(fake.sent) == 1, len(fake.sent))

    print("\n[5] 画面")
    app = open(os.path.join(REPO, "app.js"), encoding="utf-8").read()
    idx = open(os.path.join(REPO, "index.html"), encoding="utf-8").read()
    check("添削は kind 'essay' で送る", app.count("kind: 'essay'") >= 2)
    check("待ち時間の表示を直した", "採点のあと見直しもするので" in app)
    check("index.html の app.js?v= を上げた", (re.search(r"app\.js\?v=(\d{8})", idx) or [0, "0"])[1] >= "20261210")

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
