#!/usr/bin/env python3
"""📨 案3 (2026-12-10 塾長決定): 週次レポートの AI コメントを Opus 5.5 + Batch API で。確認モードつき。

固定する性質 (一時 SQLite・架空の生徒・Batch API は偽物 = 外部通信なし):
  [1] 頼む中身: Opus 5.5・effort medium・temperature なし・**名前を渡さない** (〔生徒〕さん で書かせる)・
      宿題 / ドリル / 弱点も渡す・今週の活動が無い生徒と合成監視は頼まない・同じ週は 2 回頼まない
  [2] 結果: うまく返った分だけ保存・拒否 / 空 / JSON が崩れた / 〔生徒〕以外の〔〕が残る は捨てる・費用は Batch の半額で記録
  [3] 送るとき: review = 承認した週だけ・× の生徒は従来・live = 承認なし・off = 使わない・名前を入れる (名前が無ければ お子さま)
  [4] 週次レポートの本文: 新しいコメント + 「来週の重点」が出る・〔生徒〕が残らない・従来の Haiku の呼び出しにも名前を渡さない
  [5] 時間切れ: 返らない Batch は取り消し → 従来のコメント
  [6] 週の鍵: 日曜 16 時 (頼む)・19 時 (送る)・月曜 1 時 (予備) が同じ週
  [7] 塾長の API: 読む (名前入り)・承認の前にコメントが無ければ 409・× / 戻す・管理者だけ
  [8] CEO の画面: ハブのボタン・セクション・関数の公開

実行: python3 scripts/health_check/test_weekly_ai_comments.py   # exit 0 = PASS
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


GOOD = {"growth_points": ["〔生徒〕さんは今週 約40問に取り組み、関係詞の正答率が上がりました。",
                          "宿題を期限内に出し切り、学習の習慣が定着しています。"],
        "evaluation": "基礎が固まりつつある段階です。来週は間違えた問題の解き直しを中心に進めます。",
        "next_focus": "関係詞の解き直しを 1 日 10 分。ご家庭では「今日の 10 分は終わった？」と一声かけてください。"}


class FakeBatchAPI:
    def __init__(self):
        self.created = []
        self.status = "ended"
        self.results = {}     # sid -> ("ok"|"refusal"|"empty"|"broken"|"token"|"thinking"|"errored")
        self.canceled = []
        self.ids = []         # 頼んだ順の生徒 (kv の batch.ids)。custom_id は r<番号>

    def cid(self, sid):
        return f"r{self.ids.index(sid)}" if sid in self.ids else f"r{999}"

    def __call__(self, req, timeout=None):
        url = req.full_url
        method = req.get_method()
        if url.endswith("/v1/messages/batches") and method == "POST":
            body = json.loads(req.data.decode("utf-8"))
            self.created.append(body)
            return self._resp({"id": "msgbatch_test1", "processing_status": "in_progress"})
        if url.endswith("/cancel"):
            self.canceled.append(url)
            return self._resp({"id": "msgbatch_test1", "processing_status": "canceling"})
        if url.endswith("/results"):
            lines = []
            for sid, mode in self.results.items():
                if mode == "errored":
                    lines.append({"custom_id": self.cid(sid), "result": {"type": "errored", "error": {"type": "x"}}})
                    continue
                content = [{"type": "text", "text": json.dumps(GOOD, ensure_ascii=False)}]
                stop = "end_turn"
                if mode == "thinking":
                    content = [{"type": "thinking", "thinking": "…", "signature": "x"}] + content
                elif mode == "refusal":
                    content, stop = [], "refusal"
                elif mode == "empty":
                    content = [{"type": "thinking", "thinking": "…", "signature": "x"}]
                    stop = "max_tokens"
                elif mode == "broken":
                    content = [{"type": "text", "text": '{"growth_points": ["a"'}]
                elif mode == "token":
                    bad = dict(GOOD)
                    bad["evaluation"] = "〔学校名〕に向けて順調です。"
                    content = [{"type": "text", "text": json.dumps(bad, ensure_ascii=False)}]
                lines.append({"custom_id": self.cid(sid), "result": {"type": "succeeded", "message": {
                    "model": "claude-opus-5-5", "stop_reason": stop, "content": content,
                    "usage": {"input_tokens": 1000, "output_tokens": 2000}}}})
            return self._resp("\n".join(json.dumps(x, ensure_ascii=False) for x in lines), raw=True)
        if "/v1/messages/batches/" in url and method == "GET":
            return self._resp({"id": "msgbatch_test1", "processing_status": self.status,
                               "request_counts": {"processing": 0 if self.status == "ended" else 2},
                               "results_url": "https://api.anthropic.com/v1/messages/batches/msgbatch_test1/results"})
        raise AssertionError(f"unexpected request {method} {url}")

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
    print("📨 週次レポートの AI コメント (Opus 5.5 + Batch・確認モード) 回帰テスト\n")
    mod = load_main()
    mod.ANTHROPIC_API_KEY = "test-anthropic"
    fake = FakeBatchAPI()
    mod.urllib.request.urlopen = fake

    a = make_student(mod, "週次 花子", "wr-a@example.org")
    b = make_student(mod, "週次 次郎", "wr-b@example.org")
    z = make_student(mod, "週次 休眠", "wr-z@example.org")
    syn = make_student(mod, "監視 守", "mon@synthetic-monitor.local")
    active = {a, b, syn}

    def fake_stats(sid, days=7, week_aligned=True):
        if int(sid) in active:
            return {"hours": 3.5, "questions": 40, "problems_done": 40, "accuracy": 72,
                    "subject_stats": {"english": {"correct": 29, "total": 40}}, "weakest_subject": "english"}
        return {"hours": 0, "questions": 0, "problems_done": 0, "accuracy": 0, "subject_stats": {}, "weakest_subject": None}
    mod._compute_weekly_stats = fake_stats
    conn = mod.db(); c = conn.cursor()
    c.execute("INSERT INTO student_weakness (student_id, subject, topic, question_count) VALUES (?, ?, ?, ?)",
              (a, "english", "関係詞", 9))
    c.execute("INSERT INTO grammar_drills (subject, title, unit, question_ids, created_by) VALUES (?, ?, ?, ?, ?)",
              ("english", "テスト", "関係詞", "[]", "admin"))
    c.execute("SELECT MAX(id) AS m FROM grammar_drills")
    did = c.fetchone()["m"]
    now_txt = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    c.execute("INSERT INTO grammar_drill_assignments (drill_id, student_id, status, score_correct, score_total, completed_at) "
              "VALUES (?, ?, 'completed', 8, 10, ?)", (did, a, now_txt))
    conn.commit(); conn.close()

    os.environ["WEEKLY_REPORT_AI_MODE"] = "review"
    # 時計: その週の日曜 16:30 JST (平日にテストを回しても「もう送った週」にしない)
    _wk = mod._weekly_ai_week_key()
    _JST = datetime.timezone(datetime.timedelta(hours=9))
    _sun1630 = datetime.datetime.strptime(_wk, "%Y-%m-%d").replace(hour=16, minute=30, tzinfo=_JST)
    mod._weekly_ai_now = lambda: _sun1630
    print("[1] 頼む中身")
    r = mod._weekly_ai_prepare()
    check("submitted・2 件 (活動なし・合成監視は頼まない)", r.get("state") == "submitted" and r.get("n") == 2, r)
    reqs = fake.created[0]["requests"] if fake.created else []
    fake.ids = list(mod._weekly_ai_kv_load(_wk, "batch").get("ids") or [])
    check("頼んだのは 2 人の在籍生だけ", sorted(fake.ids) == sorted([a, b]), fake.ids)
    check("★custom_id に生徒の ID を入れない (r<番号> だけ)",
          [x["custom_id"] for x in reqs] == [f"r{i}" for i in range(len(reqs))], [x["custom_id"] for x in reqs])
    blob = json.dumps(fake.created, ensure_ascii=False)
    check("★名前を渡さない (花子・次郎・週次 が無い)", all(n not in blob for n in ("花子", "次郎", "週次")), blob[:300])
    p = reqs[0]["params"] if reqs else {}
    check("Opus 5.5・effort medium・temperature なし・max_tokens 8000",
          p.get("model") == "claude-opus-5-5" and p.get("output_config") == {"effort": "medium"}
          and "temperature" not in p and p.get("max_tokens") == 8000, p.keys())
    check("〔生徒〕さん と書くよう指示", "〔生徒〕さん" in (p.get("system") or ""), p.get("system"))
    ua = [x for x in reqs if x["custom_id"] == fake.cid(a)]
    utext = ua[0]["params"]["messages"][0]["content"] if ua else ""
    check("弱点・ドリル (本数・正答率)・科目の材料を渡す", "関係詞" in utext and "ドリル: 1本 (正答率 80%)" in utext and "英" in utext, utext)
    ub = [x for x in reqs if x["custom_id"] == fake.cid(b)]
    btext = ub[0]["params"]["messages"][0]["content"] if ub else ""
    check("ドリルが 0 本の生徒には「提出なし」と書かない", "ドリル" not in btext, btext)
    r2 = mod._weekly_ai_prepare()
    check("同じ週は 2 回頼まない", r2.get("state") == "exists" and len(fake.created) == 1, r2)

    print("\n[2] 結果を読む")
    fake.results = {a: "thinking", b: "ok"}
    res = mod._weekly_ai_collect()
    check("2 件とも保存 (思考ブロックは外す)", res.get("state") == "collected" and res.get("ok") == 2, res)
    week = mod._weekly_ai_week_key()
    cm = mod._weekly_ai_kv_load(week, "comments")
    check("保存したコメントに名前が入っていない", "花子" not in json.dumps(cm, ensure_ascii=False)
          and "〔生徒〕" in json.dumps(cm, ensure_ascii=False), cm)
    conn = mod.db(); c = conn.cursor()
    c.execute("SELECT cost_usd, kind FROM anthropic_usage_log WHERE kind = 'weekly_report_comment_batch'")
    rows = c.fetchall(); conn.close()
    full = mod._estimate_anthropic_cost_usd("claude-opus-5-5", 1000, 2000)
    check("費用は Batch の半額で記録", len(rows) == 2 and all(abs(float(x["cost_usd"]) - full * 0.5) < 1e-9 for x in rows),
          [dict(x) for x in rows])
    again = mod._weekly_ai_collect()
    check("2 回目は読み直さない (already)", again.get("already") is True, again)
    for mode, want in (("refusal", 0), ("empty", 0), ("broken", 0), ("token", 0), ("errored", 0), ("ok", 1)):
        b_ = mod._weekly_ai_kv_load(week, "batch"); b_["state"] = "submitted"; mod._weekly_ai_kv_save(week, "batch", b_)
        mod._weekly_ai_kv_save(week, "comments", {})
        fake.results = {a: mode}
        rr = mod._weekly_ai_collect()
        check(f"結果={mode} → 保存 {want} 件", rr.get("ok") == want, rr)
    b_ = mod._weekly_ai_kv_load(week, "batch"); b_["state"] = "submitted"; mod._weekly_ai_kv_save(week, "batch", b_)
    fake.results = {a: "ok", b: "ok"}
    mod._weekly_ai_collect()

    print("\n[3] 送るとき")
    ctx_a = {"student_id": a, "name": "週次 花子"}
    check("review・未承認 → 使わない", mod._weekly_ai_comment_for(ctx_a) is None)
    mod._weekly_ai_kv_save(week, "review", {"approved_at": "2026-12-13T08:00:00"})
    got = mod._weekly_ai_comment_for(ctx_a)
    check("review・承認済み → 名前を入れて使う", got and got["growth_points"][0].startswith("週次 花子さん")
          and "〔生徒〕" not in json.dumps(got, ensure_ascii=False), got)
    mod._weekly_ai_kv_save(week, "review", {"approved_at": "2026-12-13T08:00:00", "rejected": [a]})
    check("× の生徒 → 使わない", mod._weekly_ai_comment_for(ctx_a) is None)
    check("× でない生徒は使う", mod._weekly_ai_comment_for({"student_id": b, "name": "週次 次郎"}) is not None)
    mod._weekly_ai_kv_save(week, "review", {})
    os.environ["WEEKLY_REPORT_AI_MODE"] = "live"
    check("live → 承認なしで使う", mod._weekly_ai_comment_for(ctx_a) is not None)
    noname = mod._weekly_ai_comment_for({"student_id": a, "name": ""})
    check("名前が無ければ「お子さま」", noname and noname["growth_points"][0].startswith("お子さま"), noname)
    os.environ["WEEKLY_REPORT_AI_MODE"] = "off"
    check("off → 使わない", mod._weekly_ai_comment_for(ctx_a) is None)
    os.environ["WEEKLY_REPORT_AI_MODE"] = "nonsense"
    check("知らない値は review 扱い", mod._weekly_ai_mode() == "review")

    print("\n[4] 週次レポートの本文")
    os.environ["WEEKLY_REPORT_AI_MODE"] = "live"
    calls = []
    mod._call_ai_safe = lambda body, **kw: calls.append(body) or {"content": [{"type": "text", "text": "{}"}]}
    stats = fake_stats(a)
    ctx = mod._weekly_coach_comments(mod._build_weekly_report_ctx(a, "週次 花子", stats))
    check("新しいコメントを使う・Haiku は呼ばない", ctx.get("ai_source") == "opus_batch" and calls == [], ctx.get("ai_source"))
    html = mod._render_weekly_report_html(ctx)
    check("本文に名前と「来週の重点」・〔生徒〕が残らない", "週次 花子さんは" in html and "来週の重点" in html and "〔生徒〕" not in html)
    os.environ["WEEKLY_REPORT_AI_MODE"] = "off"
    ctx2 = mod._weekly_coach_comments(mod._build_weekly_report_ctx(a, "週次 花子", stats))
    sent = json.dumps(calls, ensure_ascii=False)
    check("off → 従来の Haiku を呼ぶ・★名前を渡さない", len(calls) == 1 and "花子" not in sent and "週次" not in sent, sent[:300])
    check("off → 来週の重点は出ない", "来週の重点" not in mod._render_weekly_report_html(ctx2))

    print("\n[5] 時間切れ")
    os.environ["WEEKLY_REPORT_AI_MODE"] = "live"
    mod._weekly_ai_kv_save(week, "batch", {"id": "msgbatch_test1", "state": "submitted", "n": 2})
    mod._weekly_ai_kv_save(week, "comments", {})
    fake.status = "in_progress"
    st = mod._weekly_ai_collect()
    check("作成中は in_progress", st.get("state") == "in_progress", st)
    cx = mod._weekly_ai_cancel()
    check("取り消し → canceled・API に cancel を送る", cx.get("state") == "canceled" and fake.canceled, cx)
    check("取り消した週は従来のコメント", mod._weekly_ai_comment_for(ctx_a) is None)
    fake.status = "ended"

    print("\n[6] 週の鍵")
    U = datetime.timezone.utc
    sun16 = datetime.datetime(2026, 12, 13, 7, 0, tzinfo=U)    # 日曜 16:00 JST
    sun19 = datetime.datetime(2026, 12, 13, 10, 0, tzinfo=U)   # 日曜 19:00 JST
    mon01 = datetime.datetime(2026, 12, 13, 16, 30, tzinfo=U)  # 月曜 01:30 JST (予備)
    ks = {mod._weekly_ai_week_key(x) for x in (sun16, sun19, mon01)}
    check("日曜 16 時・19 時・月曜 1 時半が同じ週 (2026-12-13)", ks == {"2026-12-13"}, ks)

    print("\n[7] 塾長の API")
    from fastapi.testclient import TestClient
    client = TestClient(mod.app)
    H = {"Authorization": "Bearer " + mod._sign_admin_token()["token"]}
    check("管理者でなければ 401/403", client.get("/api/admin/weekly-ai-comments").status_code in (401, 403))
    os.environ["WEEKLY_REPORT_AI_MODE"] = "review"
    mod._weekly_ai_kv_save(week, "review", {})
    rr = client.post("/api/admin/weekly-ai-comments/action", json={"action": "approve"}, headers=H)
    check("コメントが無い週の承認は 409", rr.status_code == 409, rr.text)
    mod._weekly_ai_kv_save(week, "batch", {"id": "msgbatch_test1", "state": "submitted", "n": 2, "ids": fake.ids})
    fake.results = {a: "ok", b: "ok"}
    mod._weekly_ai_collect()
    g = client.get("/api/admin/weekly-ai-comments", headers=H).json()
    names = sorted(i["name"] for i in g.get("items", []))
    check("読む: version 1・名前入り・2 件", g.get("version") == 1 and names == ["週次 次郎", "週次 花子"]
          and all("〔生徒〕" not in json.dumps(i, ensure_ascii=False) for i in g["items"]), g)
    check("読む: Batch の中身に basis を返さない (生徒ごとの数値は items に)", "basis" not in (g.get("batch") or {}), g.get("batch"))
    rr = client.post("/api/admin/weekly-ai-comments/action", json={"action": "approve"}, headers=H)
    check("承認できる", rr.status_code == 200 and mod._weekly_ai_comment_for(ctx_a) is not None, rr.text)
    client.post("/api/admin/weekly-ai-comments/action", json={"action": "reject", "student_id": a}, headers=H)
    check("× を付けるとその生徒は従来", mod._weekly_ai_comment_for(ctx_a) is None)
    client.post("/api/admin/weekly-ai-comments/action", json={"action": "unreject", "student_id": a}, headers=H)
    check("戻すと新しいコメント", mod._weekly_ai_comment_for(ctx_a) is not None)
    client.post("/api/admin/weekly-ai-comments/action", json={"action": "unapprove"}, headers=H)
    check("承認を取り消すと従来", mod._weekly_ai_comment_for(ctx_a) is None)
    rr = client.post("/api/admin/weekly-ai-comments/action", json={"action": "x"}, headers=H)
    check("知らない action は 400", rr.status_code == 400, rr.text)

    print("\n[9] レビューの指摘 (2026-12-10)")
    # 作り直したコメントは前の承認で送らない
    client.post("/api/admin/weekly-ai-comments/action", json={"action": "approve"}, headers=H)
    mod._weekly_ai_kv_save(week, "batch", {"id": "msgbatch_test1", "state": "submitted", "n": 2, "ids": fake.ids})
    mod._weekly_ai_collect()
    check("読み直したコメントは承認が外れる (読んでから承認し直す)", not mod._weekly_ai_kv_load(week, "review").get("approved_at"))
    # 取り消した週: 終わった分の費用だけ記録し、コメントは使わない
    conn = mod.db(); c = conn.cursor()
    c.execute("SELECT COUNT(*) AS n FROM anthropic_usage_log WHERE kind = 'weekly_report_comment_batch'"); n0 = c.fetchone()["n"]; conn.close()
    before = json.dumps(mod._weekly_ai_kv_load(week, "comments"), ensure_ascii=False)
    mod._weekly_ai_kv_save(week, "batch", {"id": "msgbatch_test1", "state": "canceled", "n": 2, "ids": fake.ids})
    fake.results = {a: "ok", b: "ok"}
    cr = mod._weekly_ai_collect()
    conn = mod.db(); c = conn.cursor()
    c.execute("SELECT COUNT(*) AS n FROM anthropic_usage_log WHERE kind = 'weekly_report_comment_batch'"); n1 = c.fetchone()["n"]; conn.close()
    check("取り消した週も終わった分の費用を記録する (コメントは変えない)", cr.get("billed") and n1 == n0 + 2
          and json.dumps(mod._weekly_ai_kv_load(week, "comments"), ensure_ascii=False) == before, (cr, n0, n1))
    check("取り消した週の費用は 2 回数えない", mod._weekly_ai_collect().get("already") is True)
    # 頼む権利: 1 回だけ
    conn = mod.db(); c = conn.cursor(); c.execute("DELETE FROM kv_settings WHERE key = ?", (f"weekly_ai:{week}:batch",)); conn.commit(); conn.close()
    c1 = mod._weekly_ai_claim(week, False)
    c2 = mod._weekly_ai_claim(week, False)
    check("頼む権利は 1 つだけ (2 つのコンテナ・二度押しでも)", c1 is None and isinstance(c2, dict) and c2.get("state") == "submitting", (c1, c2))
    # 19:00 を過ぎた週は作らない・承認しない
    _sun1905 = _sun1630.replace(hour=19, minute=5)
    mod._weekly_ai_now = lambda: _sun1905
    n_created = len(fake.created)
    pr = mod._weekly_ai_prepare(force=True)
    check("送った後の週は頼まない (平日に押しても前の週のために作らない)", pr.get("state") == "sent_done" and len(fake.created) == n_created, pr)
    rr = client.post("/api/admin/weekly-ai-comments/action", json={"action": "approve"}, headers=H)
    g = client.get("/api/admin/weekly-ai-comments", headers=H).json()
    check("送った後の週は承認できない (409)・画面に sent_done", rr.status_code == 409 and g.get("sent_done") is True, (rr.status_code, g.get("sent_done")))
    check("読む: batch の ids (生徒の並び) は返さない", "ids" not in (g.get("batch") or {}))
    mod._weekly_ai_now = lambda: _sun1630
    # 演習 0 問 (学習記録だけ) の週は正答率を渡さない
    sys_, u0 = mod._weekly_ai_prompt({"grade": "高校1年", "hours": 2.0, "problems_done": 0, "accuracy": 0}, {}, None)
    check("演習 0 問の週は「正答率 0%」を渡さない", "正答率 0%" not in u0 and "アプリでの演習はなし" in u0, u0)
    check("家庭への依頼文とアプリの機能を勧めない指示", "ご家庭への依頼文" in sys_ and "勧めない" in sys_, sys_)
    check("上限を超えたら最後の「。」で切る",
          mod._weekly_ai_parse(json.dumps({"growth_points": ["あ" * 150 + "。" + "い" * 100, "う。"], "evaluation": "え。"}, ensure_ascii=False))["gp"][0].endswith("。"))

    print("\n[8] CEO の画面")
    html = open(os.path.join(REPO, "ceo.html"), encoding="utf-8").read()
    check("ハブのボタンとセクション", 'data-hub-target="weeklyAiSection"' in html and 'id="weeklyAiSection"' in html)
    check("関数を window に公開 (inline onclick から呼べる)", "window.waLoad = waLoad;" in html and "window.waAct = waAct;" in html)
    check("名前などは escape して出す", "_waE(it.name" in html and "_waE(it.evaluation)" in html)
    check("承認の前に確認ダイアログ", "confirm('今週の週次レポートを、新しい AI コメントで全員に送ります" in html)
    check("二度押しを止める (_waBusy)・送った週はボタンを隠す (sent_done)", "if (_waBusy) return;" in html and "d.sent_done" in html)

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
