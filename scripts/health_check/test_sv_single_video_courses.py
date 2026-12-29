#!/usr/bin/env python3
"""🎞 単品の動画講座 (SV_COURSES: 英検準2級 過去問 ek2・難関大 英語長文 nr・難関大 英作文 nw・現代文読解 gd) の回帰テスト。
in-process・一時 SQLite。Stripe は偽物、メールは記録器 (ネットワーク不要)。難関大 英文解釈 (test_ej_eikaishaku_course.py) と同じ見方を、講座ごとにくり返す。

  A. 講座の表: キー・タグ・ページが重ならない。塾長が決めた値 (ek2 = 2,980円・5か月・18本)
  B. 決済の入口: 値段が未決・受付日の前・動画がそろう前は閉じる。撮り直しの二重登録で数えまちがえない
  C. 記録: 1 行・案内メール・再送で増えない・テストモードは記録しない・知らない plan は塾長へ・月額講座はそのまま
  D. 視聴ページ: 買った講座だけ見える・期限は講座ごと・期限の翌日から見られない
  E. 二重払い / F. 返金・管理 API・CEO / G. 署名付き webhook (stripe 11.x) / H. 画面と表記 / X. 講座どうしの独立
"""
import base64
import datetime
import hashlib
import hmac
import importlib.util
import json
import os
import re
import sys
import tempfile
import time
import urllib.parse

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MAIN_PY = os.path.join(REPO, "server", "main.py")
sys.path.insert(0, os.path.join(REPO, "server"))
FAILURES = []


def check(label, cond, detail=""):
    print(f"  {'✅' if cond else '❌'} {label}" + (f"  — {str(detail)[:400]}" if (detail and not cond) else ""))
    if not cond:
        FAILURES.append(label)


def load_main():
    tmpdb = os.path.join(tempfile.mkdtemp(prefix="sv_"), "test.db")
    os.environ.update({
        "DB_PATH": tmpdb, "DATABASE_URL": "", "STRIPE_SECRET_KEY": "sk_test_dummy_for_sv", "STRIPE_WEBHOOK_SECRET": "",
        "MONITORING_ENABLED": "0", "POST_DEPLOY_SMOKE_ENABLED": "0", "EXAM_QUESTIONS_ENABLED": "0",
        "RESEND_API_KEY": "re_dummy", "BASE_URL": "https://example.invalid", "WINTER_SITE_URL": "https://site.example.invalid",
        "EK2_SALES_FROM": "", "NR_SALES_FROM": "", "NW_SALES_FROM": "", "GD_SALES_FROM": "", "NH_SALES_FROM": "", "MT_SALES_FROM": "", "NHMT_SALES_FROM": "",
    })
    spec = importlib.util.spec_from_file_location("aijuku_main_sv", MAIN_PY)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    mod.init_db()
    return mod


def admin_token(mod, hours=1):
    exp = int((datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=hours)).timestamp())
    sig = hmac.new(mod.MAGIC_LINK_SECRET.encode(), f"admin.{exp}".encode(), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode(f"admin.{exp}.{sig}".encode()).decode().rstrip("=")


class FakeStripe:
    def __init__(self):
        self.created = []
        self.fail = False
        outer = self

        class _Session:
            @staticmethod
            def create(**kw):
                if outer.fail:
                    raise RuntimeError("stripe down")
                outer.created.append(kw)
                return {"id": f"cs_test_{len(outer.created)}", "url": f"https://checkout.stripe.com/c/pay/cs_test_{len(outer.created)}"}

            @staticmethod
            def list(**kw):
                return {"data": []}

        class _Checkout:
            Session = _Session
        self.checkout = _Checkout


def read(rel):
    with open(os.path.join(REPO, rel), encoding="utf-8") as f:
        return f.read()


def main():
    mod = load_main()
    from fastapi.testclient import TestClient
    client = TestClient(mod.app)
    print("🎞 単品の動画講座 回帰テスト")
    mod._course_fetch_from_stripe = lambda email, customer_id="": (
        {"courses": ["bunpo"], "customer_id": "cus_m1", "name": "月額 花子", "found": True} if email.startswith("monthly")
        else {"courses": [], "customer_id": "", "name": "", "found": False})
    MAILS = []
    mod._course_send_email = lambda to, subject, body: (MAILS.append({"to": to, "subject": subject, "body": body}) or {"sent": True, "resend_id": "re_x"})
    mod._email_rate_limit = lambda *a, **k: None
    mod._check_rate_limit_ip = lambda *a, **k: None   # 3 講座分を続けて叩くため (メール単位の制限は残す)
    fake = FakeStripe()
    _orig_get_stripe = mod.get_stripe
    mod.get_stripe = lambda: fake
    ADMIN = {"Authorization": "Bearer " + admin_token(mod)}
    OWNER = mod.COURSE_CONTACT_EMAIL
    msrc, legal, app_js, cvh = read("server/main.py"), read("legal.html"), read("payment/app.js"), read("course-videos.html")
    am = mod._ep1_add_months

    def set_today(d):
        mod._winter_today = lambda: d
        mod._course_today_jst = lambda: d
    def sql(q, args=()):
        conn = mod.db()
        try:
            c = conn.cursor(); c.execute(q, args)
            rows = c.fetchall() if q.lstrip().upper().startswith("SELECT") else []
            conn.commit()
        finally:
            conn.close()
        return rows
    def add(title, yid, pub, key):
        r = client.post("/api/admin/course/videos", headers=ADMIN, json={"course_key": key, "title": title, "youtube_url": "https://youtu.be/" + yid, "publish_date": pub, "notify": False, "material_url": "https://drive.google.com/drive/folders/TESTFOLDER"})
        assert r.status_code == 200, r.text[:200]

    # ---- A. 講座の表 ----
    CS = mod.SV_COURSES
    others = [mod.EP1_COURSE_KEY, mod.EP2_COURSE_KEY, mod.EG2_COURSE_KEY, mod.HM1_COURSE_KEY, mod.HM2_COURSE_KEY, mod.EJ_COURSE_KEY, mod.RS1_COURSE_KEY]
    othertags = [mod.EP1_SYSTEM_TAG, mod.EP2_SYSTEM_TAG, mod.EG2_SYSTEM_TAG, mod.HM1_SYSTEM_TAG, mod.HM2_SYSTEM_TAG, mod.EJ_SYSTEM_TAG, mod.RS1_SYSTEM_TAG,
                 mod.NM_SYSTEM_TAG, mod.KT_SYSTEM_TAG, mod.WINTER_SYSTEM_TAG, mod.COURSE_SYSTEM_TAG]
    check("A1. 10 講座・code が表の鍵と同じ", list(CS) == ["ek2", "nr", "nw", "gd", "nh", "mt", "nhmt", "ph", "ch", "phch"] and all(k == v.code for k, v in CS.items()))
    SET = CS["nhmt"]
    nh_, mt_ = CS["nh"], CS["mt"]
    check("A1b. 日本史 完全版・数学 例題解説・セットは塾長の決定どおり (29,800／19,800／44,800円・5か月・質問は公式LINE・PDF つき)",
          [(x.price, x.months, x.price_fixed, bool(x.ask_word), x.needs_material) for x in (nh_, mt_, SET)] == [(29800, 5, True, True, True), (19800, 5, True, True, True), (44800, 5, True, True, True)])
    check("A1c. 日本史は60回・数学は122本 (数学Ⅰ28・A14・Ⅱ65・B15)・セットは中身の合計", nh_.total == 60 and mt_.total == 122 and SET.total == 182
          and [sum(mod._SV_MT_PARTS[k]) for k in ("I", "A", "II", "B")] == [28, 14, 65, 15])
    um = mod._sv_unit_math
    check("A1d. 数学の題の読み取り (ⅠA の章は数学Ⅰ・全角・小見出し・章やそのが無ければ数えない)",
          um("数学Ⅱ 第13章 微分の応用 その1 例題1〜3（約16分）") == ("II", 13, 1) and um("数学ⅠA 第5章 2次関数 その2 例題8〜13") == ("I", 5, 2)
          and um("【数学A】数学A 第01章 場合の数 その3 例題11〜13") == ("A", 1, 3) and um("数学B 第3章 統計的な推測 その5") == ("B", 3, 5)
          and um("数学ⅠA 総合演習 第1回 大問1") is None and um("数学Ⅱ 第13章 微分の応用") is None and um("第13回 x") is None)
    check("A1e. セットは中身の講座の動画で数える (片方だけでは足りない)・セットには動画を登録しない",
          SET.parts == (nh_, mt_) and nh_.in_sets == (SET,) and mt_.in_sets == (SET,) and SET.key not in mod._SV_BY_KEY
          and mod._sv_ready_count(SET, [{"title": f"第{n:02d}回 x", "material_url": "https://e.example/", "course_key": nh_.key} for n in range(1, 61)]) == 60)
    ph_, ch_, SCI = CS["ph"], CS["ch"], CS["phch"]
    check("A1f. 物理・化学・セットは塾長の決定どおり (12,800／17,800／27,800円・5か月・質問は公式LINE・PDF つき)・40本と101本",
          [(x.price, x.months, bool(x.ask_word), x.needs_material, x.total) for x in (ph_, ch_, SCI)] == [(12800, 5, True, True, 40), (17800, 5, True, True, 101), (27800, 5, True, True, 141)]
          and SCI.parts == (ph_, ch_))
    check("A1g. 物理・化学の題の読み取り (見出しが無い・別の科目・範囲の外は数えない)",
          ph_.unit_of("【物理 講義】第01講 速度と加速度") == ("講義", 1) and ph_.unit_of("【物理　詳解】第10回 電磁誘導と交流") == ("詳解", 10) and ph_.unit_of("【理論化学】第1講 x") is None
          and ch_.unit_of("【化学基礎】第28講 x") == ("化学基礎", 28) and ch_.unit_of("【有機化学】第1講 x") == ("有機", 1) and ch_.unit_of("第1講 x") is None
          and mod._sv_ready_count(ph_, [{"title": f"【物理 講義】第{n}講 x", "material_url": "https://e.example/"} for n in range(1, 40)]) == 30)
    for attr in ("key", "tag", "page", "sku", "env", "label", "short"):
        vals = [getattr(x, attr) for x in CS.values()]
        check(f"A2. {attr} が講座どうしで重ならない", len(set(vals)) == len(vals), vals)
    check("A3. 講座キー・タグが既存の講座と重ならない", all(x.key not in others and x.key not in mod.COURSE_KEYS and x.key not in mod.KT_COURSES and x.key not in mod.NM_PRODUCTS
          and not mod._winter_is_video_key(x.key) and not mod._nm_is_key(x.key) and x.tag not in othertags for x in CS.values()))
    e = CS["ek2"]
    check("A4. 準2級 過去問は塾長の決定どおり (2,980円・5か月・18本・質問なし・値段は確定)", (e.price, e.months, e.total, e.ask_word, e.price_fixed) == (2980, 5, 18, "", True))
    check("A5. 難関大の2講座は 15 回・12か月・質問は公式LINE", all((CS[k].total, CS[k].months) == (15, 12) and CS[k].ask_word for k in ("nr", "nw")))
    g = CS["gd"]
    check("A5b. 現代文読解は 7,500円・12回・12か月・PDF つき・質問は公式LINE。記述編 (第13回〜) は本数に数えない",
          (g.price, g.total, g.months, g.ask_word, g.needs_material, g.price_fixed) == (7500, 12, 12, "現代文読解", True, True)
          and mod._sv_ready_count(g, [{"title": f"第{n:02d}回 x", "material_url": "https://e.example/"} for n in range(1, 18)]) == 12
          and mod._sv_ready_count(g, [{"title": "【現代文読解】第01回 x", "material_url": "https://e.example/"}]) == 0)
    check("A5c. 月額の国語はそのまま (別の講座キー)", g.key != "sp-kokugo" and "sp-kokugo" in mod.SP_SUBJECTS)
    u = mod._sv_unit_ek2
    check("A6. 準2級の題の読み取り (大問ごとの語が先・全角・空白・回が無ければ数えない)",
          u("2025年度第3回 通し版（全問解説）") == ("2025-3", "full") and u("2026年度 第1回 全問解説 会話（問16〜20）") == ("2026-1", "talk")
          and u("２０２６年度第２回　大問１（問1〜15）") == ("2026-2", "q1") and u("リスニング") is None and u("2026年度第1回") is None)
    EK2_FILES = [("2025年度第3回", n) for n in ("一次試験 全問解説（通し版）", "大問1 問1-15", "会話 問16-20", "長文 問21-29", "ライティング", "リスニング 問1-30")]
    check("A7. 完成版の名前の付け方で 6 種類に分かれる", len({u(f"{a} {b}") for a, b in EK2_FILES}) == 6 and None not in {u(f"{a} {b}") for a, b in EK2_FILES})

    check("A8. 教材つきの講座は、教材URLの無い動画を本数に数えない (教材なしの準2級は数える)",
          [mod._sv_ready_count(CS[k], [{"title": t_, "material_url": m_} for t_, m_ in v]) for k, v in
           (("nr", [("第1回 x", ""), ("第2回 x", "https://e.example/")]), ("nw", [("第1回 x", None), ("第2回 x", "https://e.example/")]), ("ek2", [("2026年度第1回 リスニング", "")]))] == [1, 1, 1])
    CS["ek2"].notify_lock.acquire()
    try:
        check("A9. お知らせの鍵は講座ごと・送信中なら始めず知らせる", mod._sv_notify_due(CS["ek2"]) == {"in_progress": True} and "in_progress" not in mod._sv_notify_due(CS["nr"], dry_run=True)
              and client.post("/api/admin/sv/ek2/notify-due", headers=ADMIN, json={"dry_run": False}).json() == {"ok": True, "in_progress": True})
    finally:
        CS["ek2"].notify_lock.release()

    MT_SUBJ = {"I": "数学Ⅰ", "A": "数学A", "II": "数学Ⅱ", "B": "数学B"}
    def titles(crs):
        if crs.code == "ek2":
            return [f"{r_} {b}" for r_ in ("2025年度第3回", "2026年度第1回", "2026年度第2回") for _, b in EK2_FILES]
        if crs.code == "mt":
            return [f"{MT_SUBJ[s_]} 第{c_}章 章の名前 その{k_} 例題1〜3" for s_, c_, k_ in sorted(crs.units, key=lambda u_: (list(MT_SUBJ).index(u_[0]), u_[1], u_[2]))]
        if crs.code in ("ph", "ch"):
            return [f"【{h_}】第{n}講 内容" for h_, _k, t_ in (mod._SV_PH_PARTS if crs.code == "ph" else mod._SV_CH_PARTS) for n in range(1, t_ + 1)]
        return [f"第{n}回 内容" for n in range(1, crs.total + 1)]

    for crs in CS.values():
        if crs.parts:
            continue   # セットは下の Y で見る (中身の講座の動画がそろってから)
        set_today("2027-01-20")
        c = crs.code
        T, P, M = c, crs.price, crs.months
        real_fixed = crs.price_fixed
        def post(fields, code=c):
            return client.post(f"/api/sv/{code}/checkout", content=urllib.parse.urlencode(fields), headers={"Content-Type": "application/x-www-form-urlencoded"}, follow_redirects=False)
        def status():
            return client.get(f"/api/sv/{c}/status").json()
        print(f"--- {crs.name}")
        fake.created.clear(); MAILS.clear()
        buyer = f"buyer-{c}@example.invalid"

        # ---- B ----
        r = post({"email": buyer})
        check(f"{T} B1. 受付日が空なら 403・決済画面を作らない", r.status_code == 403 and "まだお申し込みの受付を始めていません" in r.text and crs.label in r.text and not fake.created, r.status_code)
        crs.sales_from = "2027-01-01"
        crs.price_fixed = False
        tl = titles(crs)
        for n, t in enumerate(tl[:-1]):
            add(t, f"{c.upper():_<3}JJJJJ{n:03d}", "2027-01-01", crs.key)   # 11 字 (数学は 100 本をこえる)
        crs.price_fixed = True
        add(tl[0] + " 撮り直し", f"{c.upper():_<3}JJJJJJR1", "2027-01-01", crs.key)
        r = post({"email": buyer})
        check(f"{T} B2. 二重登録で行の数が足りていても、欠けがあれば売らない (503・status も false)", r.status_code == 503 and "準備中" in r.text and not fake.created
              and len(mod._sv_published_videos(crs)) == crs.total and mod._sv_ready_count(crs, mod._sv_published_videos(crs)) == crs.total - 1 and status()["on_sale"] is False, r.status_code)
        add(tl[-1], f"{c.upper():_<3}JJJJJJ99", "2027-01-21", crs.key)
        check(f"{T} B3. 最後の1本が公開日前ならまだ売らない", post({"email": buyer}).status_code == 503 and not fake.created)
        set_today("2027-01-21")
        crs.price_fixed = False
        r = post({"email": buyer})
        check(f"{T} B4. 値段が未確定なら、日付と動画がそろっていても開かない", r.status_code == 403 and not fake.created and status()["on_sale"] is False and status()["price"] is None, r.status_code)
        crs.price_fixed = True
        crs.sales_from = "2027-01-22"
        check(f"{T} B5. 受付日の前日は閉じている", post({"email": buyer}).status_code == 403)
        crs.sales_from = "2027-1-1"
        check(f"{T} B6. 受付日の形が違えば開かない", post({"email": buyer}).status_code == 403)
        crs.sales_from = "2027-01-21"
        st = status()
        check(f"{T} B7. そろったら on_sale=true・値段と期間が表と同じ", st == {"ok": True, "on_sale": True, "price": P, "view_months": M}, st)
        r = post({"email": f" {buyer.upper()} ", "app_id": "SV-abc123"})
        kw = fake.created[-1] if fake.created else {}
        li = (kw.get("line_items") or [{}])[0].get("price_data", {})
        meta = kw.get("metadata") or {}
        check(f"{T} B8. 303 で Stripe へ・金額・1回払い・メールは小文字・講座名", r.status_code == 303 and r.headers["location"].startswith("https://checkout.stripe.com/")
              and li.get("unit_amount") == P and li.get("currency") == "jpy" and crs.label in li["product_data"]["name"] and kw["mode"] == "payment" and kw["customer_email"] == buyer, kw)
        check(f"{T} B9. metadata は決済と支払いの両方に付く", meta.get("system") == crs.tag and meta.get("plan") == crs.sku and meta.get("page") == crs.page and meta.get("app_id") == "SV-abc123"
              and kw["payment_intent_data"]["metadata"] == meta and kw["client_reference_id"] == f"{c}-SV-abc123", meta)
        check(f"{T} B10. 戻り先はこの講座のページ", kw["success_url"].startswith(f"https://site.example.invalid/{crs.page}-thanks.html?session_id=") and kw["cancel_url"] == f"https://site.example.invalid/{crs.page}.html?canceled=1")
        n0 = len(fake.created)
        check(f"{T} B11. メールの形が違う・知らないコースは 400", post({"email": "x"}).status_code == 400 and post({"email": buyer, "course": "zz"}).status_code == 400 and len(fake.created) == n0)
        fake.fail = True
        check(f"{T} B12. Stripe が落ちていたら 502", post({"email": f"d-{c}@example.invalid"}).status_code == 502)
        fake.fail = False
        os.environ[f"{crs.env}_CHECKOUT_ENABLED"] = "0"
        check(f"{T} B13. {crs.env}_CHECKOUT_ENABLED=0 で止まる", post({"email": buyer}).status_code == 503 and status()["on_sale"] is False)
        os.environ.pop(f"{crs.env}_CHECKOUT_ENABLED")
        rg = client.get(f"/api/sv/{c}/checkout")
        rs = client.get(f"/api/sv/{c}/status", headers={"Origin": "https://graceful-eclair-56bdac.netlify.app"})
        check(f"{T} B15. 申込ページ (別ドメイン) から受付の状況を読める", rs.headers.get("access-control-allow-origin") == "*" and rs.headers.get("cache-control") == "no-store", dict(rs.headers))
        check(f"{T} B14. GET は日本語の案内・戻り先はこの講座のページ", rg.status_code == 400 and f"{crs.page}.html" in rg.text)

        # ---- C ----
        MAILS.clear()
        def sess(sid, email, plan=crs.sku, **kw):
            return dict({"id": sid, "payment_status": "paid", "livemode": True, "amount_total": P, "customer_details": {"email": email, "name": "確認 太郎"},
                         "metadata": {"system": crs.tag, "plan": plan, "app_id": "SV-abc123"}}, **kw)
        until = am("2027-01-21", M)
        ok1, ok2 = mod._sv_webhook_record(sess(f"cs_{c}_1", buyer.upper())), mod._sv_webhook_record(sess(f"cs_{c}_1", buyer))
        rows = sql("SELECT * FROM sv_purchases WHERE course = ?", (c,))
        check(f"{T} C1. 再送されても 1 行・期限 = 支払い日 + {M}か月", ok1 and ok2 and len(rows) == 1 and (rows[0]["email"], rows[0]["amount"], rows[0]["view_until"], rows[0]["status"]) == (buyer, P, until, "paid"), [dict(x) for x in rows])
        w = [m for m in MAILS if m["to"] == buyer]
        y, mo, d = (int(x) for x in until.split("-"))
        b = w[0]["body"] if w else ""
        check(f"{T} C2. 案内メールは 1 通 (ログインリンク・期限・金額)・塾長へは送らない", len(w) == 1 and "?t=" in b and f"{y}年{mo}月{d}日" in b and f"{P:,}円" in b and crs.label in w[0]["subject"] and not [m for m in MAILS if m["to"] == OWNER], [m["subject"] for m in MAILS])
        check(f"{T} C3. 質問の案内は、質問つきの講座だけ", (f"「{crs.ask_word}」" in b and "2営業日以内" in b) if crs.ask_word else "ご質問は、視聴期間中" not in b, b)
        check(f"{T} C4. 案内メールに声の作り方を書かない", "合成音声" not in b and "AI" not in __import__("re").sub(r"https?://\S+", "", b) and "ナレーション" not in b)
        mod._sv_webhook_record(sess(f"cs_{c}_t", f"t-{c}@example.invalid", livemode=False))
        check(f"{T} C5. テストモードは記録しない", not mod._sv_keys_for_email(crs, f"t-{c}@example.invalid"))
        MAILS.clear()
        ru = mod._sv_webhook_record(sess(f"cs_{c}_bad", f"bad-{c}@example.invalid", plan="zz"))
        check(f"{T} C6. 知らないコースは記録せず塾長へ", ru is True and not mod._sv_keys_for_email(crs, f"bad-{c}@example.invalid") and any("視聴を付けられない" in m["subject"] and crs.short in m["subject"] for m in MAILS if m["to"] == OWNER))
        mod._course_upsert_member(f"monthly-{c}@example.invalid", ["bunpo"], "cus_m1", "月額 花子")
        mod._sv_webhook_record(sess(f"cs_{c}_m", f"monthly-{c}@example.invalid"))
        mem = mod._course_member_by_email(f"monthly-{c}@example.invalid")
        check(f"{T} C7. 月額講座の受講者が買っても月額講座はそのまま", mem["status"] == "active" and mem["courses"] == ["bunpo"], mem)

        # ---- D ----
        tok = b.split("?t=", 1)[1].split()[0] if "?t=" in b else ""
        vr = client.post("/api/course/login/verify", json={"token": tok})
        check(f"{T} D1. 案内メールのリンクでログイン・講座はこれだけ", vr.status_code == 200 and [x["key"] for x in vr.json()["courses"]] == [crs.key], vr.text[:200])
        me = client.get("/api/course/me", headers={"Authorization": "Bearer " + vr.json().get("token", "")}).json()
        check(f"{T} D2. /me の動画はこの講座だけ・期限と説明つき", len(me["videos"]) == crs.total + 1 and {v["course_key"] for v in me["videos"]} == {crs.key}
              and me["sv"] == [{"key": crs.key, "name": crs.name, "note": f"{crs.label}の動画は、{crs.portal_note}", "view_until": until}], me.get("sv"))
        check(f"{T} D3. 期限の日までは見られて、翌日から見られない", mod._sv_keys_for_email(crs, buyer, until) == [crs.key]
              and mod._sv_keys_for_email(crs, buyer, (datetime.date.fromisoformat(until) + datetime.timedelta(days=1)).isoformat()) == [])

        # ---- E ----
        n0 = len(fake.created)
        rd = post({"email": buyer})
        check(f"{T} E1. 期間中の人には確認画面 (決済画面は作らない)", rd.status_code == 200 and "すでにお支払い済み" in rd.text and f"今日から{M}か月" in rd.text and len(fake.created) == n0, rd.text[:200])
        check(f"{T} E2. 「進む」で決済画面へ", post({"email": buyer, "confirm_dup": "1"}).status_code == 303)
        MAILS.clear()
        mod._sv_webhook_record(sess(f"cs_{c}_2", buyer))
        check(f"{T} E3. 2 本目の支払いは塾長へ二重払いの疑い", len([m for m in MAILS if m["to"] == OWNER and "二重払い" in m["subject"]]) == 1)

        # ---- F ----
        fake.checkout.Session.list = staticmethod(lambda c=c, **kw: {"data": [{"id": f"cs_{c}_2"}]} if kw.get("payment_intent") == "pi_2" else {"data": []})
        def charge(amount, full, pi="pi_2"):
            return {"payment_intent": pi, "amount": P, "amount_refunded": amount, "refunded": full, "metadata": {"system": crs.tag}}
        def stat(sid):
            return sql("SELECT status FROM sv_purchases WHERE session_id = ?", (sid,))[0]["status"]
        MAILS.clear()
        mod._sv_on_refund(charge(500, False))
        check(f"{T} F1. 一部返金は止めずに塾長へ", stat(f"cs_{c}_2") == "paid" and any("一部返金" in m["body"] for m in MAILS))
        mod._sv_on_refund(charge(P, True))
        check(f"{T} F2. 全額返金はその決済だけ止める (1 本目は見られる)", stat(f"cs_{c}_2") == "refunded" and stat(f"cs_{c}_1") == "paid" and mod._sv_keys_for_email(crs, buyer) == [crs.key])
        def _down(**kw):
            raise RuntimeError("stripe down")
        fake.checkout.Session.list = staticmethod(_down)
        try:
            mod._sv_on_refund(charge(P, True, "pi_x")); raised = False
        except Exception:
            raised = True
        check(f"{T} F3. 照会に失敗したら例外 (webhook が 500 で再送)", raised)
        fake.checkout.Session.list = staticmethod(lambda **kw: {"data": []})
        pl = client.get("/api/admin/sv/purchases", headers=ADMIN).json()
        row = next(p for p in pl["purchases"] if p["email"] == f"monthly-{c}@example.invalid")
        cr = next(x for x in pl["courses"] if x["code"] == c)
        check(f"{T} F4. 購入一覧と講座ごとの合計・本数", row["course"] == c and cr["paid_total"] == P * 2 and cr["published_videos"] == crs.total == cr["total_videos"] and cr["on_sale"] is True, cr)
        url = f"/api/admin/sv/purchases/{row['id']}/status"
        check(f"{T} F5. 期限の変更・形が違えば 400・返金で止まる", client.post(url, headers=ADMIN, json={"view_until": "2027-02-01"}).status_code == 200 and mod._sv_access(crs, row["email"])["until"] == "2027-02-01"
              and client.post(url, headers=ADMIN, json={"view_until": "2/1"}).status_code == 400 and client.post(url, headers=ADMIN, json={"status": "refunded"}).status_code == 200 and not mod._sv_keys_for_email(crs, row["email"]))
        cv = client.get("/api/admin/course/videos", headers=ADMIN).json()
        opt = [x for x in cv["ep2_courses"] if x["key"] == crs.key]
        check(f"{T} F6. CEO の選択肢と期間中の人数", opt == [{"key": crs.key, "name": crs.name, "active_members": 1}], opt)
        bm = next(m for m in client.get("/api/admin/course/members", headers=ADMIN).json()["members"] if m["email"] == buyer)
        check(f"{T} F7. CEO の受講者一覧に講座名と期限", bm["ep2_names"] == [f"{crs.name}（{until}まで）"], bm["ep2_names"])
        check(f"{T} F8. 案内済みの動画は送り直さない", mod._sv_notify_due(crs, dry_run=True)["recipients"] == 0)
        add(tl[0] + " 差し替え", f"{c.upper():_<3}JJJJJJN1", "2027-01-21", crs.key)
        sql("DELETE FROM course_video_notices WHERE email = ?", (mod._WINTER_NOAUTO,))
        MAILS.clear()
        nd = mod._sv_notify_due(crs)
        check(f"{T} F9. 後から足した動画は、この講座の購入者だけに 1 通", nd["sent"] == 1 and [m["to"] for m in MAILS] == [buyer], (nd, [m["to"] for m in MAILS]))

        # ---- H ----
        check(f"{T} H1. 月謝アプリの取込から除外", f"'{crs.tag}'" in app_js.split("const SV_TAGS", 1)[1].split(";", 1)[0])
        slug = crs.tag.replace("juku-payment-", "")
        sec = legal.split(f'id="tokusho-{slug}"', 1)[1].split("</section>", 1)[0] if f'id="tokusho-{slug}"' in legal else ""
        if real_fixed:
            check(f"{T} H2. 特商法の金額・期間がサーバと同じ・目次から行ける", f"{P:,}円" in sec and f"お支払いの日から{M}か月" in sec and f'href="#tokusho-{slug}"' in legal)
            check(f"{T} H3. 特商法に声の作り方を書かない", "合成" not in sec and "AI" not in sec.replace("trillion-ai", "") and "ナレーション" not in sec)
        else:
            check(f"{T} H2. 値段が未確定のあいだは特商法に載せない", not sec)
        crs.price_fixed = real_fixed

    # ---- X. 講座どうしの独立 ----
    SOLO = [x for x in CS.values() if not x.parts]
    check("X1. ほかの講座は見えない", all((mod._sv_keys_for_email(a, f"buyer-{b_.code}@example.invalid") == [a.key]) == (a is b_) for a in SOLO for b_ in SOLO))

    # ---- Y. セット (日本史 完全版＋数学 例題解説) ----
    set_today("2027-01-21")
    print(f"--- {SET.name}")
    def spost(fields):
        return client.post("/api/sv/nhmt/checkout", content=urllib.parse.urlencode(fields), headers={"Content-Type": "application/x-www-form-urlencoded"}, follow_redirects=False)
    check("Y1. 受付日が空なら 403", spost({"email": "set@example.invalid"}).status_code == 403)
    SET.sales_from = "2027-01-01"
    st_ = client.get("/api/sv/nhmt/status").json()
    check("Y2. 中身の2講座の動画がそろっていれば on_sale=true・値段と期間", st_ == {"ok": True, "on_sale": True, "price": 44800, "view_months": 5}, st_)
    fake.created.clear()
    r = spost({"email": "set@example.invalid", "app_id": "SV-set001"})
    kw = fake.created[-1] if fake.created else {}
    check("Y3. 決済画面は 44,800円・1回払い・戻り先はセットのページ", r.status_code == 303 and kw["line_items"][0]["price_data"]["unit_amount"] == 44800 and kw["mode"] == "payment"
          and kw["metadata"]["system"] == SET.tag and kw["metadata"]["plan"] == "nhmt-set" and kw["success_url"].startswith("https://site.example.invalid/math-nihonshi-set-thanks.html"), kw)
    MAILS.clear()
    ok = mod._sv_webhook_record({"id": "cs_set_1", "payment_status": "paid", "livemode": True, "amount_total": 44800, "customer_details": {"email": "set@example.invalid", "name": "セット 花子"},
                                 "metadata": {"system": SET.tag, "plan": "nhmt-set", "app_id": "SV-set001"}})
    until_s = am("2027-01-21", 5)
    w = [m for m in MAILS if m["to"] == "set@example.invalid"]
    check("Y4. 記録して案内メール 1 通 (金額・期限・すぐ見られる)", ok and len(w) == 1 and "44,800円" in w[0]["body"] and "すぐにご覧いただけます" in w[0]["body"], [m["subject"] for m in MAILS])
    ms = mod._sv_member_list("set@example.invalid")
    check("Y5. 視聴ページには中身の2講座が同じ期限で出る (セットの行は出ない)", [(x["key"], x["view_until"]) for x in ms] == [(nh_.key, until_s), (mt_.key, until_s)], ms)
    check("Y6. 中身の講座の購入者として数える (お知らせの宛先・期間中の人数)", "set@example.invalid" in mod._sv_buyers(nh_) and "set@example.invalid" in mod._sv_buyers(mt_)
          and mod._sv_notify_due(SET, dry_run=True).get("set") is True)
    rd = client.post("/api/sv/nh/checkout", content=urllib.parse.urlencode({"email": "set@example.invalid"}), headers={"Content-Type": "application/x-www-form-urlencoded"}, follow_redirects=False)
    check("Y7. セットを持っている人が日本史だけを申し込むと、確認の画面が出る", rd.status_code == 200 and "すでにお支払い済み" in rd.text, rd.status_code)
    fake.checkout.Session.list = staticmethod(lambda **kw: {"data": [{"id": "cs_set_1"}]} if kw.get("payment_intent") == "pi_set" else {"data": []})
    mod._sv_on_refund({"payment_intent": "pi_set", "amount": 44800, "amount_refunded": 44800, "refunded": True, "metadata": {"system": SET.tag}})
    check("Y8. セットを全額返金すると、2講座とも見られなくなる", not mod._sv_member_list("set@example.invalid"))
    cv = client.get("/api/admin/course/videos", headers=ADMIN).json()
    check("Y9. CEO の動画登録の選択肢にセットを出さない", SET.key not in [x["key"] for x in cv["ep2_courses"]] and nh_.key in [x["key"] for x in cv["ep2_courses"]])
    check("Y10. 月謝アプリの取込から除外・特商法の節", f"'{SET.tag}'" in app_js and 'id="tokusho-mathnihonshiset"' in legal and "44,800円" in legal.split('id="tokusho-mathnihonshiset"', 1)[1].split("</section>", 1)[0])
    # ---- Z. 物理＋化学 のセット ----
    SCI.sales_from = "2027-01-01"
    MAILS.clear()
    mod._sv_webhook_record({"id": "cs_sci_1", "payment_status": "paid", "livemode": True, "amount_total": 27800, "customer_details": {"email": "sci@example.invalid", "name": ""},
                            "metadata": {"system": SCI.tag, "plan": "phch-set"}})
    check("Z1. 物理＋化学のセットで2講座だけが見られる・金額は 27,800円", [x["key"] for x in mod._sv_member_list("sci@example.invalid")] == [ph_.key, ch_.key]
          and any("27,800円" in m["body"] for m in MAILS if m["to"] == "sci@example.invalid") and client.get("/api/sv/phch/status").json() == {"ok": True, "on_sale": True, "price": 27800, "view_months": 5})
    check("Z2. 特商法の節・視聴ページで見出しごとにまとめる", "27,800円" in legal.split('id="tokusho-physchemset"', 1)[1].split("</section>", 1)[0] and "/^(ph|ch)-/.test(k)" in cvh)
    fake.checkout.Session.list = staticmethod(lambda **kw: {"data": []})
    both = CS["nr"]
    mod._sv_webhook_record({"id": "cs_both", "payment_status": "paid", "livemode": True, "amount_total": 1, "customer_details": {"email": "buyer-nw@example.invalid"}, "metadata": {"system": both.tag, "plan": both.sku}})
    check("X2. 2 講座を買った人には 2 つとも出る (二重払いの扱いにしない)", [x["key"] for x in mod._sv_member_list("buyer-nw@example.invalid")] == [CS["nr"].key, CS["nw"].key]
          and not [m for m in MAILS if "二重払い" in m["subject"]])
    check("X3. 知らない講座は 404", client.get("/api/sv/zz/status").status_code == 404 and client.post("/api/sv/zz/checkout", content="email=a").status_code == 404)
    check("X4. 管理 API は認証が要る", client.get("/api/admin/sv/purchases").status_code == 401 and client.post("/api/admin/sv/purchases/1/status", json={"status": "refunded"}).status_code in (401, 403)
          and client.post("/api/admin/sv/sync", json={}).status_code == 401 and client.post("/api/admin/sv/ek2/notify-due", json={}).status_code == 401)

    # ---- S. 取りこぼしの補い ----
    class _L:
        def __init__(self, d): self.d = d
        def auto_paging_iter(self): return iter(self.d)
    def paid(sid, tag, plan, email):
        return {"id": sid, "payment_status": "paid", "livemode": True, "amount_total": 100, "customer_details": {"email": email}, "metadata": {"system": tag, "plan": plan}, "payment_intent": ""}
    items = [paid("cs_s1", e.tag, e.sku, "s1@example.invalid"), paid("cs_s2", CS["nw"].tag, CS["nw"].sku, "s2@example.invalid"),
             paid("cs_ej", mod.EJ_SYSTEM_TAG, "ej-std", "s3@example.invalid"), dict(paid("cs_s4", e.tag, e.sku, "s4@example.invalid"), payment_status="unpaid")]
    fake.checkout.Session.list = staticmethod(lambda **kw: _L(items))
    mod._winter_session_refunded = lambda s_: False
    dry = mod._sv_sync_from_stripe(3, True)
    n_dry = len(sql("SELECT id FROM sv_purchases WHERE session_id IN ('cs_s1','cs_s2')"))
    real = mod._sv_sync_from_stripe(3, False)
    check("S1. 漏れを講座ごとに記録・ほかの講座と未払いは触らない・下見では記録しない", dry["missing"] == 2 and n_dry == 0 and real["recorded"] == 2 and mod._sv_sync_from_stripe(3, True)["missing"] == 0
          and mod._sv_keys_for_email(e, "s1@example.invalid") and mod._sv_keys_for_email(CS["nw"], "s2@example.invalid") and not sql("SELECT id FROM sv_purchases WHERE session_id IN ('cs_ej','cs_s4')"), (dry, real))

    # ---- G. 署名付き webhook ----
    fake.checkout.Session.list = staticmethod(lambda **kw: {"data": [{"id": "cs_g_nr"}]})
    os.environ["STRIPE_WEBHOOK_SECRET"] = mod.STRIPE_WEBHOOK_SECRET = "whsec_test_sv"
    import stripe as _stripe_lib
    if int(str(getattr(_stripe_lib, "VERSION", "0")).split(".")[0] or 0) >= 14:
        print(f"  ⏭ G. 署名付き webhook: stripe {_stripe_lib.VERSION} ではスキップ (CI の 11.x で実行)")
    else:
        mod.get_stripe = _orig_get_stripe
        def send(evt, typ, obj):
            pl_ = json.dumps({"id": evt, "object": "event", "api_version": "2024-06-20", "created": int(time.time()), "livemode": True, "type": typ, "data": {"object": obj}}).encode()
            ts = int(time.time())
            return client.post("/api/stripe/webhook", content=pl_, headers={"Content-Type": "application/json",
                               "Stripe-Signature": f"t={ts},v1=" + hmac.new(b"whsec_test_sv", f"{ts}.".encode() + pl_, hashlib.sha256).hexdigest()})
        for crs in CS.values():
            obj = {"object": "checkout.session", "id": f"cs_g_{crs.code}", "payment_status": "paid", "amount_total": crs.price, "customer_details": {"email": f"g-{crs.code}@example.invalid", "name": ""},
                   "metadata": {"system": crs.tag, "plan": crs.sku}}
            r = send(f"evt_{crs.code}", "checkout.session.completed", obj)
            check(f"{crs.code} G1. 署名付き webhook で記録・月謝の処理は飛ばす", r.status_code == 200 and r.json().get("skipped_reason") == "juku-payment system tag" and mod._sv_keys_for_email(crs, f"g-{crs.code}@example.invalid") == [crs.key], r.text[:200])
        crs = CS["ek2"]
        sql("ALTER TABLE sv_purchases RENAME TO sv_tmp")
        obj = {"object": "checkout.session", "id": "cs_g_re", "payment_status": "paid", "amount_total": 2980, "customer_details": {"email": "g-re@example.invalid"}, "metadata": {"system": crs.tag, "plan": crs.sku}}
        r5 = send("evt_re", "checkout.session.completed", obj)
        sql("ALTER TABLE sv_tmp RENAME TO sv_purchases")
        r6 = send("evt_re", "checkout.session.completed", obj)
        check("G2. 記録に失敗したら 500・同じイベントの再送で記録できる", r5.status_code == 500 and r6.status_code == 200 and mod._sv_keys_for_email(crs, "g-re@example.invalid") == [crs.key], (r5.status_code, r6.status_code))
        mod.get_stripe = lambda: fake
        class _W:   # 返金: 署名の確認は本物、照会だけ偽物
            pass
        real_stripe = _orig_get_stripe()
        w_ = _W(); w_.Webhook = real_stripe.Webhook; w_.checkout = fake.checkout; w_.error = getattr(real_stripe, "error", None)
        mod.get_stripe = lambda: w_
        ch = {"object": "charge", "id": "ch_1", "payment_intent": "pi_g", "amount": CS["nr"].price, "amount_refunded": CS["nr"].price, "refunded": True, "metadata": {"system": CS["nr"].tag}}
        rr = send("evt_rf", "charge.refunded", ch)
        check("G3. 返金の webhook で視聴が止まる", rr.status_code == 200 and not mod._sv_keys_for_email(CS["nr"], "g-nr@example.invalid"), rr.text[:200])

    # ---- H. 共通の画面 ----
    ver = (re.search(r"app\.js\?v=(\d{8})", read("payment/index.html")) or [None, ""])[1]
    check("H4. 月謝アプリの ?v= を上げた・取込で使っている", ver >= "20261221" and "!SV_TAGS.includes(" in app_js)
    check("H8. 差し替えた回も「第N回」の順に並べる", "b.videos.every(no)" in cvh and cvh.index("videos.reverse()") < cvh.index("b.videos.every(no)"))
    check("H9. 難関大の2講座の説明に、動画の最後の質問の案内の断りがある", all("公式 LINE へお送りください" in CS[k].portal_note for k in ("nr", "nw")))
    check("H5. 視聴ページが me.sv の説明と期限を出す", "(me.sv || [])" in cvh and 'id="svNotes"' in cvh and "w.view_until" in cvh and "英検準2級 過去問 解説動画・" in cvh)
    check("H6. CEO の選択肢の見出し", "準2級の過去問 ほか単品の動画講座" in read("ceo.html"))
    block = msrc.split("# 🎞 単品の動画講座 (コース 1 つ", 1)[1].split("# 📐 高校数学 文系の基礎講座 見放題パス (モニター販売", 1)[0]
    check("H7. 購入者に見える文に声の作り方を書かない", not re.search("合成音声|音声合成|AIナレーション|AI の声", block))
    mw = re.search(r'if event\["type"\] == "checkout\.session\.completed":(.{0,2500})', msrc, re.S)
    check("W1. webhook の分岐が 2500 字以内", bool(mw) and "_sv_webhook_record" in mw.group(1) and '_meta_system.startswith("juku-payment")' in mw.group(1))
    check("W2. 毎朝のお知らせを起動している", "asyncio.create_task(_sv_notify_scheduler())" in msrc)

    print()
    if FAILURES:
        print(f"❌ {len(FAILURES)} 件失敗: {FAILURES}")
        sys.exit(1)
    print("✅ すべて合格")


if __name__ == "__main__":
    main()
