#!/usr/bin/env python3
"""🤖 合格可能性スコアを AI で分析する (2026-12-10 塾長「生徒の部分は常に AI で分析して最新の状態に」)。

固定する性質 (一時 SQLite・架空の生徒・AI は偽物 = 外部通信なし):
  [1] 記録の少ない生徒 (式が「データ蓄積中」) は AI を使わない (GET に ai が付かない・refresh は not_eligible)
  [2] 記録がある生徒: GET は ai.status='stale' → refresh で AI の点・文・よい点・今週やることが入る → GET は fresh で AI の点
  [3] AI に渡す材料に名前・メールが無い・モデルは Opus 5.5・effort medium・deadline 95 秒・skip_light
  [4] 点は式の決まり (式 ±15・模試なし 69 まで・客観データなし 55 まで) の中に丸める・壊れた答えは保存しない
  [5] 記録が増えたら stale に戻る・同じ生徒を短い間に何度も AI にかけない (too_soon)
  [6] 他の生徒の refresh は 403・ADMISSION_AI_ENABLED=0 で式に戻る (GET に ai なし・refresh は 409)
  [7] 毎朝の一括: 直近 14 日にログインした生徒だけ AI・AI の結果を式の値で上書きしない
  [8] 画面: mypage に admAi・ai-refresh の呼び出し・escape
実行: python3 scripts/health_check/test_admission_ai.py   # exit 0 = PASS
"""
import datetime
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
from test_sapuri_lessons import load_main, make_student  # noqa: E402

FAILURES = []


def check(label, cond, detail=""):
    print(f"  {'✅' if cond else '❌'} {label}" + (f"  — {str(detail)[:300]}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(label)


def main():
    os.environ["CLAUDE_DEFAULT_OPUS"] = "1"
    mod = load_main()
    mod.ANTHROPIC_API_KEY = "sk-test"
    from fastapi.testclient import TestClient
    client = TestClient(mod.app)

    calls = []
    reply = {"v": {"score": 99, "analysis": "英語の正答率が 82% と安定しています。数学の関数が 40% なので、ここを上げれば点が伸びます。",
                   "strengths": ["英語の演習を毎日続けています"], "next_actions": ["数学「二次関数」のドリルを解き直す", "宿題を出す"]}}

    def fake(body, *, kind="chat", student_id=None, skip_light=False):
        calls.append({"body": body, "kind": kind, "student_id": student_id, "skip_light": skip_light})
        r = reply["v"]
        text = r if isinstance(r, str) else json.dumps(r, ensure_ascii=False)
        return {"content": [{"type": "text", "text": text}], "model": "claude-opus-5-5", "_actual_model": "claude-opus-5-5"}
    mod._call_anthropic_safe = fake

    new_sid = make_student(mod, "架空 新入", "new@example.invalid")
    sid = make_student(mod, "架空 太郎", "taro@example.invalid")
    other = make_student(mod, "架空 花子", "hanako@example.invalid")
    conn = mod.db(); c = conn.cursor()
    old = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=60)).replace(tzinfo=None).strftime("%Y-%m-%d %H:%M:%S")
    recent = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=1)).replace(tzinfo=None).strftime("%Y-%m-%d %H:%M:%S")
    c.execute("UPDATE students SET created_at = ?, last_login_at = ? WHERE id IN (?, ?)", (old, recent, sid, other))
    for i in range(20):
        c.execute("INSERT INTO question_attempts (student_id, source, subject, topic, is_correct, created_at) VALUES (?, 'practice', ?, ?, ?, ?)",
                  (sid, "english", "時制", 1 if i % 5 else 0, recent))
    conn.commit(); conn.close()
    H = {"Authorization": "Bearer " + mod._sign_session_token(sid)}
    HN = {"Authorization": "Bearer " + mod._sign_session_token(new_sid)}

    print("[1] 記録の少ない生徒")
    r = client.get(f"/api/student/admission-likelihood?student_id={new_sid}", headers=HN).json()
    check("ai が付かない", "ai" not in r, r)
    r = client.post("/api/student/admission-likelihood/ai-refresh", json={"student_id": new_sid}, headers=HN).json()
    check("refresh は not_eligible・AI を呼ばない", r.get("refresh", {}).get("reason") == "not_eligible" and not calls, r.get("refresh"))

    print("[2] 記録のある生徒")
    g = client.get(f"/api/student/admission-likelihood?student_id={sid}", headers=H).json()
    check("最初は stale", g.get("ai", {}).get("status") == "stale", g.get("ai"))
    formula = g["ai"]["formula_score"]
    rr = client.post("/api/student/admission-likelihood/ai-refresh", json={"student_id": sid}, headers=H).json()
    check("refresh が AI を 1 回呼んだ", len(calls) == 1 and rr.get("refresh", {}).get("reason") == "refreshed", rr.get("refresh"))
    g2 = client.get(f"/api/student/admission-likelihood?student_id={sid}", headers=H).json()
    check("GET は fresh・AI の文", g2["ai"]["status"] == "fresh" and g2["analysis"].startswith("英語の正答率"), g2.get("ai"))
    check("よい点・今週やること", g2["ai"]["strengths"] and len(g2["ai"]["next_actions"]) == 2, g2["ai"])

    print("[3] AI に渡したもの")
    b = calls[0]
    blob = json.dumps(b["body"], ensure_ascii=False)
    check("名前・メールを渡さない", "架空" not in blob and "taro@" not in blob and "太郎" not in blob)
    check("Opus 5.5・medium・deadline 95・skip_light",
          b["body"]["model"] == "claude-opus-5-5" and b["body"].get("_effort") == "medium"
          and b["body"].get("_deadline_s") == 95 and b["skip_light"] and b["student_id"] == sid, b["body"].get("model"))

    print("[4] 点の範囲")
    lo, hi = mod._admission_ai_bounds({"score": formula, "breakdown": {"eval_deviation": None, "has_objective": True}})
    check("99 を返しても範囲の上限に丸める", g2["score"] == hi and hi <= 69 and hi <= formula + 15, (g2["score"], formula, hi))
    check("客観データなし → 55 まで", mod._admission_ai_bounds({"score": 60, "breakdown": {"has_objective": False}})[1] == 55)
    check("壊れた答えは None", mod._admission_ai_parse({"content": [{"type": "text", "text": "ごめんなさい"}]}, 5, 95) is None)
    check("短すぎる analysis は None",
          mod._admission_ai_parse({"content": [{"type": "text", "text": '{"score": 50, "analysis": "短い"}'}]}, 5, 95) is None)

    print("[5] 新しさ")
    conn = mod.db(); c = conn.cursor()
    for i in range(10):
        c.execute("INSERT INTO question_attempts (student_id, source, subject, topic, is_correct, created_at) VALUES (?, 'practice', ?, ?, ?, ?)",
                  (sid, "math", "二次関数", 0, recent))
    conn.commit(); conn.close()
    g3 = client.get(f"/api/student/admission-likelihood?student_id={sid}", headers=H).json()
    check("記録が増えたら stale・点は前の AI のまま", g3["ai"]["status"] == "stale" and g3["score"] == g2["score"], g3.get("ai"))
    r = client.post("/api/student/admission-likelihood/ai-refresh", json={"student_id": sid}, headers=H).json()
    check("すぐもう一度は too_soon (AI を呼ばない)", r["refresh"]["reason"] == "too_soon" and len(calls) == 1, r["refresh"])
    mod._ADMISSION_AI_LAST.clear()
    reply["v"] = "壊れた答え"
    r = client.post("/api/student/admission-likelihood/ai-refresh", json={"student_id": sid}, headers=H).json()
    check("壊れた答えは bad_reply・前の AI の結果が残る", r["refresh"]["reason"] == "bad_reply" and r["analysis"].startswith("英語の正答率"), r.get("refresh"))

    print("[6] 権限と停止")
    r = client.post("/api/student/admission-likelihood/ai-refresh", json={"student_id": other}, headers=H)
    check("他の生徒は 403", r.status_code == 403, r.status_code)
    os.environ["ADMISSION_AI_ENABLED"] = "0"
    g4 = client.get(f"/api/student/admission-likelihood?student_id={sid}", headers=H).json()
    check("停止中は ai なし・式の点", "ai" not in g4, g4.get("ai"))
    r = client.post("/api/student/admission-likelihood/ai-refresh", json={"student_id": sid}, headers=H)
    check("停止中の refresh は 409", r.status_code == 409, r.status_code)
    os.environ["ADMISSION_AI_ENABLED"] = "1"

    print("[7] 毎朝の一括")
    mod._ADMISSION_AI_LAST.clear()
    reply["v"] = {"score": 40, "analysis": "数学の二次関数の正答率が 0% です。英語は 80% なので、まず数学の基礎を固めましょう。",
                  "strengths": ["英語"], "next_actions": ["二次関数", "宿題"]}
    conn = mod.db(); c = conn.cursor()
    for i in range(12):
        c.execute("INSERT INTO question_attempts (student_id, source, subject, topic, is_correct, created_at) VALUES (?, 'practice', ?, ?, ?, ?)",
                  (other, "english", "時制", 1, recent))
    c.execute("UPDATE students SET last_login_at = ? WHERE id = ?", (old, other))
    conn.commit(); conn.close()
    n0 = len(calls)
    res = mod._recompute_admission_all()
    who = [x["student_id"] for x in calls[n0:]]
    check("ログインした生徒 (stale) だけ AI", who == [sid] and res.get("ai_refreshed") == 1, (who, res))
    g5 = client.get(f"/api/student/admission-likelihood?student_id={sid}", headers=H).json()
    check("一括の後も AI の結果 (式で上書きしない)", g5["ai"]["status"] == "fresh" and g5["analysis"].startswith("数学の二次関数"), g5.get("ai"))

    print("[7b] 上限・禁止の言い方・AIなし枠")
    check("「必ず」を含む答えは捨てる", mod._admission_ai_parse({"content": [{"type": "text", "text": json.dumps(
        {"score": 50, "analysis": "このまま続ければ必ず合格できます。英語は順調に伸びています。", "next_actions": ["続ける"]}, ensure_ascii=False)}]}, 5, 95) is None)
    check("今週やることが無い答えは捨てる", mod._admission_ai_parse({"content": [{"type": "text", "text": json.dumps(
        {"score": 50, "analysis": "英語の正答率は 80% で安定しています。数学を伸ばしましょう。", "next_actions": []}, ensure_ascii=False)}]}, 5, 95) is None)
    os.environ["ADMISSION_AI_DAILY_CAP"] = "1"
    mod._ADMISSION_AI_LAST.clear()
    r = client.post("/api/student/admission-likelihood/ai-refresh", json={"student_id": sid, "force": True}, headers=H).json()
    check("1 日の上限に達したら AI を呼ばない (DB に残る回数)", r["refresh"]["reason"] == "daily_cap", r["refresh"])
    os.environ.pop("ADMISSION_AI_DAILY_CAP")
    conn = mod.db(); c = conn.cursor()
    c.execute("UPDATE students SET ai_disabled = 1, ai_trial_until = NULL WHERE id = ?", (other,))
    conn.commit(); conn.close()
    f = mod._calculate_admission_likelihood(other)
    check("塾生アプリのみ (AIなし) の生徒は AI を回さない", mod._admission_ai_status(other, f)["eligible"] is False)
    blob = json.dumps(calls[-1]["body"], ensure_ascii=False)
    check("式の項目名 (英語のキー) を AI に渡さない", "true_weakness_count" not in blob and "dl_bonus" not in blob and "has_objective" not in blob)

    print("[8] 画面")
    html = open(os.path.join(REPO, "mypage.html"), encoding="utf-8").read()
    check("admAi の欄と ai-refresh の呼び出し", 'id="admAi"' in html and "/api/student/admission-likelihood/ai-refresh" in html)
    check("AI の文は escape して出す", "_st.map(x => '<li>' + escapeHTML(x)" in html and "_na.map(x => '<li>' + escapeHTML(x)" in html)

    print("\nRESULT:", "PASS" if not FAILURES else f"FAIL ({len(FAILURES)})")
    sys.exit(1 if FAILURES else 0)


if __name__ == "__main__":
    main()
