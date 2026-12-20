#!/usr/bin/env python3
"""🧑‍🏫 AI 担任 (本番版・2026-12-10 塾長「本番側に移して」)。

固定する性質 (一時 SQLite・架空の生徒・AI は偽物 = 外部通信なし):
  [1] 設定: 既定は確認モード・対象が空なら何もしない・管理者だけ・数字でない番号は 400
  [2] 提案: 対象の生徒だけ・AI に名前を渡さない・Opus 5.5・候補の単元はレビュー済みの在庫と学年の区分から (AI は番号で選ぶだけ)
  [3] 確認モード: 考えただけでは何も届かない (メッセージ・ドリルなし) → ✔ で届く (アドバイス・ai_tannin のドリル) → もう一度 ✔ しても二重にならない
  [4] 決まり: 今日送ったら次の回は送らない・AI担任の未提出があれば問題を足さない・C 組 / AIなし枠には問題を出さない・禁止の言い方は捨てる
  [5] 自動 (live): 考えたその場で届く・前回から記録が増えていない生徒は 7 時以外の回で見ない
  [6] 画面: CEO の 🧑‍🏫 AI担任 (ハブ・セクション・関数の公開・escape)
実行: python3 scripts/health_check/test_ai_tannin.py   # exit 0 = PASS
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
from test_sapuri_lessons import load_main, make_student  # noqa: E402

FAILURES = []
ORIG_SEND_OK = None


def check(label, cond, detail=""):
    print(f"  {'✅' if cond else '❌'} {label}" + (f"  — {str(detail)[:300]}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(label)


def main():
    mod = load_main()
    mod.ANTHROPIC_API_KEY = "sk-test"
    from fastapi.testclient import TestClient
    client = TestClient(mod.app)
    AH = {"Authorization": "Bearer " + mod._sign_admin_token()["token"]}

    calls = []
    reply = {"v": {"advice": {"send": True, "trigger": "提出したドリルの振り返り",
                              "body": "時制のドリルを出してくれましたね。\n過去完了の使い分けが少しずつ安定してきています。\n今日はあなた向けに時制の10問を出しました。\n解き終わったら間違えた問題だけ解説を読み直してみてください。"},
                   "drill": {"pick": 0, "reason": "時制の正答率が低いため", "tip": "時を表す語に印をつける"}}}

    def fake(body, *, kind="chat", student_id=None, skip_light=False):
        calls.append({"body": body, "kind": kind, "student_id": student_id, "skip_light": skip_light})
        r = reply["v"]
        return {"content": [{"type": "text", "text": r if isinstance(r, str) else json.dumps(r, ensure_ascii=False)}], "model": "claude-opus-5-5"}
    mod._call_anthropic_safe = fake
    global ORIG_SEND_OK
    ORIG_SEND_OK = mod._ai_tannin_send_ok
    mod._ai_tannin_send_ok = lambda: True   # 実行する時刻に左右されないように (夜の止め方は [7] で確かめる)

    a = make_student(mod, "架空 一郎", "ichiro@example.invalid", grade="高校2年")
    c_sid = make_student(mod, "架空 三郎", "saburo@example.invalid", grade="高校2年")
    other = make_student(mod, "架空 対象外", "out@example.invalid", grade="高校2年")
    conn = mod.db(); c = conn.cursor()
    for i in range(30):
        c.execute("INSERT INTO grammar_questions (subject, unit, level, stem, choices, answer, explanation, source, active) "
                  "VALUES ('english', '時制', ?, ?, ?, 0, '解説', 'manual-drill-v1', 1)",
                  ("standard" if i < 20 else "basic", f"架空の時制の問題 {i} (   ).", json.dumps(["a", "b", "c", "d"])))
    for sid in (a, c_sid, other):
        c.execute("INSERT INTO student_weakness (student_id, subject, topic, question_count, qa_accuracy, qa_attempts) VALUES (?, 'english', '時制', 8, 0.4, 8)", (sid,))
    c.execute("UPDATE students SET ai_disabled = 1, ai_trial_until = NULL WHERE id = ?", (c_sid,))
    conn.commit(); conn.close()

    def msgs(sid):
        conn = mod.db(); c = conn.cursor()
        c.execute("SELECT COUNT(*) AS n FROM messages WHERE recipient_id = ? AND subject = ?", (sid, mod._AI_TANNIN_ADVICE_SUBJECT))
        n = c.fetchone()["n"]; conn.close(); return n

    def drills(sid):
        conn = mod.db(); c = conn.cursor()
        c.execute("SELECT COUNT(*) AS n FROM grammar_drill_assignments a JOIN grammar_drills d ON d.id = a.drill_id "
                  "WHERE a.student_id = ? AND d.created_by = 'ai_tannin'", (sid,))
        n = c.fetchone()["n"]; conn.close(); return n

    print("[1] 設定")
    g = client.get("/api/admin/ai-tannin", headers=AH).json()
    check("既定は確認モード・対象なし", g["cfg"]["mode"] == "review" and not any(g["cfg"]["targets"].values()), g.get("cfg"))
    r = mod._ai_tannin_run(hour=10, full=True)
    check("対象が空なら誰も見ない", r.get("looked") == 0 and not calls, r)
    check("管理者でなければ 401/403", client.get("/api/admin/ai-tannin").status_code in (401, 403))
    check("数字でない番号は 400", client.post("/api/admin/ai-tannin", headers=AH, json={"action": "save_cfg", "targets": {"A": ["abc"]}}).status_code == 400)
    r = client.post("/api/admin/ai-tannin", headers=AH, json={"action": "save_cfg", "mode": "review", "targets": {"A": [a], "C": [c_sid]}})
    check("保存できる", r.status_code == 200 and r.json()["cfg"]["targets"]["A"] == [a], r.text[:200])

    print("[2] 提案")
    r = mod._ai_tannin_run(hour=7)
    who = sorted(x["student_id"] for x in calls)
    check("対象の生徒だけ AI に聞く", who == sorted([a, c_sid]) and other not in who, who)
    blob = json.dumps([x["body"] for x in calls], ensure_ascii=False)
    check("名前・メールを渡さない", "架空" not in blob and "@example" not in blob)
    check("Opus 5.5・skip_light・kind=ai_tannin", all(x["body"]["model"] == "claude-opus-5-5" and x["skip_light"] and x["kind"] == "ai_tannin" for x in calls))
    ca = [x for x in calls if x["student_id"] == a][0]["body"]["messages"][0]["content"]
    cc = [x for x in calls if x["student_id"] == c_sid][0]["body"]["messages"][0]["content"]
    check("A 組には候補の単元 (時制) を渡す", "0: 英文法「時制」" in ca or "「時制」(この単元の正答率" in ca, ca[-600:])
    check("C 組 (AIなし枠) には問題を出さないと伝える", "今回は問題を出さない" in cc)
    run = mod._ai_tannin_kv_get(r["key"])
    ia = [x for x in run["items"] if x["sid"] == a][0]
    ic = [x for x in run["items"] if x["sid"] == c_sid][0]
    check("A 組の提案 = アドバイス + 時制のドリル (基礎+標準)", ia["advice"] and ia["drill"] and ia["drill"]["unit"] == "時制"
          and ia["drill"]["levels"] == ["basic", "standard"] and ia["drill"]["title"].startswith("🧑‍🏫"), ia)
    check("C 組の提案 = アドバイスだけ (AI が問題を選んでも捨てる)", ic["advice"] and ic["drill"] is None, ic)

    print("[3] 確認モード")
    check("考えただけでは何も届かない", msgs(a) == 0 and drills(a) == 0)
    idx_a = run["items"].index(ia)
    r = client.post("/api/admin/ai-tannin", headers=AH, json={"action": "approve", "key": r["key"], "idx": [idx_a]})
    res = r.json()["done"][0]["result"] if r.status_code == 200 else r.text
    check("✔ で届く (アドバイス・ai_tannin のドリル)", msgs(a) == 1 and drills(a) == 1 and str(res.get("drill", "")).startswith("sent"), res)
    conn = mod.db(); c = conn.cursor()
    c.execute("SELECT body FROM messages WHERE recipient_id = ? AND subject = ?", (a, mod._AI_TANNIN_ADVICE_SUBJECT))
    body_a = c.fetchone()["body"]; conn.close()
    check("問題を出せたときだけ、塾が「出しました（〆）」を書き足す", body_a.rstrip().split("\n")[-1].startswith("今日あなた向けに「時制」の問題を出しました（〆"), body_a)
    r2 = client.post("/api/admin/ai-tannin", headers=AH, json={"action": "approve", "key": run["key"], "idx": [idx_a]})
    check("もう一度 ✔ しても二重にならない", r2.status_code == 200 and r2.json()["done"] == [] and msgs(a) == 1 and drills(a) == 1, r2.text[:200])
    idx_c = run["items"].index(ic)
    client.post("/api/admin/ai-tannin", headers=AH, json={"action": "reject", "key": run["key"], "idx": [idx_c]})
    check("× は届けない", msgs(c_sid) == 0 and mod._ai_tannin_kv_get(run["key"])["items"][idx_c]["status"] == "rejected")

    print("[4] 決まり")
    n0 = len(calls)
    r = mod._ai_tannin_run(hour=10, full=True)
    check("今日送った・AI担任の未提出がある生徒には AI を呼ばない", all(x["student_id"] != a for x in calls[n0:]), [x["student_id"] for x in calls[n0:]])
    st = mod._ai_tannin_state(a)
    check("実行の直前にも確かめる (今日はもう送った)", mod._ai_tannin_execute({"sid": a, "advice": {"body": "x\ny" * 30, "trigger": ""}, "drill": None})["advice"] == "skipped:already_today", st)
    bad = mod._ai_tannin_parse({"content": [{"type": "text", "text": json.dumps({"advice": {"send": True, "body": "私は AI です。\n塾長に聞いてみてください。\nがんばりましょう。来週も見ます。"}, "drill": None}, ensure_ascii=False)}]}, 0, False, True)
    check("禁止の言い方 (AI・塾長) は捨てる", bad is not None and bad["advice"] is None, bad)
    for w in ("AI担任です。", "保護者の方にも", "他の生徒より"):
        p2 = mod._ai_tannin_parse({"content": [{"type": "text", "text": json.dumps({"advice": {"send": True, "body": w + "今日もよく取り組めていますね。\n間違えた問題を解き直しましょう。"}}, ensure_ascii=False)}]}, 0, False, True)
        check(f"禁止の言い方「{w}」も捨てる (日本語に続く AI も)", p2 is not None and p2["advice"] is None, p2)
    pick = mod._ai_tannin_parse({"content": [{"type": "text", "text": json.dumps({"advice": {"send": False}, "drill": {"pick": 5}}, ensure_ascii=False)}]}, 1, True, True)
    check("候補にない番号は捨てる", pick is not None and pick["drill"] is None, pick)

    print("[5] 自動 (live)")
    b = make_student(mod, "架空 二郎", "jiro@example.invalid", grade="高校1年")
    conn = mod.db(); c = conn.cursor()
    c.execute("INSERT INTO student_weakness (student_id, subject, topic, question_count, qa_accuracy, qa_attempts) VALUES (?, 'english', '時制', 8, 0.6, 8)", (b,))
    conn.commit(); conn.close()
    client.post("/api/admin/ai-tannin", headers=AH, json={"action": "save_cfg", "mode": "live", "targets": {"A": [a], "B": [b], "C": [c_sid]}})
    reply["v"]["drill"] = {"pick": 0, "reason": "時制", "tip": "注意"}
    r = mod._ai_tannin_run(hour=13)
    # 2026-12-17: 自動でも「初めて送る相手」は止めて ✔ 待ちに残す
    run13 = mod._ai_tannin_kv_get(r["key"]) or {}
    it13 = [x for x in run13.get("items") or [] if x["sid"] == b]
    check("live でも初めて送る相手は止める (✔ 待ち・理由つき・何も届かない)",
          msgs(b) == 0 and drills(b) == 0 and it13 and it13[0]["status"] == "proposed" and any("初めて" in h for h in it13[0].get("hold") or []),
          (msgs(b), drills(b), it13))
    n_before = len(calls)
    conn = mod.db(); c = conn.cursor()
    c.execute("INSERT INTO question_attempts (student_id, source, subject, topic, is_correct, created_at) VALUES (?, 'practice', 'english', '時制', 0, CURRENT_TIMESTAMP)", (b,))
    conn.commit(); conn.close()
    mod._ai_tannin_run(hour=15)
    check("止めた提案が ✔ 待ちのうちは、次の回でその子を考え直さない (待ちを積み上げない・AI を呼ばない)",
          all(x["student_id"] != b for x in calls[n_before:]), [x["student_id"] for x in calls[n_before:]])
    # 止めた提案を塾長が × にしたあとで、前のアドバイス (3 日前) がある状態にする
    client.post("/api/admin/ai-tannin", headers=AH, json={"action": "reject", "key": r["key"], "idx": [i for i, x in enumerate(run13.get("items") or []) if x["sid"] == b]})
    conn = mod.db(); c = conn.cursor()
    c.execute("INSERT INTO messages (sender_type, recipient_type, recipient_id, subject, body, sent_via, created_at) "
              "VALUES ('admin', 'student', ?, ?, '前のアドバイス', 'in_app', datetime('now', '-3 days'))", (b, mod._AI_TANNIN_ADVICE_SUBJECT))
    c.execute("INSERT INTO question_attempts (student_id, source, subject, topic, is_correct, created_at) VALUES (?, 'practice', 'english', '時制', 1, CURRENT_TIMESTAMP)", (b,))
    conn.commit(); conn.close()
    r = mod._ai_tannin_run(hour=14)
    check("live は考えたその場で届く (前に送ったことがある・文面と問題が合う・止める理由なし)", msgs(b) == 2 and drills(b) == 1, (msgs(b), drills(b), r))
    run14 = mod._ai_tannin_kv_get(r["key"]) or {}
    check("自動で届けた分も回の記録に残る (status=done・auto・result)",
          any(x["sid"] == b and x["status"] == "done" and x.get("auto") and (x.get("result") or {}).get("advice") == "sent" for x in run14.get("items") or []), run14)
    n0 = len(calls)
    mod._ai_tannin_run(hour=16)
    check("記録が増えていない生徒は 7 時以外の回で見ない", len(calls) == n0, [x["student_id"] for x in calls[n0:]])
    client.post("/api/admin/ai-tannin", headers=AH, json={"action": "save_cfg", "mode": "off"})
    client.post("/api/admin/ai-tannin", headers=AH, json={"action": "save_cfg", "mode": "review"})
    j = mod._ai_tannin_jst_now()
    mod._ai_tannin_kv_set(f"ai_tannin:run:{j.date().isoformat()}:{j.hour:02d}", {"items": []})
    check("同じ時刻の回があれば run_now は 409 (二度押しで二重に考えない)", client.post("/api/admin/ai-tannin", headers=AH, json={"action": "run_now"}).status_code == 409)
    old = "ai_tannin:run:2000-01-01:07"
    mod._ai_tannin_kv_set(old, {"items": [{"sid": b, "group": "A", "status": "proposed", "advice": {"body": "x\ny", "trigger": ""}, "drill": None}]})
    check("前の日の提案は届けられない (409)", client.post("/api/admin/ai-tannin", headers=AH, json={"action": "approve", "key": old, "idx": [0]}).status_code == 409)
    check("parts が配列でなければ 400", client.post("/api/admin/ai-tannin", headers=AH, json={"action": "reject", "key": old, "idx": [0], "parts": "advice"}).status_code == 400)
    client.post("/api/admin/ai-tannin", headers=AH, json={"action": "save_cfg", "mode": "off"})
    check("停止中は run_now が 409", client.post("/api/admin/ai-tannin", headers=AH, json={"action": "run_now"}).status_code == 409)

    print("[8] 自動のときに塾長へ回すもの (2026-12-17)")
    st_ok = {"advice_total": 3, "last_advice_at": None, "last_activity_at": None, "recent_drills": []}
    import datetime as _dt
    def ago(h):
        return (_dt.datetime.utcnow() - _dt.timedelta(hours=h)).strftime("%Y-%m-%d %H:%M:%S")
    st_ok["last_activity_at"] = ago(20)
    st_ok["last_advice_at"] = ago(24 * 4)
    # 12/17 16:02 の本番の提案 (#25312): 問題は「否定・倒置」・文面は接続詞の while の話
    real = {"advice": {"body": "12/1に届いた接続詞の10問、11/28の3/10から5/10まで上がりましたね。提出まで続けられているのがとても心強いです。\n12/16に届いた接続詞の10問は、まず while が出てくる問題から先に解いてみましょう。いま一番取りこぼしやすいのは「〜する間に」の時の while です。\nヒントを1つ足すと、while の後ろが「was 〜ing」のような進行形になっていたら、時の意味のことが多いです。\n解き終わったら、while の問題で「時」か「対比」かを正しく決められたかを、解説で1問ずつ確かめてみてください。",
                       "trigger": "接続詞3→5/10に上昇・新ドリル未提出"},
            "drill": {"subject": "english", "unit": "否定・倒置"}}
    h = mod._ai_tannin_hold_reasons(real, st_ok)
    check("#25312 の待ち (否定・倒置の問題に while の文面) は「文面と問題が合っていない」で止まる", any("合っていない" in x for x in h), h)
    good = {"advice": {"body": "比較の10問、6/10から8/10に上がりましたね。\nいま一番効くのは否定・倒置です。文頭の否定語のあとの語順を確かめましょう。\n解き終わったら間違えた問題の解説を読みましょう。", "trigger": "比較が伸びた"},
            "drill": {"subject": "english", "unit": "否定・倒置"}}
    check("問題の単元が文面に出ていれば止めない", mod._ai_tannin_hold_reasons(good, st_ok) == [], mod._ai_tannin_hold_reasons(good, st_ok))
    check("問題だけ (文面なし) は止めない", mod._ai_tannin_hold_reasons({"advice": None, "drill": {"unit": "時制"}}, st_ok) == [])
    check("「化学基礎 酸塩基」は「酸塩基」が文面にあれば合う",
          mod._ai_tannin_hold_reasons({"advice": {"body": "酸塩基の中和の計算を1問ずつ確かめましょう。\nよくできています。", "trigger": ""}, "drill": {"unit": "化学基礎 酸塩基"}}, st_ok) == [])
    def one(body, st=None, trig=""):
        return mod._ai_tannin_hold_reasons({"advice": {"body": body, "trigger": trig}, "drill": None}, st or st_ok)
    base = "時制の10問、よくできていました。\n間違えた問題を解き直しましょう。"
    check("ふつうのアドバイスは止めない", one(base) == [], one(base))
    check("保護者にふれると止める", any("保護者" in x for x in one(base + "\nおうちの方にも見せてみてください。")))
    check("退塾・料金・クレームにふれると止める", any("退塾" in x for x in one(base, trig="月謝の話が出ていた")))
    check("成績が下がったことにふれると止める", any("下がった" in x for x in one("模試の英語が10点下がってしまいましたね。\n時制から見直しましょう。")))
    st_rest = dict(st_ok, last_activity_at=ago(24 * 9))
    check("9 日休んでいて文面が休みにふれると止める", any("休んで" in x for x in one("しばらく間が空きましたね。\n1問だけ開いてみましょう。", st_rest)))
    check("3 日の間で「間が空いて」は止めない (短い休み)", one("少し間が空いていますね。\n1問だけ開いてみましょう。", dict(st_ok, last_activity_at=ago(24 * 3)) ) == [])
    check("15 日休んでいれば文面にかかわらず止める", any("長く休んでいる" in x for x in one(base, dict(st_ok, last_activity_at=ago(24 * 15)))))
    check("初めて送る相手は止める", any("初めて" in x for x in one(base, dict(st_ok, advice_total=0))))
    check("前のアドバイスから 48 時間たっていなければ止める", any("続けて" in x for x in one(base, dict(st_ok, last_advice_at=ago(30)))))
    check("前のアドバイスから 3 日たっていれば止めない", one(base, dict(st_ok, last_advice_at=ago(72))) == [])
    check("問題が付かないのに「今日〜を出しました」は止める", any("今日届く問題がない" in x for x in one("今日あなた向けに時制の10問を出しました。\nがんばりましょう。")))
    check("今日届いた問題があれば「今日届いた」は止めない",
          one("今日届いた時制のドリルを解いてみましょう。\nよくできています。", dict(st_ok, recent_drills=[{"assigned": mod._ai_tannin_jst_now().date().isoformat()}])) == [])
    def snap():
        conn = mod.db(); c = conn.cursor()
        c.execute("SELECT key, value FROM kv_settings ORDER BY key"); kv = [tuple(x) for x in c.fetchall()]
        c.execute("SELECT COUNT(*) AS n FROM messages"); nm = c.fetchone()["n"]
        c.execute("SELECT COUNT(*) AS n FROM grammar_drill_assignments"); nd = c.fetchone()["n"]
        conn.close(); return kv, nm, nd
    j = mod._ai_tannin_jst_now()
    pkey = f"ai_tannin:run:{j.date().isoformat()}:05"
    mod._ai_tannin_kv_set(pkey, {"key": pkey, "items": [dict(real, sid=b, group="A", status="proposed"), dict(good, sid=b, group="A", status="done")]})
    mod._ai_tannin_kv_set("ai_tannin:runs", (mod._ai_tannin_kv_get("ai_tannin:runs", []) or []) + [pkey])
    before = snap()
    def dh(body, unit):
        return mod._ai_tannin_hold_reasons({"advice": {"body": body, "trigger": ""}, "drill": {"unit": unit}}, st_ok)
    check("「名詞・代名詞」の問題に「関係代名詞」の文面は合わない (短い語が別の単元名に当たっても数えない)",
          any("合っていない" in x for x in dh("関係代名詞の which を見直しましょう。\nよくできています。", "名詞・代名詞")))
    check("「形容詞・副詞」の問題に「関係副詞」の文面は合わない", any("合っていない" in x for x in dh("関係副詞の where を確かめましょう。\nいい調子です。", "形容詞・副詞")))
    check("「分詞」の問題に「分詞構文」だけの文面は合わない", any("合っていない" in x for x in dh("分詞構文の主語を確かめましょう。\nいい調子です。", "分詞")))
    check("「名詞・代名詞」の問題に「代名詞」の文面は合う", dh("代名詞の it と one の使い分けを見直しましょう。\nいい調子です。", "名詞・代名詞") == [])
    check("「長文 Lv.1」の問題に「長文」の文面は合う", dh("長文の段落ごとの要点を一言でまとめましょう。\nいい調子です。", "長文 Lv.1") == [])
    check("問題だけ (文面なし) でも初めての相手は止める",
          any("初めて" in x for x in mod._ai_tannin_hold_reasons({"advice": None, "drill": {"unit": "時制"}}, dict(st_ok, advice_total=0, tannin_total=0))))
    check("問題だけでも、前の問題から 48 時間たっていなければ止める",
          any("続けて" in x for x in mod._ai_tannin_hold_reasons({"advice": None, "drill": {"unit": "時制"}}, dict(st_ok, last_tannin_at=ago(10)))))
    check("演習・提出の記録がなければ止める", any("記録がない" in x for x in one(base, dict(st_ok, last_activity_at=None, last_done_at=None))))
    check("ドリルの提出 (last_done_at) も演習の記録に数える", one(base, dict(st_ok, last_activity_at=None, last_done_at=ago(30))) == [])
    check("「本日、〜の問題を用意しました」(問題なし) も止める", any("今日届く問題がない" in x for x in one("本日、関係詞の問題を用意しました。\nがんばりましょう。")))
    check("「正答率が落ちました」「再開」も止める (9 日休み)", any("下がった" in x for x in one("正答率が先週より落ちました。\n見直しましょう。"))
          and any("休んで" in x for x in one("また今日から再開しましょう。\n1問だけ。", st_rest)))
    check("「家庭学習」「納得できるまで」「時間がない日」では止めない (9 日休みでも)",
          one("家庭学習の時間を毎日10分。\n納得できるまで解説を読もう。\n時間がない日は3問だけ。", dict(st_ok, last_activity_at=ago(24 * 9))) == [],
          one("家庭学習の時間を毎日10分。\n納得できるまで解説を読もう。\n時間がない日は3問だけ。", dict(st_ok, last_activity_at=ago(24 * 9))))
    pv = client.post("/api/admin/ai-tannin", headers=AH, json={"action": "preview", "days": 3})
    pj = pv.json() if pv.status_code == 200 else {}
    check("試しの仕分け (preview) は 200・件数と理由を返す", pv.status_code == 200 and "items" in pj and pj["auto"] + pj["hold"] == len(pj["items"]), pv.text[:200])
    mine = [x for x in pj.get("items") or [] if x["key"] == pkey]
    check("preview は ✔ 待ちの提案だけを試す・#25312 型は止める", len(mine) == 1 and any("合っていない" in h for h in mine[0]["hold"]), mine)
    check("preview は何も書かない (kv・メッセージ・ドリルが変わらない)", snap() == before)
    check("preview は管理者だけ", client.post("/api/admin/ai-tannin", json={"action": "preview"}).status_code in (401, 403))
    na = msgs(b)
    rr = client.post("/api/admin/ai-tannin", headers=AH, json={"action": "approve", "key": pkey, "idx": [0], "parts": ["advice"]})
    check("止めた提案も塾長が ✔ すれば (点検を通さずに) 実行に進む", rr.status_code == 200 and (rr.json().get("done") or [{}])[0].get("status") == "done", rr.text[:300])
    src_html = open(os.path.join(REPO, "ceo.html"), encoding="utf-8").read()
    check("CEO に止めた理由を出す (escape して)", "塾長の判断が要る" in src_html and "it.hold.map(_atE)" in src_html)

    print("[7] 細かい決まり")
    def setcfg(mode, **tg):
        client.post("/api/admin/ai-tannin", headers=AH, json={"action": "save_cfg", "mode": mode, "targets": tg})
    def weak_(sid, subj="english", topic="時制", acc=0.4):
        conn = mod.db(); c = conn.cursor()
        c.execute("INSERT INTO student_weakness (student_id, subject, topic, question_count, qa_accuracy, qa_attempts) VALUES (?, ?, ?, 8, ?, 8)", (sid, subj, topic, acc))
        conn.commit(); conn.close()
    reply["v"] = {"advice": {"send": True, "trigger": "t", "body": "時制のドリルを出してくれましたね。\n今日は時を表す語に印をつけてから解いてみてください。\n次は解き直しの結果を一緒に見ましょう。"},
                  "drill": {"pick": 0, "reason": "r", "tip": "t"}}
    c2 = make_student(mod, "架空 四郎", "shiro@example.invalid", grade="高校2年"); weak_(c2)
    inv = mod._ai_tannin_inventory()
    it = mod._ai_tannin_plan_student(c2, "C", inv)
    check("C 組は AIあり でも問題を出さない", it is not None and it["drill"] is None and it["advice"], it)
    it = mod._ai_tannin_plan_student(c2, "A", inv)
    check("(同じ子を A にすれば問題が出る = 上の確認が効いている)", it is not None and it["drill"] is not None, it)
    ju = make_student(mod, "架空 五郎", "goro@example.invalid", grade="中学2年"); weak_(ju)
    check("中学生に高校の英文法の単元を候補にしない (学年の区分)", mod._ai_tannin_drill_candidates(ju, mod._ai_tannin_state(ju), inv) == [])
    conn = mod.db(); c = conn.cursor()
    for i in range(9):
        c.execute("INSERT INTO grammar_questions (subject, unit, level, stem, choices, answer, explanation, source, active) "
                  "VALUES ('english', '比較', 'standard', ?, ?, 0, '解説', 'manual-drill-v1', 1)", (f"架空の比較 {i} (  ).", json.dumps(["a", "b", "c", "d"])))
    conn.commit(); conn.close()
    lo = make_student(mod, "架空 六郎", "roku@example.invalid", grade="高校2年"); weak_(lo, topic="比較", acc=0.6)
    check("在庫が 10 問に満たない単元は候補にしない", mod._ai_tannin_drill_candidates(lo, mod._ai_tannin_state(lo), mod._ai_tannin_inventory()) == [])
    check("正答率でレベルを分ける (0.5 / 0.75 の境目・英検)", mod._ai_tannin_levels(0.49, "english") == ["basic", "standard"]
          and mod._ai_tannin_levels(0.5, "english") == ["standard"] and mod._ai_tannin_levels(0.75, "english") == ["standard", "advanced"]
          and mod._ai_tannin_levels(0.2, "eiken") == ["standard"])
    gone = make_student(mod, "架空 七郎", "nana@example.invalid", grade="高校2年"); weak_(gone)
    conn = mod.db(); c = conn.cursor(); c.execute("UPDATE students SET status = 'canceled' WHERE id = ?", (gone,)); conn.commit(); conn.close()
    n0 = len(calls)
    check("在籍していない生徒は考えない", mod._ai_tannin_plan_student(gone, "A", inv) is None and len(calls) == n0)
    check("在籍していない生徒には実行しない", mod._ai_tannin_execute({"sid": gone, "advice": {"body": "a\nb", "trigger": ""}, "drill": None})["advice"].startswith("skipped"))
    dr = {"subject": "english", "unit": "時制", "levels": ["standard"], "passage": False, "title": "🧑‍🏫 時制（あなた向け・10問・〆1/1）"}
    od = make_student(mod, "架空 古い", "old@example.invalid", grade="高校2年"); weak_(od)
    mod._ai_tannin_execute({"sid": od, "advice": None, "drill": dr})
    conn = mod.db(); c = conn.cursor()
    c.execute("UPDATE grammar_drill_assignments SET assigned_at = ? WHERE student_id = ?",
              ((mod.datetime.now(mod.timezone.utc) - mod.timedelta(days=30)).strftime("%Y-%m-%d %H:%M:%S"), od))
    conn.commit(); conn.close()
    sto = mod._ai_tannin_state(od)
    check("30 日前の AI担任の未提出も数える (古くても足さない)", sto["tannin_open"] == 1 and sto["open14"] == 0, sto)
    check("同じ単元の未提出がある単元は候補にしない", mod._ai_tannin_drill_candidates(od, sto, inv) == [])
    p3 = mod._ai_tannin_parse({"content": [{"type": "text", "text": json.dumps({"advice": {"send": True, "body": "現在完了の宿題（ID1095）を出しましょう。\n最初の3問だけで大丈夫です。"}}, ensure_ascii=False)}]}, 0, False, True)
    check("ドリルの ID を書いた本文は捨てる", p3 is not None and p3["advice"] is None, p3)
    check("実行の直前: AI担任の未提出があれば配らない", mod._ai_tannin_execute({"sid": a, "advice": None, "drill": dr})["drill"] == "skipped:rules")
    check("実行の直前: 学年の区分が違えば配らない", mod._ai_tannin_execute({"sid": ju, "advice": None, "drill": dr})["drill"] == "skipped:rules")
    # LINE: 月の上限 1000 通未満なら、この回に問題を配った子だけ
    pushes = []
    mod.LINE_CHANNEL_ACCESS_TOKEN = "test"
    mod._admin_message_line_push = lambda sid, subj, body: pushes.append(sid) or "sent"
    mod._line_quota_status = lambda force=False: {"type": "limited", "limit": 200, "used": 0, "remaining": 200}
    l1 = make_student(mod, "架空 八郎", "hachi@example.invalid", grade="高校2年")
    r1 = mod._ai_tannin_execute({"sid": l1, "advice": {"body": "x\ny", "trigger": ""}, "drill": None})
    check("上限 200 通: アドバイスだけの子には LINE を送らない", r1["advice"] == "sent" and l1 not in pushes, r1)
    l2 = make_student(mod, "架空 九郎", "kyu@example.invalid", grade="高校2年")
    r2 = mod._ai_tannin_execute({"sid": l2, "advice": {"body": "x\ny", "trigger": ""}, "drill": dr})
    check("上限 200 通: 問題を配った子には送る", str(r2["drill"]).startswith("sent") and l2 in pushes, r2)
    mod._line_quota_status = lambda force=False: {"type": "limited", "limit": 5000, "used": 0, "remaining": 5000}
    l3 = make_student(mod, "架空 十郎", "ju@example.invalid", grade="高校2年")
    mod._ai_tannin_execute({"sid": l3, "advice": {"body": "x\ny", "trigger": ""}, "drill": None})
    check("上限 1000 通以上: アドバイスだけの子にも送る", l3 in pushes)
    # 前回から記録が増えていない生徒は 7 時以外の回で見ない (送れる状態の子で)
    fp = make_student(mod, "架空 十一", "fp@example.invalid", grade="高校2年")
    reply["v"] = {"advice": {"send": False}, "drill": None}
    setcfg("review", A=[fp])
    n0 = len(calls); mod._ai_tannin_run(hour=10)
    n1 = len(calls); mod._ai_tannin_run(hour=13)
    n2 = len(calls)
    conn = mod.db(); c = conn.cursor()
    c.execute("INSERT INTO question_attempts (student_id, source, subject, topic, is_correct) VALUES (?, 'practice', 'english', '時制', 1)", (fp,))
    conn.commit(); conn.close()
    mod._ai_tannin_run(hour=16); n3 = len(calls)
    check("記録が増えていなければ見ない・増えたら見る", n1 - n0 == 1 and n2 == n1 and n3 - n2 == 1, (n0, n1, n2, n3))
    # 1 回の上限
    reply["v"] = {"advice": {"send": True, "trigger": "t", "body": "今日もよく取り組めていますね。\n間違えた問題だけ解き直してみましょう。\n次回その結果を見ます。"}, "drill": None}
    mod._AI_TANNIN_MAX_ADVICE = 1
    many = [make_student(mod, f"架空 上限{i}", f"cap{i}@example.invalid", grade="高校2年") for i in range(3)]
    setcfg("review", C=many)
    r = mod._ai_tannin_run(hour=19, full=True)
    fps = mod._ai_tannin_kv_get("ai_tannin:fp", {})
    check("1 回のアドバイスの上限を守る", r.get("advice") == 1 and len(mod._ai_tannin_kv_get(r["key"])["items"]) == 1, r)
    check("上限で落とした子は「見た」にしない (次の回でもう一度見る)", sum(1 for x in many if str(x) in fps) == 1, [str(x) in fps for x in many])
    check("同じ回は 1 つのコンテナだけが回す (2 回目の定期実行は claimed)", mod._ai_tannin_run(hour=19, source="scheduled").get("ok")
          and mod._ai_tannin_run(hour=19, source="scheduled").get("reason") == "claimed")
    mod._AI_TANNIN_MAX_ADVICE = 15

    real_now, stub_ok = mod._ai_tannin_jst_now, mod._ai_tannin_send_ok
    night = make_student(mod, "架空 夜", "night@example.invalid", grade="高校2年")
    mod._ai_tannin_jst_now = lambda: real_now().replace(hour=23)
    mod._ai_tannin_send_ok = ORIG_SEND_OK
    try:
        rn = mod._ai_tannin_execute({"sid": night, "advice": {"body": "x\ny", "trigger": ""}, "drill": None})
    finally:
        mod._ai_tannin_jst_now, mod._ai_tannin_send_ok = real_now, stub_ok
    check("夜 (23 時) は届けない", rn.get("advice") == "skipped:night" and msgs(night) == 0, rn)

    jd = mod._ai_tannin_jst_day
    check("AI に渡す日付は日本時間 (朝 5:30 JST の配信 = UTC 前日 20:30 を当日にする)",
          jd("2026-12-09 20:30:00.214085") == "2026-12-10" and jd("2026-12-09T14:59:59") == "2026-12-09"
          and jd("2026-12-09 15:00:00") == "2026-12-10" and jd("2026-12-09") == "2026-12-09" and jd(None) is None
          and jd(mod.datetime(2026, 11, 27, 21, 0)) == "2026-11-28", [jd("2026-12-09 20:30:00.214085")])
    src = open(os.path.join(REPO, "server", "main.py"), encoding="utf-8").read()
    _seg = src[src.index("def _ai_tannin_state"):src.index("def _ai_tannin_inventory")]
    check("状態の日付を UTC のまま切らない", "at[:10]" not in _seg and ')[:10] if x and x["m"]' not in _seg)

    print("[9] 生徒ごとの方針 (2026-12-20)")
    setcfg("live", A=[a], C=[c_sid])
    conn = mod.db(); c = conn.cursor()
    for unit in ("2級 単語", "準1級 単語", "準2級 単語"):
        for i in range(12):
            c.execute("INSERT INTO grammar_questions (subject, unit, level, stem, choices, answer, explanation, source, active) "
                      "VALUES ('eiken', ?, 'standard', ?, ?, 0, '解説', 'eiken2-vocab-v1', 1)",
                      (unit, f"架空の {unit} {i} (  ).", json.dumps(["a", "b", "c", "d"])))
    conn.commit(); conn.close()
    pol = make_student(mod, "架空 方針", "pol@example.invalid", grade="高校2年")
    weak_(pol, "eiken", "2級 単語", 0.2); weak_(pol, "english", "時制", 0.4)
    inv9 = mod._ai_tannin_inventory()
    units = lambda: [x["unit"] for x in mod._ai_tannin_drill_candidates(pol, mod._ai_tannin_state(pol), inv9)]
    check("方針がなければ 2級 も候補 (下の確認が効いている)", units() == ["2級 単語", "時制"], units())
    P = lambda **k: client.post("/api/admin/ai-tannin", headers=AH, json={"action": "save_student", **k})
    r = P(student_id=pol, note="英検は準2級の取得を先にする。\n2級はすすめない。", block_units=["2級", "準1級"])
    check("方針を保存できる", r.status_code == 200 and r.json()["student"] == {"note": "英検は準2級の取得を先にする。 2級はすすめない。", "block_units": ["2級", "準1級"]}, r.text[:200])
    check("2級 は候補から外れ、英文法は残る", units() == ["時制"], units())
    P9 = mod._ai_tannin_student_policy(pol)
    check("「2級」は 準2級 に当たらない", not mod._ai_tannin_unit_blocked("準2級 単語", P9) and mod._ai_tannin_unit_blocked("2級 長文空所補充", P9)
          and mod._ai_tannin_unit_blocked("準1級 単語", P9))
    n0 = len(calls)
    mod._ai_tannin_plan_student(pol, "A", inv9)
    check("方針を AI に渡す", len(calls) == n0 + 1 and "英検は準2級の取得を先にする" in calls[-1]["body"]["messages"][0]["content"])
    ot = make_student(mod, "架空 ほか", "ot@example.invalid", grade="高校2年"); weak_(ot)
    mod._ai_tannin_plan_student(ot, "A", inv9)
    check("ほかの生徒には渡さない", "この生徒の方針" not in calls[-1]["body"]["messages"][0]["content"])
    ex = mod._ai_tannin_execute({"sid": pol, "advice": None, "drill": {"subject": "eiken", "unit": "2級 単語", "levels": ["standard"], "passage": False, "title": "x"}})
    check("前に作った 2級 の提案も、届ける直前に止まる", ex["drill"] == "skipped:rules" and drills(pol) == 0, ex)
    setcfg("review", A=[a, pol])
    cf = client.get("/api/admin/ai-tannin", headers=AH).json()["cfg"]
    check("CEO で対象やモードを保存しても方針は消えない", str(pol) in cf["students"] and cf["mode"] == "review", cf)
    P(student_id=ot, note="n")
    cf = mod._ai_tannin_cfg()
    check("方針の保存は mode・対象・ほかの生徒の方針を変えない", cf["mode"] == "review" and cf["targets"]["A"] == sorted([a, pol]) and set(cf["students"]) == {str(pol), str(ot)}, cf)
    check("番号なし・形の違う指定は 400", P(note="x").status_code == 400 and P(student_id=pol, block_units="2級").status_code == 400)
    check("方針の保存は管理者だけ", client.post("/api/admin/ai-tannin", json={"action": "save_student", "student_id": pol}).status_code in (401, 403))
    P(student_id=pol)
    check("空で保存すると外れる", str(pol) not in mod._ai_tannin_cfg()["students"] and "2級 単語" in units())

    print("[6] 画面")
    html = open(os.path.join(REPO, "ceo.html"), encoding="utf-8").read()
    check("ハブのボタン・セクション・関数の公開", 'data-hub-target="aiTanninSection"' in html and 'id="aiTanninSection"' in html
          and "window.atLoad = atLoad" in html)
    check("ボタンは data 属性で持つ (onclick に key を埋め込まない)", 'data-at-act="approve"' in html and 'onclick="atAct' not in html)
    check("本文・名前は escape して出す", "_atE(it.advice.body)" in html and "_atE(who.name || '')" in html)

    print("\nRESULT:", "PASS" if not FAILURES else f"FAIL ({len(FAILURES)})")
    sys.exit(1 if FAILURES else 0)


if __name__ == "__main__":
    main()
