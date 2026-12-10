#!/usr/bin/env python3
"""🗓 案6 (2026-12-10 塾長決定): 毎週の「今週の学習の進め方」を Opus 5.5 + Batch で作り、アプリ内メッセージで配る。確認モードつき。

固定する性質 (一時 SQLite・架空の生徒・Batch API は偽物 = 外部通信なし):
  [1] 頼む中身: Opus 5.5・effort medium・**名前と生徒の ID を渡さない** (custom_id は r<番号>)・使ってよい単元を渡す・
      直近 14 日に活動の無い生徒と合成監視は頼まない・同じ週は 2 回頼まない
  [2] 結果: 渡していない単元 (AI が作った単元) は捨てる・1 日の合計は 40 分まで・形が崩れた答えは捨てる・費用は半額で記録
  [3] 配る: review は「承認して配る」まで配らない・× の生徒は配らない・1 週 1 回 (2 回目は 409)・本文に名前なし・
      「新しい宿題ではありません」・宛先は在籍生だけ
  [4] 塾長の API: 管理者だけ・読む (名前は画面だけ)・作り直したら承認は外れる
  [5] CEO の画面: ハブのボタン・セクション・関数の公開・escape・二度押し止め
実行: python3 scripts/health_check/test_weekly_plan.py   # exit 0 = PASS
"""
import datetime
import io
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


GOOD = {"first": "まず、まだ出していない関係詞のドリルを出しましょう。",
        "steps": [{"unit": "関係詞", "what": "間違えた問題だけ解き直す", "minutes": 15, "days": "月・水・金"},
                  {"unit": "宇宙の歴史", "what": "AI が作った単元 (捨てる)", "minutes": 10, "days": "火"},
                  {"unit": "時制", "what": "前のドリルを見直す", "minutes": 30, "days": "土"}],
        "message": "少しずつで大丈夫です。"}


class FakeBatchAPI:
    def __init__(self):
        self.created, self.status, self.canceled = [], "ended", []
        self.reply = {}    # 番号 -> 返す dict / "broken"

    def __call__(self, req, timeout=None):
        url, method = req.full_url, req.get_method()
        if url.endswith("/v1/messages/batches") and method == "POST":
            self.created.append(json.loads(req.data.decode("utf-8")))
            return self._resp({"id": "msgbatch_plan1", "processing_status": "in_progress"})
        if url.endswith("/cancel"):
            self.canceled.append(url)
            return self._resp({"id": "msgbatch_plan1"})
        if url.endswith("/results"):
            lines = []
            for i, rep in self.reply.items():
                text = rep if isinstance(rep, str) else json.dumps(rep, ensure_ascii=False)
                lines.append({"custom_id": f"r{i}", "result": {"type": "succeeded", "message": {
                    "model": "claude-opus-5-5", "stop_reason": "end_turn",
                    "content": [{"type": "thinking", "thinking": "…", "signature": "x"}, {"type": "text", "text": text}],
                    "usage": {"input_tokens": 2000, "output_tokens": 1500}}}})
            return self._resp("\n".join(json.dumps(x, ensure_ascii=False) for x in lines), raw=True)
        if "/v1/messages/batches/" in url and method == "GET":
            return self._resp({"id": "msgbatch_plan1", "processing_status": self.status, "request_counts": {},
                               "results_url": "https://api.anthropic.com/v1/messages/batches/msgbatch_plan1/results"})
        raise AssertionError(f"unexpected {method} {url}")

    @staticmethod
    def _resp(obj, raw=False):
        data = (obj if raw else json.dumps(obj)).encode("utf-8")

        class R(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False
        return R(data)


def main():
    print("🗓 今週の学習の進め方 (Opus 5.5 + Batch・確認モード) 回帰テスト\n")
    mod = load_main()
    mod.ANTHROPIC_API_KEY = "test-anthropic"
    fake = FakeBatchAPI()
    mod.urllib.request.urlopen = fake
    a = make_student(mod, "計画 花子", "wp-a@example.org", grade="高校2年")
    z = make_student(mod, "計画 休眠", "wp-z@example.org", grade="高校2年")
    syn = make_student(mod, "監視 守", "mon2@synthetic-monitor.local")
    active = {a, syn}

    def fake_stats(sid, days=7, week_aligned=True):
        if int(sid) in active:
            return {"hours": 3.0, "questions": 30, "problems_done": 30, "accuracy": 70,
                    "subject_stats": {"english": {"correct": 21, "total": 30}}, "weakest_subject": "english"}
        return {"hours": 0, "questions": 0, "problems_done": 0, "accuracy": 0, "subject_stats": {}, "weakest_subject": None}
    mod._compute_weekly_stats = fake_stats
    conn = mod.db(); c = conn.cursor()
    has_acc = mod._table_has_column("student_weakness", "qa_accuracy")
    if has_acc:
        c.execute("INSERT INTO student_weakness (student_id, subject, topic, question_count, qa_accuracy) VALUES (?,?,?,?,?)",
                  (a, "english", "時制", 12, 0.5))
    else:
        c.execute("INSERT INTO student_weakness (student_id, subject, topic, question_count) VALUES (?,?,?,?)", (a, "english", "時制", 12))
    c.execute("INSERT INTO grammar_drills (subject, title, unit, question_ids, created_by) VALUES (?,?,?,?,?)",
              ("english", "テスト", "関係詞", "[]", "admin"))
    c.execute("SELECT MAX(id) AS m FROM grammar_drills")
    did = c.fetchone()["m"]
    now_txt = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    c.execute("INSERT INTO grammar_drill_assignments (drill_id, student_id, status, score_correct, score_total, completed_at) "
              "VALUES (?, ?, 'completed', 6, 10, ?)", (did, a, now_txt))
    conn.commit(); conn.close()
    os.environ["WEEKLY_PLAN_AI_MODE"] = "review"
    week = mod._weekly_ai_week_key()

    print("[1] 頼む中身")
    r = mod._weekly_plan_prepare()
    check("submitted・1 件 (活動なし・合成監視は頼まない)", r.get("state") == "submitted" and r.get("n") == 1, r)
    reqs = fake.created[0]["requests"] if fake.created else []
    blob = json.dumps(fake.created, ensure_ascii=False)
    check("★名前を渡さない", "花子" not in blob and "計画" not in blob, blob[:300])
    check("★custom_id は r<番号> だけ (生徒の ID を渡さない)", [x["custom_id"] for x in reqs] == ["r0"], [x["custom_id"] for x in reqs])
    p = reqs[0]["params"] if reqs else {}
    check("Opus 5.5・effort medium・temperature なし", p.get("model") == "claude-opus-5-5"
          and p.get("output_config") == {"effort": "medium"} and "temperature" not in p, p.keys())
    u = p.get("messages", [{}])[0].get("content", "") if p else ""
    check("使ってよい単元 (弱点・ドリル) を渡す", "【使ってよい単元】" in u and "「関係詞」" in u and "「時制」" in u, u)
    check("宿題を足さない指示", "新しい宿題・問題・教材を足さない" in (p.get("system") or ""))
    check("同じ週は 2 回頼まない", mod._weekly_plan_prepare().get("state") == "exists" and len(fake.created) == 1)

    print("\n[2] 結果を読む")
    fake.reply = {0: GOOD}
    res = mod._weekly_plan_collect()
    check("collected・1 件", res.get("state") == "collected" and res.get("ok") == 1, res)
    plans = mod._weekly_ai_kv_load(week, "plans", prefix="weekly_plan")
    pa = plans.get(str(a)) or {}
    units = [s_["unit"] for s_ in pa.get("steps") or []]
    check("渡していない単元 (宇宙の歴史) は捨てる", "宇宙の歴史" not in units and "関係詞" in units, units)
    check("1 日の合計は 40 分まで", sum(s_["minutes"] for s_ in pa.get("steps") or []) <= 40, pa.get("steps"))
    check("壊れた答え・単元が全部ちがう答えは捨てる",
          mod._weekly_plan_parse('{"first": "x"', ["関係詞"]) is None
          and mod._weekly_plan_parse(json.dumps({"first": "a", "steps": [{"unit": "架空", "what": "b", "minutes": 10}]}), ["関係詞"]) is None)
    conn = mod.db(); c = conn.cursor()
    c.execute("SELECT cost_usd FROM anthropic_usage_log WHERE kind = 'weekly_plan_batch'")
    rows = c.fetchall(); conn.close()
    full = mod._estimate_anthropic_cost_usd("claude-opus-5-5", 2000, 1500)
    check("費用は Batch の半額で記録", len(rows) == 1 and abs(float(rows[0]["cost_usd"]) - full * 0.5) < 1e-9, [dict(x) for x in rows])

    print("\n[3] 配る")
    from fastapi.testclient import TestClient
    client = TestClient(mod.app)
    H = {"Authorization": "Bearer " + mod._sign_admin_token()["token"]}

    def msgs(sid):
        conn = mod.db(); c = conn.cursor()
        c.execute("SELECT subject, body FROM messages WHERE recipient_id = ? AND subject LIKE '%学習の進め方%'", (sid,))
        out = [dict(x) for x in c.fetchall()]
        conn.close()
        return out
    check("承認するまで配らない", msgs(a) == [])
    check("管理者でなければ 401/403", client.get("/api/admin/weekly-plans").status_code in (401, 403))
    g = client.get("/api/admin/weekly-plans", headers=H).json()
    check("読む: version 1・名前入りの一覧 1 件・本文に名前なし", g.get("version") == 1 and len(g.get("items") or []) == 1
          and g["items"][0]["name"] == "計画 花子" and "花子" not in g["items"][0]["body"], g)
    check("読む: batch の ids / allowed は返さない", not ({"ids", "allowed"} & set((g.get("batch") or {}).keys())), g.get("batch"))
    rr = client.post("/api/admin/weekly-plans/action", json={"action": "approve_send"}, headers=H)
    m = msgs(a)
    check("承認して配る → 1 通", rr.status_code == 200 and rr.json().get("sent") == 1 and len(m) == 1, (rr.status_code, rr.text[:200]))
    body = m[0]["body"] if m else ""
    check("本文: 名前なし・新しい宿題ではない・単元・分", "花子" not in body and "新しい宿題ではありません" in body
          and "「関係詞」" in body and "1 日 15 分" in body, body)
    rr = client.post("/api/admin/weekly-plans/action", json={"action": "approve_send"}, headers=H)
    check("2 回目は 409 (1 週 1 回)", rr.status_code == 409 and len(msgs(a)) == 1, rr.text)

    print("\n[4] × と作り直し")
    conn = mod.db(); c = conn.cursor()
    c.execute("DELETE FROM kv_settings WHERE key LIKE 'weekly_plan:%'")
    c.execute("DELETE FROM messages WHERE recipient_id = ?", (a,))
    conn.commit(); conn.close()
    fake.created.clear()
    mod._weekly_plan_prepare()
    fake.reply = {0: GOOD}
    mod._weekly_plan_collect()
    client.post("/api/admin/weekly-plans/action", json={"action": "reject", "student_id": a}, headers=H)
    rr = client.post("/api/admin/weekly-plans/action", json={"action": "approve_send"}, headers=H)
    check("× の生徒には配らない", rr.status_code == 200 and rr.json().get("sent") == 0 and msgs(a) == [], rr.text)
    os.environ["WEEKLY_PLAN_AI_MODE"] = "off"
    rr = client.post("/api/admin/weekly-plans/action", json={"action": "prepare"}, headers=H)
    check("off のときは作らない (409・日本語)", rr.status_code == 409 and "停止中" in rr.text, rr.text)
    os.environ["WEEKLY_PLAN_AI_MODE"] = "review"
    rr = client.post("/api/admin/weekly-plans/action", json={"action": "x"}, headers=H)
    check("知らない action は 400", rr.status_code == 400)

    print("\n[5] CEO の画面")
    html = open(os.path.join(REPO, "ceo.html"), encoding="utf-8").read()
    check("ハブのボタンとセクション", 'data-hub-target="weeklyPlanSection"' in html and 'id="weeklyPlanSection"' in html)
    check("関数を window に公開", "window.wpLoad = wpLoad;" in html and "window.wpAct = wpAct;" in html)
    check("名前・本文は escape して出す", "_wpE(it.name" in html and "_wpE(it.body)" in html)
    check("配る前に確認・二度押しを止める", "confirm('今週の学習の進め方を" in html and "if (_wpBusy) return;" in html)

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
