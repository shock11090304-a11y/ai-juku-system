#!/usr/bin/env python3
"""🆕 Claude 新世代 (Opus 5.5 / Sonnet 5.5 / Haiku 5.5) への入れかえ (2026-12-10 塾長決定「案1」) の回帰テスト。

固定する性質 (外部通信なし・Anthropic への送信は urlopen を差し替えて中身を見る・DB は一時 SQLite):
  [1] 旧い名前は入口で新世代に読み替える (日付つき・light の Sonnet 4.6 も)。新世代・知らない名前はそのまま。
      env CLAUDE_MODERN_MODELS=0 で従来どおり (頼んだ名前 → Sonnet 4.6 → Haiku 4.5)。
  [2] 新世代に送る body: temperature / top_p / top_k / thinking を送らない・output_config.effort を付ける
      (呼び出し側の指定 > 旧 budget_tokens の読み替え > kind の既定 > medium)・max_tokens に考える分を足す (上限 32000)。
      内部キー (_timeout_s / _timeout_cap_s / _effort) は送らない。
  [3] 応答の thinking ブロックは外して返す (呼び出し側は content[0]["text"] を読む)。
  [4] refusal (HTTP 200) と「本文が空」は次のモデルへ降格。降格の順は 頼んだモデル → Sonnet 5.5 → Sonnet 4.6 → Haiku 5.5。
  [5] 最後が assistant の prefill は旧世代だけに送る (新世代は 400)。
  [6] 価格表: 新世代の単価・キャッシュ読込の単価で cost_usd を計算する (CEO の残量予測が使う)。
  [7] 体験の引き止めメールの存在しないモデル名 (claude-sonnet-4-6-20251022) が消えている。

実行:
    python3 scripts/health_check/test_claude_modern_models.py
    # exit 0 = PASS / 1 = FAIL
"""
import io
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
from test_sapuri_lessons import load_main  # noqa: E402

FAILURES = []


def check(label, cond, detail=""):
    print(f"  {'✅' if cond else '❌'} {label}" + (f"  — {str(detail)[:300]}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(label)


class FakeResp:
    def __init__(self, obj):
        self._b = json.dumps(obj).encode()

    def read(self):
        return self._b

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeAnthropic:
    """model ごとに返す応答を決められる urlopen の代わり。送られた body を全部残す。"""

    def __init__(self):
        self.sent = []
        self.by_model = {}

    def __call__(self, req, timeout=None):
        body = json.loads(req.data.decode())
        self.sent.append(body)
        kind = self.by_model.get(body["model"], "ok")
        if kind == "refusal":
            return FakeResp({"content": [], "stop_reason": "refusal", "stop_details": {"category": "cyber"},
                             "usage": {"input_tokens": 10, "output_tokens": 0}})
        if kind == "broken":
            return FakeResp({"content": [{"type": "text", "text": '{"a": "壊れた"引用", "b": [1,2,]}'}],
                             "stop_reason": "end_turn", "usage": {"input_tokens": 10, "output_tokens": 50}})
        if kind == "fixed":
            return FakeResp({"content": [{"type": "text", "text": '{"a": "壊れた\\"引用", "b": [1, 2]}'}],
                             "stop_reason": "end_turn", "usage": {"input_tokens": 10, "output_tokens": 50}})
        if kind == "empty":
            return FakeResp({"content": [{"type": "thinking", "thinking": ""}], "stop_reason": "max_tokens",
                             "usage": {"input_tokens": 10, "output_tokens": 50}})
        return FakeResp({"content": [{"type": "thinking", "thinking": "", "signature": "x"},
                                     {"type": "text", "text": '{"ok": true}'}],
                         "stop_reason": "end_turn", "usage": {"input_tokens": 1000, "output_tokens": 500}})


def main():
    print("🆕 Claude 新世代への入れかえ 回帰テスト\n")
    # 名前の読み替え・降格の順を見るテストなので「基本 Opus」(CLAUDE_DEFAULT_OPUS) は切る (基本 Opus は test_claude_default_opus.py)
    os.environ["CLAUDE_DEFAULT_OPUS"] = "0"
    mod = load_main()
    mod.ANTHROPIC_API_KEY = "test-anthropic"
    mod.GEMINI_API_KEY = ""
    mod.OPENAI_API_KEY = ""
    fake = FakeAnthropic()
    mod.urllib.request.urlopen = fake

    print("[1] 名前の読み替え")
    os.environ.pop("CLAUDE_MODERN_MODELS", None)
    for old, new in [("claude-sonnet-4-6", "claude-sonnet-5-5"), ("claude-opus-4-7", "claude-opus-5-5"),
                     ("claude-haiku-4-5", "claude-haiku-5-5"), ("claude-haiku-4-5-20251001", "claude-haiku-5-5"),
                     ("claude-sonnet-4-6-20251022", "claude-sonnet-5-5"), ("claude-opus-4-8", "claude-opus-5-5"),
                     ("claude-sonnet-5-5", "claude-sonnet-5-5"), ("claude-opus-5-5", "claude-opus-5-5"),
                     ("claude-max-plan", "claude-max-plan"), ("gemini-2.5-flash", "gemini-2.5-flash")]:
        check(f"{old} → {new}", mod._claude_modern_model(old) == new, mod._claude_modern_model(old))
    check("light の Sonnet 4.6 も読み替える (LIGHT_AI_MODEL の既定)",
          mod._claude_modern_model(mod.LIGHT_AI_MODEL) == "claude-sonnet-5-5", mod.LIGHT_AI_MODEL)
    os.environ["CLAUDE_MODERN_MODELS"] = "0"
    check("スイッチ OFF なら読み替えない", mod._claude_modern_model("claude-sonnet-4-6") == "claude-sonnet-4-6")
    fake.sent.clear()
    mod._call_anthropic_safe({"model": "claude-sonnet-4-6", "max_tokens": 800, "temperature": 0.3,
                              "messages": [{"role": "user", "content": "x"}]}, kind="t")
    check("スイッチ OFF: 従来どおり Sonnet 4.6 に temperature つきで送る",
          fake.sent and fake.sent[0]["model"] == "claude-sonnet-4-6" and fake.sent[0].get("temperature") == 0.3
          and fake.sent[0]["max_tokens"] == 800 and "output_config" not in fake.sent[0], fake.sent[:1])
    fake.sent.clear()
    mod._call_anthropic_safe({"model": "claude-sonnet-5-5", "max_tokens": 800,
                              "messages": [{"role": "user", "content": "x"}]}, kind="t")
    check("スイッチ OFF: コードに直接書いた 5.5 も旧世代 (Sonnet 4.6) に戻す",
          fake.sent and fake.sent[0]["model"] == "claude-sonnet-4-6" and "output_config" not in fake.sent[0], fake.sent[:1])
    check("スイッチ OFF: Opus 5.5 → 4.7・Haiku 5.5 → 4.5", mod._claude_modern_model("claude-opus-5-5") == "claude-opus-4-7"
          and mod._claude_modern_model("claude-haiku-5-5") == "claude-haiku-4-5-20251001")
    os.environ.pop("CLAUDE_MODERN_MODELS", None)

    print("\n[1b] 使ってよいモデルだけ (Fable などは Sonnet に替える)")
    for bad in ("claude-fable-5-2", "claude-mythos-1", "claude-max-plan", "gpt-4o"):
        fake.sent.clear()
        mod._call_anthropic_safe({"model": bad, "max_tokens": 800, "messages": [{"role": "user", "content": "x"}]}, kind="t")
        check(f"{bad} → Sonnet 5.5 で送る", fake.sent and fake.sent[0]["model"] == "claude-sonnet-5-5",
              [x.get("model") for x in fake.sent])

    print("\n[2] 新世代に送る body")
    fake.sent.clear()
    d = mod._call_anthropic_safe({"model": "claude-sonnet-4-6", "max_tokens": 8000, "temperature": 0.3, "top_p": 0.9,
                                  "_timeout_s": 200, "_timeout_cap_s": 75, "system": "sys",
                                  "messages": [{"role": "user", "content": "x"}]}, kind="curr_gap_analyze")
    b = fake.sent[0] if fake.sent else {}
    check("Sonnet 5.5 に送る", b.get("model") == "claude-sonnet-5-5", b.get("model"))
    check("temperature / top_p / thinking を送らない", not any(k in b for k in ("temperature", "top_p", "top_k", "thinking")), b.keys())
    check("内部キーを送らない", not any(k in b for k in ("_timeout_s", "_timeout_cap_s", "_effort")), b.keys())
    check("effort の既定は medium", (b.get("output_config") or {}).get("effort") == "medium", b.get("output_config"))
    check("max_tokens に考える分を足す (8000 + 4000)", b.get("max_tokens") == 12000, b.get("max_tokens"))
    check("system はキャッシュつきのまま", isinstance(b.get("system"), list) and b["system"][-1].get("cache_control"), b.get("system"))

    fake.sent.clear()
    mod._call_anthropic_safe({"model": "claude-sonnet-4-6", "max_tokens": 1000,
                              "messages": [{"role": "user", "content": "x"}]}, kind="call_chat")
    check("会話 (call_chat) は effort low・枠は +2000", fake.sent[0]["output_config"]["effort"] == "low"
          and fake.sent[0]["max_tokens"] == 3000, fake.sent[0])
    fake.sent.clear()
    mod._call_anthropic_safe({"model": "claude-opus-4-7", "max_tokens": 2000, "thinking": {"type": "adaptive"},
                              "output_config": {"effort": "high"}, "temperature": 1.0,
                              "messages": [{"role": "user", "content": "x"}]}, kind="call_chat")
    check("呼び出し側の effort (high) を優先・Opus 5.5 に送る", fake.sent[0]["model"] == "claude-opus-5-5"
          and fake.sent[0]["output_config"]["effort"] == "high" and "thinking" not in fake.sent[0]
          and fake.sent[0]["max_tokens"] == 10000, fake.sent[0])
    fake.sent.clear()
    mod._call_anthropic_safe({"model": "claude-sonnet-4-6", "max_tokens": 4000,
                              "thinking": {"type": "enabled", "budget_tokens": 2000},
                              "messages": [{"role": "user", "content": "x"}]}, kind="x")
    check("旧 budget_tokens 2000 は effort medium に読み替える", fake.sent[0]["output_config"]["effort"] == "medium", fake.sent[0])
    fake.sent.clear()
    mod._call_anthropic_safe({"model": "claude-sonnet-4-6", "max_tokens": 30000,
                              "messages": [{"role": "user", "content": "x"}]}, kind="x")
    check("max_tokens の上限は 32000", fake.sent[0]["max_tokens"] == 32000, fake.sent[0]["max_tokens"])

    print("\n[3] thinking を外して返す")
    check("content は text だけ・content[0]['text'] が読める",
          d.get("content") and d["content"][0].get("type") == "text" and d["content"][0]["text"] == '{"ok": true}', d.get("content"))
    check("_actual_model は新世代", d.get("_actual_model") == "claude-sonnet-5-5", d.get("_actual_model"))

    print("\n[4] refusal / 空 は降格")
    fake.sent.clear()
    fake.by_model = {"claude-opus-5-5": "refusal"}
    d = mod._call_anthropic_safe({"model": "claude-opus-4-7", "max_tokens": 1000,
                                  "messages": [{"role": "user", "content": "x"}]}, kind="x")
    check("Opus 5.5 が refusal → Sonnet 5.5 で答える", [s["model"] for s in fake.sent] == ["claude-opus-5-5", "claude-sonnet-5-5"]
          and d.get("_actual_model") == "claude-sonnet-5-5", [s["model"] for s in fake.sent])
    fake.sent.clear()
    fake.by_model = {"claude-sonnet-5-5": "refusal"}
    d = mod._call_anthropic_safe({"model": "claude-sonnet-4-6", "max_tokens": 1000,
                                  "messages": [{"role": "user", "content": "x"}]}, kind="x")
    check("Sonnet 5.5 が refusal → Sonnet 4.6 (別の仕組み) で答える・refusal はやり直さない",
          [s["model"] for s in fake.sent] == ["claude-sonnet-5-5", "claude-sonnet-4-6"]
          and d.get("_actual_model") == "claude-sonnet-4-6", [s["model"] for s in fake.sent])
    check("旧世代には temperature 等を今までどおり (送る body は新世代の組み直しを持ち越さない)",
          "output_config" not in fake.sent[1] and fake.sent[1]["max_tokens"] == 1000, fake.sent[1])
    fake.sent.clear()
    fake.by_model = {"claude-sonnet-5-5": "empty"}
    d = mod._call_anthropic_safe({"model": "claude-sonnet-4-6", "max_tokens": 1000,
                                  "messages": [{"role": "user", "content": "x"}]}, kind="x")
    check("本文が空 (考えるだけで枠切れ) → 次のモデル", d.get("_actual_model") == "claude-sonnet-4-6", [s["model"] for s in fake.sent])
    fake.by_model = {}
    conn = mod.db(); c = conn.cursor()
    c.execute("SELECT COUNT(*) FROM events WHERE name IN ('ai_modern_refusal','ai_modern_empty')")
    n = c.fetchone()[0]; conn.close()
    check("refusal / 空 を events に残す (CEO の監視)", n >= 3, n)

    print("\n[5] prefill は旧世代だけ")
    fake.sent.clear()
    mod._call_anthropic_safe({"model": "claude-sonnet-4-6", "max_tokens": 500,
                              "messages": [{"role": "user", "content": "x"}, {"role": "assistant", "content": "{"}]}, kind="x")
    check("最後が assistant なら Sonnet 4.6 に送る", fake.sent and fake.sent[0]["model"] == "claude-sonnet-4-6", [s["model"] for s in fake.sent])

    print("\n[5b] 壊れた JSON は Haiku 5.5 で直す")
    os.environ["AI_PLANNING_CLAUDE_FIRST"] = "0"
    fake.sent.clear()
    fake.by_model = {"claude-sonnet-5-5": "broken", "claude-haiku-5-5": "fixed"}
    parsed, _d = mod._gemini_then_sonnet_json(system="s", user="u", kind="curr_gap_analyze", student_id=None)
    check("Sonnet 5.5 の壊れた JSON → Haiku 5.5 が直して読める", parsed == {"a": '壊れた"引用', "b": [1, 2]}
          and [s["model"] for s in fake.sent] == ["claude-sonnet-5-5", "claude-haiku-5-5"], ([s["model"] for s in fake.sent], parsed))
    check("直す係には元の文だけを渡す (effort low)", fake.sent[-1]["messages"][0]["content"].startswith('{"a"')
          and fake.sent[-1]["output_config"]["effort"] == "low", fake.sent[-1])
    fake.by_model = {}
    os.environ.pop("AI_PLANNING_CLAUDE_FIRST", None)

    print("\n[6] 価格表")
    est = mod._estimate_anthropic_cost_usd
    check("Sonnet 5.5: 入力 100万 $2 + 出力 100万 $10", abs(est("claude-sonnet-5-5", 10**6, 10**6) - 12.0) < 1e-9)
    check("Opus 5.5: 入力 $4 / 出力 $20 / キャッシュ読込 $0.20",
          abs(est("claude-opus-5-5", 10**6, 10**6, 0, 10**6) - 24.2) < 1e-9, est("claude-opus-5-5", 10**6, 10**6, 0, 10**6))
    check("Haiku 5.5: $0.10 / $0.50", abs(est("claude-haiku-5-5", 10**6, 10**6) - 0.6) < 1e-9)
    check("Opus 5 は Opus 5.5 の単価に化けない", abs(est("claude-opus-5", 10**6, 0) - 5.0) < 1e-9)
    check("旧世代は今までどおり (Sonnet 4.6 $3/$15)", abs(est("claude-sonnet-4-6", 10**6, 10**6) - 18.0) < 1e-9)

    print("\n[7] 存在しないモデル名")
    src = open(os.path.join(REPO, "server", "main.py"), encoding="utf-8").read()
    check("claude-sonnet-4-6-20251022 を送っていない", '"model": "claude-sonnet-4-6-20251022"' not in src)

    print()
    if FAILURES:
        print(f"❌ FAIL {len(FAILURES)} 件")
        sys.exit(1)
    print("✅ ALL PASS")


if __name__ == "__main__":
    main()
