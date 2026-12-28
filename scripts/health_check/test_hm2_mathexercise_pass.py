#!/usr/bin/env python3
"""📐 高校数学 入試標準の演習 見放題パス (/api/hm2/checkout・本体 webhook の記録・先着 30 名・支払いから 5 か月の視聴期限・基礎パスの人の割引・視聴ページ・お知らせ・返金) の回帰テスト。
基礎パスのテスト (test_hm1_mathbasic_pass.py) を写して、違うところ (値段・割引・期限) を足した。
in-process・一時 SQLite。Stripe は偽物、メールは記録器 (ネットワーク不要)。英検準1級 (test_ep1_eikenp1_course.py) と同じ形。

  A. 値段・人数・期限: モニター 6,980 円 (基礎パスの人は 2,000 円引き)・先着 30 名・視聴は支払いの日から 5 か月 (人ごと)
  B. 決済の入口: 販売開始前は閉じる・フォーム送信 → Stripe へ 303 (明細・metadata・戻り先・31 分)・だめなときは日本語の HTML
  C. 記録: 1 行・案内メール (質問なし・アンケートなし)・再送で増えない・テストモードは記録しない・記録失敗は False
  D. 視聴ページ: パスだけの人もログインできる・期限を過ぎたら見られない・動画の登録とお知らせ
  E. 二重払い: 期間中の人は入口で止める (延びないので確認画面なし)・2 つのタブで両方払ったら塾長に知らせる
  S. 先着 30 名: 残り席 API・30 件で入口を閉じる・返金で席が戻る・31 人目の記録は塾長に知らせる・テストモードは数えない
  F. 返金・Stripe からの補い・管理 API (認証・期限の変更)
  G. 署名付き webhook (stripe 11.x の CI で実行)
  H. 画面と表記: 月謝アプリの取込で除外・視聴ページ・CEO の選択肢・特商法の金額
"""
import base64
import datetime
import hashlib
import hmac
import importlib.util
import json
import re
import os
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
    tmpdb = os.path.join(tempfile.mkdtemp(prefix="hm2_"), "test.db")
    os.environ.update({
        "DB_PATH": tmpdb, "DATABASE_URL": "", "STRIPE_SECRET_KEY": "sk_test_dummy_for_hm2", "STRIPE_WEBHOOK_SECRET": "",
        "MONITORING_ENABLED": "0", "POST_DEPLOY_SMOKE_ENABLED": "0", "EXAM_QUESTIONS_ENABLED": "0",
        "RESEND_API_KEY": "re_dummy", "BASE_URL": "https://example.invalid", "WINTER_SITE_URL": "https://site.example.invalid",
        "HM2_SALES_FROM": "",
    })
    spec = importlib.util.spec_from_file_location("aijuku_main_hm2", MAIN_PY)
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
    print("📐 高校数学 入試標準の演習 見放題パス 回帰テスト")

    STRIPE = {"monthly@example.invalid": {"courses": ["bunpo"], "customer_id": "cus_m1", "name": "月額 花子"}}
    def fake_fetch(email, customer_id=""):
        if email in STRIPE:
            return dict(STRIPE[email], found=True)
        return {"courses": [], "customer_id": "", "name": "", "found": False}
    mod._course_fetch_from_stripe = fake_fetch
    MAILS = []
    mod._course_send_email = lambda to, subject, body: (MAILS.append({"to": to, "subject": subject, "body": body}) or {"sent": True, "resend_id": "re_x"})
    mod._email_rate_limit = lambda *a, **k: None
    fake = FakeStripe()
    _orig_get_stripe = mod.get_stripe
    mod.get_stripe = lambda: fake
    ADMIN = {"Authorization": "Bearer " + admin_token(mod)}
    REAL_TODAY = mod._winter_today
    def set_today(d):
        mod._winter_today = (lambda: d) if d else REAL_TODAY
        mod._course_today_jst = (lambda: d) if d else (lambda: datetime.datetime.now(mod.JST).strftime("%Y-%m-%d"))
    def rec(sid, email, livemode=True, amount=6980, plan="hm2-monitor", name=""):
        return mod._hm2_webhook_record({"id": sid, "payment_status": "paid", "livemode": livemode, "amount_total": amount,
                                        "customer_details": {"email": email, "name": name},
                                        "metadata": {"system": "juku-payment-mathexercise", "plan": plan}})

    # ---- A. 値段・人数・期限 ----
    check("A1. モニター 6,980 円・ふだん 13,800 円 (表示だけ)・先着 30 名", mod.HM2_PRICE_MONITOR == 6980 and mod.HM2_PRICE_REGULAR == 13800
          and mod.HM2_MONITOR_SEATS == 30 and mod.HM2_SKU == "hm2-monitor")
    check("A2. 視聴期限は支払いの日から 5 か月 (月末は丸める)", mod.HM2_VIEW_MONTHS == 5 and mod._hm2_add_months("2026-12-10") == "2027-05-10"
          and mod._hm2_add_months("2026-09-30") == "2027-02-28" and mod._hm2_add_months("2027-10-31") == "2028-03-31"
          and mod._hm2_add_months("2026-08-31") == "2027-01-31", [mod._hm2_add_months(d) for d in ("2026-12-10", "2026-09-30", "2027-10-31")])
    check("A2b. 基礎パスの人の割引は 2,000 円 (4,980 円)", mod.HM2_DISCOUNT_HM1 == 2000 and mod.HM2_PRICE_MONITOR - mod.HM2_DISCOUNT_HM1 == 4980)
    check("A3. 講座キーは月額講座・冬期講習・過去問・英検・基礎パス・科目の月額と重ならない", mod.HM2_COURSE_KEY not in mod.COURSE_KEYS and mod.HM2_COURSE_KEY not in mod.KT_COURSES
          and mod.HM2_COURSE_KEY != mod.HM1_COURSE_KEY and mod.HM2_SYSTEM_TAG != mod.HM1_SYSTEM_TAG and mod.HM2_COURSE_KEY not in ("sp-math", "sp-kokugo", "sp-rika", "sp-shakai")
          and not mod._winter_is_video_key(mod.HM2_COURSE_KEY) and mod.HM2_COURSE_KEY not in (mod.EP1_COURSE_KEY, mod.EP2_COURSE_KEY)
          and mod._course_key_name(mod.HM2_COURSE_KEY) == mod.HM2_COURSE_NAME)
    check("A4. 全32本 (数Ⅰ9・数A4・数Ⅱ14・数B3・数C2)", mod.HM2_TOTAL_VIDEOS == 32)
    mod.HM2_TOTAL_VIDEOS = 2   # テストでは 2 本そろったら売る (入口は全部の動画が公開されてから開く)

    # ---- B. 決済の入口 ----
    def post_form(fields):
        body = urllib.parse.urlencode(fields, doseq=True)
        return client.post("/api/hm2/checkout", content=body, headers={"Content-Type": "application/x-www-form-urlencoded"}, follow_redirects=False)
    set_today("2026-12-10")
    rr = post_form({"course": "hm2-monitor", "email": "a@example.invalid"})
    check("B1. 販売開始前 (HM2_SALES_FROM が空) は 403・決済画面を作らない", rr.status_code == 403 and "受け付けていません" in rr.text
          and not fake.created and "高校数学 入試標準の演習 見放題パス" in rr.text and "冬期講習" not in rr.text, (rr.status_code, rr.text[:200]))
    mod.HM2_SALES_FROM = "2026-12-11"
    check("B2. 開始日の前日もまだ閉じている", post_form({"course": "hm2-monitor", "email": "a@example.invalid"}).status_code == 403 and not fake.created)
    mod.HM2_SALES_FROM = "2026-12-10"
    rv0 = post_form({"course": "hm2-monitor", "email": "a@example.invalid"})
    check("B2b. 公開中の動画が 1 本も無いときは売らない (503)", rv0.status_code == 503 and "準備中" in rv0.text and not fake.created, rv0.status_code)
    mod.HM2_SALES_FROM = "2026-12-1"
    check("B2c. HM2_SALES_FROM の形が違えば開かない", not mod._hm2_on_sale("2026-12-31"))
    mod.HM2_SALES_FROM = "2026-12-10"
    check("B2d. 受付の終わりの日は無い (期限は人ごと)", mod._hm2_on_sale("2027-03-31") and mod._hm2_on_sale("2028-04-01"))
    client.post("/api/admin/course/videos", headers=ADMIN, json={"course_key": "hm2-exercise", "title": "数学Ⅰ 第01章 式の計算", "youtube_url": "https://youtu.be/MMMMMMMMMM0",
                                                                "publish_date": "2026-12-01", "notify": False})
    rv1 = post_form({"course": "hm2-monitor", "email": "a@example.invalid"})
    js0 = client.get("/api/hm2/seats").json()
    check("B2e. 全部 (ここでは 2 本) そろうまでは売らない・残り席 API も受付中と言わない", rv1.status_code == 503 and not fake.created and js0.get("on_sale") is False, (rv1.status_code, js0))
    client.post("/api/admin/course/videos", headers=ADMIN, json={"course_key": "hm2-exercise", "title": "数学Ⅰ 第01章 式の計算（その2）", "youtube_url": "https://youtu.be/MMMMMMMMMMZ",
                                                                "publish_date": "2026-12-01", "notify": False})
    t0 = int(time.time())
    r = post_form({"course": "hm2-monitor", "email": " Buyer@Example.invalid ", "app_id": "HM2-abc123"})
    kw = fake.created[-1] if fake.created else {}
    check("B3. 303 で Stripe の決済画面へ", r.status_code == 303 and r.headers.get("location", "").startswith("https://checkout.stripe.com/"), (r.status_code, r.text[:200]))
    li = (kw.get("line_items") or [{}])[0]
    check("B4. 明細 = モニター価格 6,980 円 1 つ", len(kw.get("line_items") or []) == 1 and li["price_data"]["unit_amount"] == 6980
          and li["price_data"]["product_data"]["name"].startswith("高校数学 入試標準の演習 見放題パス モニター価格"), kw.get("line_items"))
    meta = kw.get("metadata") or {}
    check("B5. metadata (session と payment_intent の両方に system=juku-payment-mathexercise・plan・total・app_id)",
          meta.get("system") == "juku-payment-mathexercise" and meta.get("plan") == "hm2-monitor" and meta.get("total") == "6980"
          and meta.get("app_id") == "HM2-abc123" and (kw.get("payment_intent_data") or {}).get("metadata") == meta, kw)
    check("B6. メールは小文字・カードのみ・日本語・戻り先は math-exercise のページ・有効期限 31 分 (席を長く押さえない)",
          kw.get("customer_email") == "buyer@example.invalid" and kw.get("payment_method_types") == ["card"] and kw.get("locale") == "ja"
          and kw.get("mode") == "payment"
          and kw.get("success_url") == "https://site.example.invalid/math-exercise-thanks.html?session_id={CHECKOUT_SESSION_ID}"
          and kw.get("cancel_url") == "https://site.example.invalid/math-exercise.html?canceled=1" and kw.get("client_reference_id") == "hm2-HM2-abc123"
          and abs(kw.get("expires_at", 0) - (t0 + 31 * 60)) < 60, kw)
    n_before = len(fake.created)
    for label, fields, code, text in [
        ("B8. メールの形が違う → 400", {"course": "hm2-monitor", "email": "not-an-email"}, 400, "メールアドレス"),
        ("B9. 知らないコース (英検の sku) → 400", {"course": "ep1-std", "email": "a@example.invalid"}, 400, "読み取れませんでした"),
        ("B10. コースなし → 400", {"course": "", "email": "a@example.invalid"}, 400, "読み取れませんでした"),
    ]:
        rr = post_form(fields)
        check(label, rr.status_code == code and text in rr.text and "text/html" in rr.headers.get("content-type", "")
              and "https://site.example.invalid/math-exercise.html" in rr.text, (rr.status_code, rr.text[:300]))
    check("B11. だめなときは決済画面を作らない", len(fake.created) == n_before)
    fake.fail = True
    rr = post_form({"course": "hm2-monitor", "email": "x@example.invalid"})
    check("B12. Stripe の失敗は 502 の HTML", rr.status_code == 502 and "お支払いの画面を用意できませんでした" in rr.text, rr.status_code)
    fake.fail = False
    os.environ["HM2_CHECKOUT_ENABLED"] = "0"
    check("B13. HM2_CHECKOUT_ENABLED=0 で止まる (503)", post_form({"course": "hm2-monitor", "email": "x@example.invalid"}).status_code == 503)
    os.environ["HM2_CHECKOUT_ENABLED"] = "1"

    # ---- K. 基礎パス (hm1) を買った人の割引 ----
    _holds_limit = mod.HM2_HOLDS_PER_IP
    mod.HM2_HOLDS_PER_IP = 50
    _holds_before = dict((k_, list(v_)) for k_, v_ in mod._RATE_LIMIT_STORE.items() if k_[1] == "hm2_checkout_hold")
    conn = mod.db(); c = conn.cursor()
    for sid_, em_, st_, vu_ in [("cs_h1_k1", "kiso@example.invalid", "paid", "2027-03-31"), ("cs_h1_k2", "kiso-old@example.invalid", "paid", "2026-01-31"),
                                ("cs_h1_k3", "kiso-ref@example.invalid", "refunded", "2027-03-31")]:
        c.execute("INSERT INTO hm1_purchases (session_id, email, plan, amount, status, livemode, view_until) VALUES (?,?,?,?,?,?,?)",
                  (sid_, em_, "hm1-monitor", 4980, st_, 1, vu_))
    conn.commit(); conn.close()
    def _last_price():
        kw_ = fake.created[-1]
        return (kw_["line_items"][0]["price_data"]["unit_amount"], kw_["line_items"][0]["price_data"]["product_data"]["name"], kw_["metadata"])
    rk = post_form({"course": "hm2-monitor", "email": "Kiso@Example.invalid"})
    pk = _last_price() if rk.status_code == 303 else (None, "", {})
    check("K1. 基礎パスの人 (同じメール・大文字でも) は 4,980 円・明細に割引の名前・metadata の discount=hm1・total=4980",
          rk.status_code == 303 and pk[0] == 4980 and "基礎パスご購入者の割引" in pk[1] and pk[2].get("discount") == "hm1" and pk[2].get("total") == "4980", (rk.status_code, pk))
    rk2 = post_form({"course": "hm2-monitor", "email": "kiso-old@example.invalid"})
    check("K2. 基礎パスの期限が切れていても割引 (買ったことがあれば)", rk2.status_code == 303 and _last_price()[0] == 4980)
    rk3 = post_form({"course": "hm2-monitor", "email": "kiso-ref@example.invalid"})
    pk3 = _last_price()
    check("K3. 基礎パスを返金した人は割引しない (6,980 円・discount は空)", rk3.status_code == 303 and pk3[0] == 6980 and pk3[2].get("discount") == ""
          and "割引" not in pk3[1], pk3)
    rk4 = post_form({"course": "hm2-monitor", "email": "stranger@example.invalid"})
    check("K4. 基礎パスを買っていない人は 6,980 円", rk4.status_code == 303 and _last_price()[0] == 6980)
    MAILS.clear()
    rkr = mod._hm2_webhook_record({"id": "cs_live_k1", "payment_status": "paid", "livemode": True, "amount_total": 4980,
                                   "customer_details": {"email": "kiso@example.invalid", "name": ""},
                                   "metadata": {"system": "juku-payment-mathexercise", "plan": "hm2-monitor", "discount": "hm1"}})
    kw_mail = [m for m in MAILS if m["to"] == "kiso@example.invalid"]
    check("K5. 割引の支払いも同じ plan で記録 (amount=4,980・期限 5 か月)・案内メールに 4,980円", rkr is True
          and mod._hm2_access("kiso@example.invalid")["until"] == "2027-05-10" and kw_mail and "4,980円" in kw_mail[0]["body"], kw_mail)
    check("K6. 演習パスを買っても基礎パスの期限は変わらない・基礎パスの視聴は付かない", mod._hm1_access("kiso-old@example.invalid")["until"] == ""
          and not mod._hm1_keys_for_email("stranger@example.invalid"))
    plk = client.get("/api/admin/hm2/purchases", headers=ADMIN).json()
    rowk = [p_ for p_ in plk["purchases"] if p_["email"] == "kiso@example.invalid"]
    check("K7. 購入一覧で割引の購入とわかる", rowk and "基礎パスご購入者の割引" in rowk[0]["plan_name"] and rowk[0]["amount"] == 4980, rowk)
    # 点検で出た3点 (12-09)
    created_1208 = int(datetime.datetime(2026, 12, 8, 23, 30, tzinfo=mod.JST).timestamp())
    mod._hm2_webhook_record({"id": "cs_live_late", "created": created_1208, "payment_status": "paid", "livemode": True, "amount_total": 6980,
                             "customer_details": {"email": "late@example.invalid", "name": ""},
                             "metadata": {"system": "juku-payment-mathexercise", "plan": "hm2-monitor"}})
    check("K8. 後から記録しても期限の起点は支払いの日 (created の JST 日付 12-08 → 2027-05-08)",
          mod._hm2_access("late@example.invalid")["until"] == "2027-05-08", mod._hm2_access("late@example.invalid"))
    conn = mod.db(); c = conn.cursor()
    c.execute("INSERT INTO hm2_purchases (session_id, email, plan, amount, status, livemode, view_until) VALUES (?,?,?,?,?,?,?)",
              ("cs_live_old", "old@example.invalid", "hm2-monitor", 6980, "paid", 1, "2026-11-30"))
    c.execute("INSERT INTO hm2_holds (session_id, email, expires_at) VALUES (?,?,?)", ("cs_hold_old", "old@example.invalid", int(time.time()) + 600))
    c.execute("INSERT INTO hm1_purchases (session_id, email, plan, amount, status, livemode, view_until) VALUES (?,?,?,?,?,?,?)",
              ("cs_test_h1t", "testkiso@example.invalid", "hm1-monitor", 4980, "paid", 0, "2027-03-31"))
    conn.commit(); conn.close()
    check("K9. 期限が切れた前の購入者が開いた決済画面も押さえに数える", mod._hm2_live_holds() >= 1 and mod._hm2_live_holds(exclude_email="old@example.invalid") == mod._hm2_live_holds() - 1)
    check("K10. テストモードの基礎パスの行では割引しない", mod._hm2_hm1_buyer("testkiso@example.invalid") is False and mod._hm2_hm1_buyer("kiso@example.invalid") is True)
    conn = mod.db(); c = conn.cursor(); c.execute("DELETE FROM hm2_purchases WHERE session_id IN ('cs_live_k1', 'cs_live_late', 'cs_live_old')"); c.execute("DELETE FROM hm2_holds"); conn.commit(); conn.close()
    for k_ in [k_ for k_ in mod._RATE_LIMIT_STORE if k_[1] == "hm2_checkout_hold"]:   # K で開いた決済画面の数を、K の前に戻す
        mod._RATE_LIMIT_STORE.pop(k_, None)
    mod._RATE_LIMIT_STORE.update(_holds_before)
    mod.HM2_HOLDS_PER_IP = _holds_limit

    # ---- C. 記録 ----
    conn = mod.db(); c = conn.cursor(); c.execute("SELECT COUNT(*) AS n FROM ep1_purchases"); n_ep0 = c.fetchone()["n"]; conn.close()
    MAILS.clear()
    sess = {"id": "cs_live_h1", "object": "checkout.session", "payment_status": "paid", "livemode": True, "amount_total": 6980,
            "customer_details": {"email": "Buyer@Example.invalid", "name": "数学 太郎"},
            "metadata": {"system": "juku-payment-mathexercise", "plan": "hm2-monitor", "total": "6980", "app_id": "HM2-abc123"}}
    r1 = mod._hm2_webhook_record(sess)
    r2 = mod._hm2_webhook_record(dict(sess))
    conn = mod.db(); c = conn.cursor()
    c.execute("SELECT * FROM hm2_purchases"); rows = c.fetchall()
    c.execute("SELECT COUNT(*) AS n FROM ep1_purchases"); n_ep = c.fetchone()["n"]
    conn.close()
    check("C1. 1 行だけ記録 (メールは小文字・plan・金額・期限 = 支払いの日から 5 か月)", r1 is True and r2 is True and len(rows) == 1
          and rows[0]["email"] == "buyer@example.invalid" and rows[0]["plan"] == "hm2-monitor" and rows[0]["amount"] == 6980
          and rows[0]["view_until"] == "2027-05-10" and rows[0]["status"] == "paid", [dict(x) for x in rows])
    welcome = [m for m in MAILS if m["to"] == "buyer@example.invalid"]
    check("C2. 案内メール 1 通 (ログインリンク・期限・質問は受けない・アンケートは書かない・公開中の本数)・塾長へは送らない", len(welcome) == 1 and "?t=" in welcome[0]["body"]
          and "2027年5月10日" in welcome[0]["body"] and "5か月" in welcome[0]["body"] and "質問は受け付けていません" in welcome[0]["body"]
          and "アンケート" not in welcome[0]["body"] and "問題冊子" in welcome[0]["body"] and "授業ノート" not in welcome[0]["body"]
          and "いまは" not in welcome[0]["body"]
          and not [m for m in MAILS if m["to"] == mod.COURSE_CONTACT_EMAIL], [m["subject"] for m in MAILS])
    welcome_link = [ln for ln in welcome[0]["body"].splitlines() if "?t=" in ln] if welcome else []
    check("C3. 英検の表には混ざらない", n_ep == n_ep0)
    MAILS.clear()
    rec("cs_live_h_nosurvey", "nosurvey@example.invalid")
    ns = [m for m in MAILS if m["to"] == "nosurvey@example.invalid"]
    check("C3b. 2人目の案内メールにもアンケートの段はない", len(ns) == 1 and "アンケート" not in ns[0]["body"], ns)
    MAILS.clear()
    rt = rec("cs_test_t1", "testmode@example.invalid", livemode=False)
    check("C5. テストモードは記録しない・メールも送らない", rt is True and not mod._hm2_access("testmode@example.invalid")["until"] and not MAILS)
    MAILS.clear()
    ru = rec("cs_live_bad", "bad@example.invalid", plan="hm2-zzz")
    check("C6. 知らない plan は記録せず塾長に知らせる", ru is True and not mod._hm2_access("bad@example.invalid")["until"]
          and len(MAILS) == 1 and MAILS[0]["to"] == mod.COURSE_CONTACT_EMAIL and "視聴を付けられない" in MAILS[0]["subject"], MAILS)
    conn = mod.db(); conn.cursor().execute("ALTER TABLE hm2_purchases RENAME TO hm2_purchases_tmp"); conn.commit(); conn.close()
    MAILS.clear()
    rf = rec("cs_live_fail", "fail@example.invalid")
    conn = mod.db(); conn.cursor().execute("ALTER TABLE hm2_purchases_tmp RENAME TO hm2_purchases"); conn.commit(); conn.close()
    check("C7. 記録そのものに失敗したら False (webhook が 500 で再送させる)・メールは送らない", rf is False and not MAILS, rf)
    MAILS.clear()
    mod._course_upsert_member("monthly@example.invalid", ["bunpo"], "cus_m1", "月額 花子")
    rm = rec("cs_live_m1", "monthly@example.invalid")
    mem = mod._course_member_by_email("monthly@example.invalid")
    check("C8. 月額講座の受講者が買っても月額講座はそのまま", rm is True and mem is not None and mem["status"] == "active" and mem["courses"] == ["bunpo"], mem)

    # ---- D. 視聴ページ ----
    tok = welcome_link[0].split("?t=", 1)[1].strip() if welcome_link else ""
    vr = client.post("/api/course/login/verify", json={"token": tok})
    check("D1. 案内メールのリンクでパスだけの人もログインできる", vr.status_code == 200 and [c["key"] for c in vr.json().get("courses", [])] == ["hm2-exercise"], vr.text[:300])
    H = {"Authorization": "Bearer " + (vr.json().get("token") or "")} if vr.status_code == 200 else {}
    def add(key, title, yid, pub, notify=True):
        return client.post("/api/admin/course/videos", headers=ADMIN, json={"course_key": key, "title": title, "youtube_url": "https://youtu.be/" + yid, "publish_date": pub, "notify": notify})
    MAILS.clear()
    ra = add("hm2-exercise", "数学Ⅰ 第02章 実数", "MMMMMMMMMM1", "2026-12-10", notify=True)
    tos = sorted(m["to"] for m in MAILS)
    check("D2. 講座に動画を登録できる・登録と同時の通知は期間中の購入者だけ", ra.status_code == 200
          and tos == ["buyer@example.invalid", "monthly@example.invalid", "nosurvey@example.invalid"], (ra.text[:200], tos))
    add("hm2-exercise", "数学Ⅰ 第03章 1次不等式", "MMMMMMMMMM2", "2026-12-10", notify=False)
    add("hm2-exercise", "数学Ⅰ 第04章（先の公開日）", "MMMMMMMMMM3", "2027-01-01", notify=False)
    add("ep1-step", "第01週 ①講義", "EEEEEEEEEE1", "2026-12-10", notify=False)
    me = client.get("/api/course/me", headers=H)
    mj = me.json() if me.status_code == 200 else {}
    vids = sorted(v["title"] for v in mj.get("videos", []))
    check("D3. /me はパスの公開済み動画だけ (公開日前・英検は出ない)", vids == ["数学Ⅰ 第01章 式の計算", "数学Ⅰ 第01章 式の計算（その2）", "数学Ⅰ 第02章 実数", "数学Ⅰ 第03章 1次不等式"], vids)
    check("D4. /me にパスと視聴期限 (英検は付かない)", mj.get("hm2") == [{"key": "hm2-exercise", "name": mod.HM2_COURSE_NAME}] and mj.get("hm2_view_until") == "2027-05-10"
          and not mj.get("ep1") and not mj.get("ep2") and not mj.get("kt"), {k: mj.get(k) for k in ("hm2", "hm2_view_until", "ep1")})
    check("D4b. パスを買っても英検は見られない・英検の購入者の数にも入らない", not mod._ep1_keys_for_email("buyer@example.invalid")
          and "buyer@example.invalid" not in mod._ep1_buyers() and "buyer@example.invalid" not in mod._ep2_buyers())
    set_today("2027-05-10")
    check("D5. 期限の日まではまだ見られる", mod._hm2_keys_for_email("buyer@example.invalid") == ["hm2-exercise"])
    set_today("2027-05-11")
    me_x = client.get("/api/course/me", headers=H)
    check("D6. 期限の翌日は見られない (/me は 401・購入者の数からも外れる)", me_x.status_code == 401 and not mod._hm2_keys_for_email("buyer@example.invalid")
          and "buyer@example.invalid" not in mod._hm2_buyers(), me_x.status_code)
    set_today("2026-12-12")
    MAILS.clear()
    nd = mod._hm2_notify_due(dry_run=False)
    check("D7. 朝のまとめ: 「知らせない」で登録した動画は飛ばす・公開日前は出さない・2 回目は 0",
          nd["sent"] == 0 and mod._hm2_notify_due(dry_run=False)["sent"] == 0, nd)
    set_today("2027-01-01")
    add("hm2-exercise", "数学Ⅰ 第05章 2次関数", "MMMMMMMMMM4", "2027-01-01", notify=False)
    conn = mod.db(); c = conn.cursor(); c.execute("DELETE FROM course_video_notices WHERE email = ?", (mod._WINTER_NOAUTO,)); conn.commit(); conn.close()
    MAILS.clear()
    nd3 = mod._hm2_notify_due(dry_run=False)
    bm = [m for m in MAILS if m["to"] == "buyer@example.invalid"]
    check("D9. 印を外すと 1 人 1 通にまとめて知らせる (期限入り)・2 回目は 0", nd3["recipients"] == 3 and len(bm) == 1 and "2027年5月10日" in bm[0]["body"]
          and "数学Ⅰ 第05章 2次関数" in bm[0]["body"] and mod._hm2_notify_due(dry_run=False)["sent"] == 0, (nd3, [m["subject"] for m in bm]))

    # ---- E. 二重払い ----
    set_today("2026-12-12")
    n0 = len(fake.created)
    rd = post_form({"course": "hm2-monitor", "email": "buyer@example.invalid"})
    check("E1. 期間中の人がもう一度 → 409 の案内 (延長は売らないので進む道は出さない・決済画面は作らない)", rd.status_code == 409 and "すでにお支払い済み" in rd.text
          and "2027年5月10日" in rd.text and "confirm_dup" not in rd.text and len(fake.created) == n0, (rd.status_code, rd.text[:300]))
    rd2 = post_form({"course": "hm2-monitor", "email": "buyer@example.invalid", "confirm_dup": "1"})
    check("E2. confirm_dup=1 を付けても通さない", rd2.status_code == 409 and len(fake.created) == n0)
    MAILS.clear()
    rec("cs_live_tw1", "twice@example.invalid")
    rec("cs_live_tw2", "twice@example.invalid")
    dp = [m for m in MAILS if m["to"] == mod.COURSE_CONTACT_EMAIL and "二重払い" in m["subject"]]
    check("E3. 2 つのタブで両方払った → 2 本目で塾長に二重払いの疑い (1 通)", len(dp) == 1, [m["subject"] for m in MAILS])

    # ---- S. 先着 30 名 ----
    conn = mod.db(); c = conn.cursor(); c.execute("DELETE FROM hm2_holds"); conn.commit(); conn.close()   # B の段で開いた決済画面の押さえを消す
    paid_now = mod._hm2_paid_count()
    js = client.get("/api/hm2/seats")
    j = js.json() if js.status_code == 200 else {}
    check("S1. 残り席 API (個人情報なし・誰でも読める・キャッシュしない)", js.status_code == 200 and j.get("cap") == 30 and j.get("left") == 30 - paid_now
          and j.get("on_sale") is True and j.get("view_months") == 5 and j.get("price") == 6980 and j.get("price_hm1") == 4980 and js.headers.get("access-control-allow-origin") == "*"
          and "no-store" in js.headers.get("cache-control", "") and "@" not in js.text, (js.status_code, js.text, paid_now))
    check("S2. テストモード・知らない plan・記録失敗は席を使わない (本番の paid だけ数える)", paid_now == 5, paid_now)
    MAILS.clear()
    for i in range(30 - paid_now):
        rec(f"cs_live_fill{i}", f"fill{i}@example.invalid")
    full_mails = [m for m in MAILS if m["to"] == mod.COURSE_CONTACT_EMAIL and "そろいました" in m["subject"]]
    check("S3. 30 人目で塾長に「先着30名がそろいました」(1 通)", mod._hm2_paid_count() == 30 and len(full_mails) == 1, [m["subject"] for m in MAILS if m["to"] == mod.COURSE_CONTACT_EMAIL])
    n1 = len(fake.created)
    rs_ = post_form({"course": "hm2-monitor", "email": "late@example.invalid"})
    j2 = client.get("/api/hm2/seats").json()
    check("S4. 30 件で入口を閉じる (410・決済画面を作らない)・残り席 0・on_sale=false", rs_.status_code == 410 and "受付を終了" in rs_.text
          and len(fake.created) == n1 and j2.get("left") == 0 and j2.get("on_sale") is False, (rs_.status_code, j2))
    MAILS.clear()
    rec("cs_live_over", "over@example.invalid")
    ov = [m for m in MAILS if m["to"] == mod.COURSE_CONTACT_EMAIL and "超えて" in m["subject"]]
    check("S5. 同時に開いた画面で 31 人目が払った → 視聴は付ける・塾長に知らせる", mod._hm2_keys_for_email("over@example.invalid") == ["hm2-exercise"] and len(ov) == 1,
          [m["subject"] for m in MAILS])
    def _list_over(**kw):
        return {"data": [{"id": "cs_live_over"}]}
    fake.checkout.Session.list = staticmethod(_list_over)
    MAILS.clear()
    mod._hm2_on_refund({"payment_intent": "pi_over", "amount": 6980, "amount_refunded": 6980, "refunded": True})
    def _list_fill(**kw):
        return {"data": [{"id": "cs_live_fill0"}]}
    fake.checkout.Session.list = staticmethod(_list_fill)
    mod._hm2_on_refund({"payment_intent": "pi_fill0", "amount": 6980, "amount_refunded": 6980, "refunded": True})
    j3 = client.get("/api/hm2/seats").json()
    rs2 = post_form({"course": "hm2-monitor", "email": "late@example.invalid"})
    check("S6. 返金で席が戻る (残り 1・入口が開く)", j3.get("left") == 1 and j3.get("on_sale") is True and rs2.status_code == 303, (j3, rs2.status_code))
    n2 = len(fake.created)
    rs3 = post_form({"course": "hm2-monitor", "email": "late2@example.invalid"})
    rs4 = post_form({"course": "hm2-monitor", "email": "late@example.invalid"})
    check("S7. 残り 1 席を開いた決済画面が押さえている → ほかの人は 409 (決済画面を作らない)・同じ人は開き直せる",
          rs3.status_code == 409 and "手続き中" in rs3.text and rs4.status_code == 303 and len(fake.created) == n2 + 1, (rs3.status_code, rs4.status_code))
    conn = mod.db(); c = conn.cursor(); c.execute("UPDATE hm2_holds SET expires_at = 1"); conn.commit(); conn.close()
    rs5 = post_form({"course": "hm2-monitor", "email": "late2@example.invalid"})
    check("S8. 押さえの期限が切れたら席が戻る", rs5.status_code == 303, rs5.status_code)

    # ---- F. 返金・補い・管理 API ----
    def _list(**kw):
        if "payment_intent" in kw:
            return {"data": [{"id": "cs_live_m1"}]} if kw["payment_intent"] == "pi_m1" else {"data": []}
        return {"data": []}
    fake.checkout.Session.list = staticmethod(_list)
    MAILS.clear()
    rp_part = mod._hm2_on_refund({"payment_intent": "pi_m1", "amount": 6980, "amount_refunded": 1000, "refunded": False})
    check("F1. 一部返金は視聴を止めずに塾長に知らせるだけ", rp_part.get("updated") is False and mod._hm2_access("monthly@example.invalid")["until"]
          and len(MAILS) == 1 and "一部返金" in MAILS[0]["body"], (rp_part, MAILS))
    MAILS.clear()
    rfull = mod._hm2_on_refund({"payment_intent": "pi_m1", "amount": 6980, "amount_refunded": 6980, "refunded": True})
    check("F2. 全額返金で視聴を止める (refunded)・塾長に知らせる", rfull.get("updated") is True and not mod._hm2_access("monthly@example.invalid")["until"]
          and len(MAILS) == 1 and "止めました" in MAILS[0]["body"] and "席が1つ戻ります" in MAILS[0]["body"], (rfull, MAILS))
    def _down(**kw):
        raise RuntimeError("stripe 503")
    fake.checkout.Session.list = staticmethod(_down)
    try:
        mod._hm2_on_refund({"payment_intent": "pi_x", "amount": 6980, "amount_refunded": 6980, "refunded": True})
        raised = False
    except Exception:
        raised = True
    check("F3. 返金の照会が失敗したら例外 (webhook が 500 で再送させる)", raised)
    class _It(list):
        def auto_paging_iter(self):
            return iter(self)
    def _list2(**kw):
        return _It([{"id": "cs_live_missed", "payment_status": "paid", "amount_total": 6980, "livemode": True, "payment_intent": "pi_missed",
                     "customer_details": {"email": "missed@example.invalid"}, "metadata": {"system": "juku-payment-mathexercise", "plan": "hm2-monitor"}},
                    {"id": "cs_ep1", "payment_status": "paid", "metadata": {"system": "juku-payment-eikenp1", "plan": "ep1-std"}},
                    {"id": "cs_live_h1", "payment_status": "paid", "metadata": {"system": "juku-payment-mathexercise", "plan": "hm2-monitor"}}])
    fake.checkout.Session.list = staticmethod(_list2)
    class _PI:
        @staticmethod
        def retrieve(pi, **kw):
            return {"id": pi, "latest_charge": {"amount": 6980, "amount_refunded": 0, "refunded": False, "disputed": False}}
    fake.PaymentIntent = _PI
    s1 = mod._hm2_sync_from_stripe(days=7, dry_run=True)
    s2 = mod._hm2_sync_from_stripe(days=7, dry_run=False)
    s3 = mod._hm2_sync_from_stripe(days=7, dry_run=False)
    check("F4. Stripe から取りこぼしを補う (dry_run は数えるだけ・英検の決済は見ない・2 回目は 0)",
          s1["missing"] == 1 and s1["recorded"] == 0 and s2["recorded"] == 1 and s3["missing"] == 0
          and mod._hm2_access("missed@example.invalid")["until"] == "2027-05-12", (s1, s2, s3))
    check("F5. 管理 API は認証が要る", client.get("/api/admin/hm2/purchases").status_code == 401
          and client.post("/api/admin/hm2/purchases/1/status", json={"status": "refunded"}).status_code in (401, 403))
    pl = client.get("/api/admin/hm2/purchases", headers=ADMIN).json()
    row_m = [p for p in pl["purchases"] if p["email"] == "missed@example.invalid"][0]
    check("F6. 購入一覧 (コース名・期限・期間中か・販売中か・先着の残り)", pl["on_sale"] is True and row_m["active"] is True and row_m["view_until"] == "2027-05-12"
          and row_m["plan_name"].startswith("モニター価格") and pl["seats"] == 30 and pl["seats_left"] == max(0, 30 - mod._hm2_paid_count()), (row_m, pl.get("seats_left")))
    rv = client.post(f"/api/admin/hm2/purchases/{row_m['id']}/status", headers=ADMIN, json={"view_until": "2027-04-30"})
    bad = client.post(f"/api/admin/hm2/purchases/{row_m['id']}/status", headers=ADMIN, json={"view_until": "4/30"})
    check("F7. 期限を延ばせる・日付の形が違えば 400", rv.status_code == 200 and mod._hm2_access("missed@example.invalid")["until"] == "2027-04-30"
          and bad.status_code == 400, (rv.text[:200], bad.status_code))
    rs = client.post(f"/api/admin/hm2/purchases/{row_m['id']}/status", headers=ADMIN, json={"status": "refunded"})
    check("F8. 手で refunded にすると見られない", rs.status_code == 200 and not mod._hm2_access("missed@example.invalid")["until"])
    cm = client.get("/api/admin/course/members", headers=ADMIN).json()["members"]
    bm_ = [m for m in cm if m["email"] == "buyer@example.invalid"]
    check("F9. CEO の受講者一覧にパスと期限が出る (英検と同じ列 ep2_names)", bm_ and bm_[0].get("ep2_names") == [f"{mod.HM2_COURSE_NAME}（2027-05-10まで）"], bm_)
    cv = client.get("/api/admin/course/videos", headers=ADMIN).json()
    h1c = [x for x in (cv.get("ep2_courses") or []) if x["key"] == "hm2-exercise"]
    check("F10. CEO の動画登録の選択肢にパス (英検と同じ欄の後ろ・期間中の人数)", h1c and h1c[0]["active_members"] == len(mod._hm2_buyers()) >= 2
          and [x["key"] for x in cv["ep2_courses"]] == ["ep2-step", "eg2-step", "ep1-step", "hm1-basic", "hm2-exercise", "ej-koubun", "rs1-step"] + [c.key for c in mod.SV_COURSES.values() if not c.parts], cv.get("ep2_courses"))   # 英検2級は準2級と準1級のあいだ (12-19)・最後は難関大 英文解釈 (12-15)

    # ---- G. 署名付き webhook ----
    mod.get_stripe = _orig_get_stripe
    os.environ["STRIPE_WEBHOOK_SECRET"] = "whsec_test_hm2"
    mod.STRIPE_WEBHOOK_SECRET = "whsec_test_hm2"
    import stripe as _stripe_lib
    if int(str(getattr(_stripe_lib, "VERSION", "0")).split(".")[0] or 0) >= 14:
        print(f"  ⏭ G. 署名付き webhook: stripe {_stripe_lib.VERSION} ではスキップ (CI の 11.x で実行)")
    else:
        def _signed(pl_):
            ts2 = int(time.time())
            return {"Stripe-Signature": f"t={ts2},v1=" + hmac.new(b"whsec_test_hm2", f"{ts2}.".encode() + pl_, hashlib.sha256).hexdigest(), "Content-Type": "application/json"}
        payload = json.dumps({"id": "evt_hm2_1", "object": "event", "api_version": "2024-06-20", "created": int(time.time()), "livemode": True,
                              "type": "checkout.session.completed", "data": {"object": {"object": "checkout.session", "id": "cs_wh_h1",
                              "payment_status": "paid", "amount_total": 6980, "customer_details": {"email": "wh@example.invalid", "name": ""},
                              "metadata": {"system": "juku-payment-mathexercise", "plan": "hm2-monitor"}}}}).encode()
        wr = client.post("/api/stripe/webhook", content=payload, headers=_signed(payload))
        check("G1. 署名付き webhook → 記録し、応答は juku-payment skip", wr.status_code == 200 and wr.json().get("skipped_reason") == "juku-payment system tag"
              and mod._hm2_keys_for_email("wh@example.invalid") == ["hm2-exercise"], (wr.status_code, wr.text[:200]))
        payload2 = payload.replace(b"evt_hm2_1", b"evt_hm2_2").replace(b"cs_wh_h1", b"cs_wh_h2").replace(b"wh@example", b"wh2@example")
        conn = mod.db(); conn.cursor().execute("ALTER TABLE hm2_purchases RENAME TO hm2_purchases_tmp"); conn.commit(); conn.close()
        wf = client.post("/api/stripe/webhook", content=payload2, headers=_signed(payload2))
        conn = mod.db(); conn.cursor().execute("ALTER TABLE hm2_purchases_tmp RENAME TO hm2_purchases"); conn.commit(); conn.close()
        wr2 = client.post("/api/stripe/webhook", content=payload2, headers=_signed(payload2))
        check("G2. 記録に失敗したら 500 (Stripe が再送)・同じイベントの再送で記録できる", wf.status_code == 500 and wr2.status_code == 200
              and mod._hm2_keys_for_email("wh2@example.invalid") == ["hm2-exercise"], (wf.status_code, wr2.text[:200]))

    # ---- H. 画面と表記 ----
    app_js = read("payment/app.js")
    check("H1. 月謝アプリの Stripe 取込は juku-payment-mathexercise を除外・?v= を上げた", "system === 'juku-payment-mathexercise')" in app_js
          and (re.search(r"app\.js\?v=(\d{8}[a-z-]*)", read("payment/index.html")) or [None, ""])[1] >= "20261204")
    cvh = read("course-videos.html")
    check("H2. 視聴ページにパスの説明と期限", "id=\"hm2Note\"" in cvh and "me.hm2_view_until" in cvh and "(me.hm2 || [])" in cvh and "高校数学 入試標準の演習" in cvh and "id=\"hm1Note\"" in cvh)
    ceo = read("ceo.html")
    check("H3. CEO の動画登録の選択肢の見出しに数学", "addEp2Options(d.ep2_courses" in ceo and "数学の見放題パス・演習パス" in ceo)
    legal = read("legal.html")
    sec = legal.split('id="tokusho-mathexercise"', 1)[1].split("</section>", 1)[0] if 'id="tokusho-mathexercise"' in legal else ""
    check("H4. 特商法の表記の金額・人数・期限がサーバと同じ", "6,980円" in sec and "13,800円" in sec and "先着30名" in sec
          and "お支払いの日から5か月" in sec and "質問" in sec and "#tokusho-mathexercise" in legal and "32本" in sec
          and "2,000円引き" in sec and "4,980円" in sec and "AI の合成音声" in sec and 'id="tokusho-mathbasic"' in legal, sec[:200])

    rg = client.get("/api/hm2/checkout")
    check("Z1. GET の決済入口は日本語の案内 (Not Found にしない)・戻り先は math-exercise",
          rg.status_code == 400 and "申込ページでもう一度" in rg.text and "Not Found" not in rg.text and "math-exercise" in rg.text, (rg.status_code, rg.text[:200]))
    eg = mod._hm2_error_page("テスト")
    check("Z2. エラー画面は「ブラウザの「戻る」」の文 (「このタブを閉じて」は出さない)",
          "ブラウザの「戻る」" in eg.body.decode() and "このタブを閉じて" not in eg.body.decode())
    check("Z3. 閲覧数の記録に math-exercise のページ", "math-exercise" in mod._WINTER_PV_PAGES)

    # ---- W. 本体 webhook の分岐・C3 の文字数 ----
    msrc = read("server/main.py")
    mw = re.search(r'if event\["type"\] == "checkout\.session\.completed":(.{0,2500})', msrc, re.S)
    check("W1. checkout.session.completed の分岐は数学のパスも記録し、juku-payment skip が 2500 字以内に残る",
          bool(mw) and "HM2_SYSTEM_TAG: _hm2_webhook_record" in mw.group(1) and '_meta_system.startswith("juku-payment")' in mw.group(1))
    check("W2. 返金の分岐に数学のパス", "_hm2_on_refund(charge)" in msrc)

    print()
    if FAILURES:
        print(f"❌ {len(FAILURES)} 件失敗: {FAILURES}")
        sys.exit(1)
    print("✅ すべて合格")


if __name__ == "__main__":
    main()
