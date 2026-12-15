#!/usr/bin/env python3
"""📘 難関大 構文で読む英文解釈 (/api/ej/checkout・本体 webhook の記録・人ごとの視聴期限・視聴ページ・返金) の回帰テスト。
in-process・一時 SQLite。Stripe は偽物、メールは記録器 (ネットワーク不要)。英検準1級講座 (test_ep1_eikenp1_course.py) と同じ形。

  A. 料金と期限: 19,800 円の 1 コース。期限 = 支払い日 + EJ_VIEW_MONTHS か月
  B. 決済の入口: 受付の日の前は閉じる・全20回が公開されるまで閉じる・フォーム送信 → Stripe へ 303・だめなときは日本語の HTML
  C. 記録: 1 行・案内メール・再送で増えない・テストモードは記録しない・表に無いコースは塾長へ・月額講座はそのまま
  D. 視聴ページ: 講座だけの人もログインできる・/me に講座と期限・期限を過ぎたら見られない
  E. 二重払い: 期間中の人は確認画面・「進む」で決済画面・2 つのタブで両方払ったら塾長へ
  F. 返金・管理 API (認証・期限の変更)・CEO の選択肢
  G. 署名付き webhook (stripe 11.x の CI で実行)
  H. 画面と表記: 月謝アプリの取込で除外・視聴ページ・CEO の見出し・特商法の金額と期間・講師名/書名/合成音声を書かない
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
    tmpdb = os.path.join(tempfile.mkdtemp(prefix="ej_"), "test.db")
    os.environ.update({
        "DB_PATH": tmpdb, "DATABASE_URL": "", "STRIPE_SECRET_KEY": "sk_test_dummy_for_ej", "STRIPE_WEBHOOK_SECRET": "",
        "MONITORING_ENABLED": "0", "POST_DEPLOY_SMOKE_ENABLED": "0", "EXAM_QUESTIONS_ENABLED": "0",
        "RESEND_API_KEY": "re_dummy", "BASE_URL": "https://example.invalid", "WINTER_SITE_URL": "https://site.example.invalid",
        "EJ_SALES_FROM": "",
    })
    spec = importlib.util.spec_from_file_location("aijuku_main_ej", MAIN_PY)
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
    print("📘 難関大 構文で読む英文解釈 回帰テスト")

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
    M = mod.EJ_VIEW_MONTHS
    am = mod._ep1_add_months

    # ---- A. 料金と期限 ----
    check("A1. 19,800 円の 1 コース", list(mod.EJ_PRODUCTS) == ["ej-std"] and mod.EJ_PRODUCTS["ej-std"]["price"] == 19800 == mod.EJ_PRICE)
    check("A2. 講座キーは月額講座・冬期講習・過去問・英検と重ならない", mod.EJ_COURSE_KEY not in mod.COURSE_KEYS and mod.EJ_COURSE_KEY not in mod.KT_COURSES
          and mod.EJ_COURSE_KEY not in (mod.EP1_COURSE_KEY, mod.EP2_COURSE_KEY, mod.HM1_COURSE_KEY, mod.HM2_COURSE_KEY)
          and not mod._winter_is_video_key(mod.EJ_COURSE_KEY) and mod._course_key_name(mod.EJ_COURSE_KEY) == mod.EJ_COURSE_NAME)
    check("A3. 全20回・視聴期間は 1〜24 か月", mod.EJ_TOTAL_VIDEOS == 20 and 1 <= M <= 24)
    check("A4. 決済のタグは他の講座と別", mod.EJ_SYSTEM_TAG == "juku-payment-eikaishaku"
          and mod.EJ_SYSTEM_TAG not in (mod.EP1_SYSTEM_TAG, mod.EP2_SYSTEM_TAG, mod.HM1_SYSTEM_TAG, mod.HM2_SYSTEM_TAG, mod.NM_SYSTEM_TAG, mod.KT_SYSTEM_TAG))

    # ---- B. 決済の入口 ----
    def post_form(fields):
        body = urllib.parse.urlencode(fields, doseq=True)
        return client.post("/api/ej/checkout", content=body, headers={"Content-Type": "application/x-www-form-urlencoded"}, follow_redirects=False)
    def add(title, yid, pub, notify=False, key="ej-koubun"):
        return client.post("/api/admin/course/videos", headers=ADMIN, json={"course_key": key, "title": title, "youtube_url": "https://youtu.be/" + yid,
                                                                           "publish_date": pub, "notify": notify})
    set_today("2027-01-10")
    rr = post_form({"email": "a@example.invalid"})
    check("B1. 受付の日の前 (EJ_SALES_FROM が空) は 403・決済画面を作らない", rr.status_code == 403 and "まだお申し込みの受付を始めていません" in rr.text
          and not fake.created and "難関大 構文で読む英文解釈" in rr.text and "英検" not in rr.text, (rr.status_code, rr.text[:200]))
    mod.EJ_SALES_FROM = "2027-01-11"
    check("B2. 開始日の前日もまだ閉じている", post_form({"email": "a@example.invalid"}).status_code == 403 and not fake.created)
    mod.EJ_SALES_FROM = "2027-1-9"
    check("B3. EJ_SALES_FROM の形が違えば開かない", not mod._ej_on_sale("2027-12-31"))
    mod.EJ_SALES_FROM = "2027-01-10"
    rv0 = post_form({"email": "a@example.invalid"})
    check("B4. 公開中の動画が 0 本なら売らない (503)", rv0.status_code == 503 and "準備中" in rv0.text and not fake.created, rv0.status_code)
    for i in range(1, 20):
        add(f"第{i:02d}回", f"JJJJJJJJJ{i:02d}"[-11:], "2027-01-01")
    add("第05回 撮り直し（旧い行を非公開にし忘れ）", "JJJJJJJJR05", "2027-01-01")
    rdup = post_form({"email": "a@example.invalid"})
    check("B4b. 撮り直しの二重登録で行が 20 でも、第20回が無ければ売らない (回の番号で数える)", rdup.status_code == 503 and not fake.created
          and mod._ej_ready_count(mod._ej_published_videos()) == 19, rdup.status_code)
    add("第20回 総合演習（先の公開日）", "JJJJJJJJJ20", "2027-01-20")
    rv1 = post_form({"email": "a@example.invalid"})
    st = client.get("/api/ej/status").json()
    check("B5. 19 本だけ公開 (20 本目は公開日前) → まだ売らない・/status も on_sale=false", rv1.status_code == 503 and not fake.created
          and st.get("on_sale") is False and st.get("price") == 19800, (rv1.status_code, st))
    set_today("2027-01-20")
    st2 = client.get("/api/ej/status").json()
    t0 = int(time.time())
    r = post_form({"email": " Buyer@Example.invalid ", "app_id": "EJ-abc123"})
    kw = fake.created[-1] if fake.created else {}
    check("B6. 全20回が公開 → /status は on_sale=true", st2.get("on_sale") is True and st2.get("view_months") == M, st2)
    check("B7. フォーム送信 → Stripe の決済画面へ 303", r.status_code == 303 and r.headers.get("location", "").startswith("https://checkout.stripe.com/"), r.status_code)
    li = (kw.get("line_items") or [{}])[0]
    check("B8. 明細は 19,800 円・1 回払い・メールは小文字", kw.get("mode") == "payment" and li.get("price_data", {}).get("unit_amount") == 19800
          and li.get("price_data", {}).get("currency") == "jpy" and "難関大 構文で読む英文解釈" in li.get("price_data", {}).get("product_data", {}).get("name", "")
          and kw.get("customer_email") == "buyer@example.invalid", kw)
    meta = kw.get("metadata") or {}
    check("B9. metadata.system・plan・app_id・page", meta.get("system") == "juku-payment-eikaishaku" and meta.get("plan") == "ej-std"
          and meta.get("app_id") == "EJ-abc123" and meta.get("page") == "eikaishaku" and kw.get("client_reference_id") == "ej-EJ-abc123"
          and (kw.get("payment_intent_data") or {}).get("metadata", {}).get("system") == "juku-payment-eikaishaku", meta)
    check("B10. 戻り先は eikaishaku-thanks.html / eikaishaku.html・有効期限は約 23 時間",
          kw.get("success_url", "").startswith("https://site.example.invalid/eikaishaku-thanks.html?session_id=")
          and kw.get("cancel_url") == "https://site.example.invalid/eikaishaku.html?canceled=1"
          and abs(int(kw.get("expires_at") or 0) - (t0 + 23 * 3600)) < 120, (kw.get("success_url"), kw.get("cancel_url")))
    n_before = len(fake.created)
    rb = post_form({"email": "not-an-email"})
    rc = post_form({"email": "c@example.invalid", "course": "ej-plus"})
    check("B11. メールの形が違う・知らないコースは 400 (日本語)", rb.status_code == 400 and "メールアドレス" in rb.text and rc.status_code == 400
          and len(fake.created) == n_before)
    fake.fail = True
    rs = post_form({"email": "d@example.invalid"})
    fake.fail = False
    check("B12. Stripe が落ちていたら 502 (日本語)", rs.status_code == 502 and "お支払いの画面を用意できませんでした" in rs.text)
    os.environ["EJ_CHECKOUT_ENABLED"] = "0"
    rx = post_form({"email": "d@example.invalid"})
    stx = client.get("/api/ej/status").json()
    os.environ.pop("EJ_CHECKOUT_ENABLED")
    check("B13. EJ_CHECKOUT_ENABLED=0 で止まる (/status も false)", rx.status_code == 503 and stx.get("on_sale") is False)

    # ---- C. 記録 ----
    MAILS.clear()
    sess = {"id": "cs_live_j1", "object": "checkout.session", "payment_status": "paid", "livemode": True, "amount_total": 19800,
            "customer_details": {"email": "Buyer@Example.invalid", "name": "構文 太郎"},
            "metadata": {"system": "juku-payment-eikaishaku", "plan": "ej-std", "total": "19800", "app_id": "EJ-abc123"}}
    r1 = mod._ej_webhook_record(sess)
    r2 = mod._ej_webhook_record(dict(sess))
    conn = mod.db(); c = conn.cursor(); c.execute("SELECT * FROM ej_purchases"); rows = c.fetchall(); conn.close()
    exp_until = am("2027-01-20", M)
    check("C1. 1 行だけ記録 (メールは小文字・plan・金額・期限 = 支払い日 + 期間)", r1 is True and r2 is True and len(rows) == 1
          and rows[0]["email"] == "buyer@example.invalid" and rows[0]["plan"] == "ej-std" and rows[0]["amount"] == 19800
          and rows[0]["view_until"] == exp_until and rows[0]["status"] == "paid", [dict(x) for x in rows])
    welcome = [m for m in MAILS if m["to"] == "buyer@example.invalid"]
    y, mo, d = exp_until.split("-")
    check("C2. 案内メール 1 通 (ログインリンク・期限・全20回・テキスト 3 点)・塾長へは送らない", len(welcome) == 1 and "?t=" in welcome[0]["body"]
          and f"{int(y)}年{int(mo)}月{int(d)}日" in welcome[0]["body"] and "全20回" in welcome[0]["body"] and "解答解説" in welcome[0]["body"]
          and not [m for m in MAILS if m["to"] == mod.COURSE_CONTACT_EMAIL], [m["subject"] for m in MAILS])
    welcome_link = [ln for ln in welcome[0]["body"].splitlines() if "?t=" in ln] if welcome else []
    rt = mod._ej_webhook_record({"id": "cs_test_t1", "livemode": False, "payment_status": "paid", "customer_email": "testmode@example.invalid",
                                 "metadata": {"system": "juku-payment-eikaishaku", "plan": "ej-std"}})
    check("C3. テストモードの決済は記録しない (EJ_RECORD_TEST が無いとき)", rt is True and not mod._ej_keys_for_email("testmode@example.invalid"))
    MAILS.clear()
    ru = mod._ej_webhook_record({"id": "cs_live_bad", "payment_status": "paid", "livemode": True, "customer_email": "bad@example.invalid",
                                 "metadata": {"system": "juku-payment-eikaishaku", "plan": "ej-plus"}})
    check("C4. 表に無いコースは記録せず塾長へ知らせる", ru is True and not mod._ej_keys_for_email("bad@example.invalid")
          and any("視聴を付けられない" in m["subject"] for m in MAILS if m["to"] == mod.COURSE_CONTACT_EMAIL))
    conn = mod.db(); conn.cursor().execute("ALTER TABLE ej_purchases RENAME TO ej_purchases_tmp"); conn.commit(); conn.close()
    rf = mod._ej_webhook_record({"id": "cs_live_fail", "payment_status": "paid", "livemode": True, "customer_email": "fail@example.invalid",
                                 "metadata": {"system": "juku-payment-eikaishaku", "plan": "ej-std"}})
    conn = mod.db(); conn.cursor().execute("ALTER TABLE ej_purchases_tmp RENAME TO ej_purchases"); conn.commit(); conn.close()
    check("C5. 記録できなければ False (webhook が 500 で再送させる)", rf is False)
    mod._course_upsert_member("monthly@example.invalid", ["bunpo"], "cus_m1", "月額 花子")
    rm = mod._ej_webhook_record({"id": "cs_live_m1", "payment_status": "paid", "livemode": True, "amount_total": 19800,
                                 "customer_details": {"email": "monthly@example.invalid"}, "metadata": {"system": "juku-payment-eikaishaku", "plan": "ej-std"}})
    mem = mod._course_member_by_email("monthly@example.invalid")
    check("C6. 月額講座の受講者が買っても月額講座はそのまま", rm is True and mem is not None and mem["status"] == "active" and mem["courses"] == ["bunpo"], mem)

    # ---- D. 視聴ページ ----
    tok = welcome_link[0].split("?t=", 1)[1].strip() if welcome_link else ""
    vr = client.post("/api/course/login/verify", json={"token": tok})
    check("D1. 案内メールのリンクで講座だけの人もログインできる", vr.status_code == 200 and [c["key"] for c in vr.json().get("courses", [])] == ["ej-koubun"], vr.text[:300])
    H = {"Authorization": "Bearer " + (vr.json().get("token") or "")} if vr.status_code == 200 else {}
    add("英検 準1級の回", "EEEEEEEEEE1", "2027-01-01", key="ep1-step")
    me = client.get("/api/course/me", headers=H)
    mj = me.json() if me.status_code == 200 else {}
    vids = [v["title"] for v in mj.get("videos", [])]
    check("D2. /me は講座の 21 本だけ (撮り直しの行を含む・英検の動画は出ない)", len(vids) == 21 and "英検 準1級の回" not in vids and "第01回" in vids, vids[:3])
    check("D3. /me に講座と視聴期限 (英検は付かない)", mj.get("ej") == [{"key": "ej-koubun", "name": mod.EJ_COURSE_NAME}] and mj.get("ej_view_until") == exp_until
          and not mj.get("ep1") and not mj.get("ep2") and not mj.get("hm2"), {k: mj.get(k) for k in ("ej", "ej_view_until", "ep1")})
    check("D4. 英文解釈を買っても英検講座は見られない", not mod._ep1_keys_for_email("buyer@example.invalid") and not mod._ep2_keys_for_email("buyer@example.invalid"))
    check("D5. 期限の日までは見られて、翌日からは見られない", mod._ej_keys_for_email("buyer@example.invalid", exp_until) == ["ej-koubun"]
          and mod._ej_keys_for_email("buyer@example.invalid", (datetime.date.fromisoformat(exp_until) + datetime.timedelta(days=1)).isoformat()) == [])

    # ---- E. 二重払い ----
    n0 = len(fake.created)
    rd = post_form({"email": "buyer@example.invalid"})
    check("E1. 期間中の人がもう一度申し込む → 確認画面 (決済画面は作らない)", rd.status_code == 200 and "すでにお支払い済み" in rd.text
          and f"今日から{M}か月" in rd.text and len(fake.created) == n0, (rd.status_code, rd.text[:300]))
    rd2 = post_form({"email": "buyer@example.invalid", "confirm_dup": "1"})
    check("E2. 確認画面の「進む」(confirm_dup=1) で決済画面へ", rd2.status_code == 303 and len(fake.created) == n0 + 1)
    MAILS.clear()
    mod._ej_webhook_record({"id": "cs_live_j2", "payment_status": "paid", "livemode": True, "amount_total": 19800,
                            "customer_details": {"email": "buyer@example.invalid"}, "metadata": {"system": "juku-payment-eikaishaku", "plan": "ej-std"}})
    dp = [m for m in MAILS if m["to"] == mod.COURSE_CONTACT_EMAIL and "二重払い" in m["subject"]]
    check("E3. 期間中に 2 本目の支払い → 塾長に二重払いの疑い (1 通)", len(dp) == 1, [m["subject"] for m in MAILS])

    # ---- F. 返金・管理 API ----
    def _list(**kw):
        if "payment_intent" in kw:
            return {"data": [{"id": "cs_live_j2"}]} if kw["payment_intent"] == "pi_j2" else {"data": []}
        return {"data": []}
    fake.checkout.Session.list = staticmethod(_list)
    MAILS.clear()
    rp_part = mod._ej_on_refund({"payment_intent": "pi_j2", "amount": 19800, "amount_refunded": 5000, "refunded": False})
    conn = mod.db(); c = conn.cursor(); c.execute("SELECT status FROM ej_purchases WHERE session_id = 'cs_live_j2'"); stp = c.fetchone()["status"]; conn.close()
    check("F1. 一部返金は視聴を止めず塾長へ知らせる", rp_part.get("full") is False and stp == "paid" and any("一部返金" in m["body"] for m in MAILS))
    rfull = mod._ej_on_refund({"payment_intent": "pi_j2", "amount": 19800, "amount_refunded": 19800, "refunded": True})
    conn = mod.db(); c = conn.cursor(); c.execute("SELECT status FROM ej_purchases WHERE session_id = 'cs_live_j2'"); stf = c.fetchone()["status"]; conn.close()
    check("F2. 全額返金でその決済は refunded (1 本目の購入は見られるまま)", rfull.get("updated") is True and stf == "refunded"
          and mod._ej_keys_for_email("buyer@example.invalid") == ["ej-koubun"])
    def _down(**kw):
        raise RuntimeError("stripe down")
    fake.checkout.Session.list = staticmethod(_down)
    try:
        mod._ej_on_refund({"payment_intent": "pi_x", "amount": 19800, "amount_refunded": 19800, "refunded": True})
        raised = False
    except Exception:
        raised = True
    check("F3. 照会に失敗したら例外 (webhook が 500 で再送)", raised)
    fake.checkout.Session.list = staticmethod(lambda **kw: {"data": []})
    check("F4. 管理 API は認証が要る", client.get("/api/admin/ej/purchases").status_code == 401
          and client.post("/api/admin/ej/purchases/1/status", json={"status": "refunded"}).status_code in (401, 403))
    pl = client.get("/api/admin/ej/purchases", headers=ADMIN).json()
    row_m = next((p for p in pl.get("purchases", []) if p["email"] == "monthly@example.invalid"), None)
    check("F5. 購入一覧 (合計・受付・本数)", row_m is not None and pl.get("paid_total") == 19800 * 2 and pl.get("on_sale") is True
          and pl.get("published_videos") == 20 and len(mod._ej_published_videos()) == 21 and pl.get("total_videos") == 20, {k: pl.get(k) for k in ("paid_total", "on_sale", "published_videos")})
    rv = client.post(f"/api/admin/ej/purchases/{row_m['id']}/status", headers=ADMIN, json={"view_until": "2027-02-01"})
    bad = client.post(f"/api/admin/ej/purchases/{row_m['id']}/status", headers=ADMIN, json={"view_until": "2/1"})
    check("F6. 期限を変えられる・形が違えば 400", rv.status_code == 200 and bad.status_code == 400
          and mod._ej_access("monthly@example.invalid")["until"] == "2027-02-01")
    rs2 = client.post(f"/api/admin/ej/purchases/{row_m['id']}/status", headers=ADMIN, json={"status": "refunded"})
    check("F7. status=refunded で視聴が止まる", rs2.status_code == 200 and not mod._ej_keys_for_email("monthly@example.invalid"))
    cv = client.get("/api/admin/course/videos", headers=ADMIN).json()
    ejc = [x for x in cv.get("ep2_courses", []) if x["key"] == "ej-koubun"]
    check("F8. CEO の動画登録の選択肢に講座 (期間中の人数)", ejc and ejc[0]["active_members"] == len(mod._ej_buyers()) == 1, cv.get("ep2_courses"))
    cm = client.get("/api/admin/course/members", headers=ADMIN).json().get("members", [])
    bm = next((m for m in cm if m["email"] == "buyer@example.invalid"), {})
    check("F9. CEO の受講者一覧に講座名と期限", any(mod.EJ_COURSE_NAME in n for n in bm.get("ep2_names", [])), bm.get("ep2_names"))
    MAILS.clear()
    nd = mod._ej_notify_due(dry_run=True)
    check("F10. お知らせ: 案内メールで知らせた動画は送り直さない", nd.get("recipients") == 0, nd)

    # ---- G. 署名付き webhook ----
    mod.get_stripe = _orig_get_stripe
    os.environ["STRIPE_WEBHOOK_SECRET"] = "whsec_test_ej"
    mod.STRIPE_WEBHOOK_SECRET = "whsec_test_ej"
    import stripe as _stripe_lib
    if int(str(getattr(_stripe_lib, "VERSION", "0")).split(".")[0] or 0) >= 14:
        print(f"  ⏭ G. 署名付き webhook: stripe {_stripe_lib.VERSION} ではスキップ (CI の 11.x で実行)")
    else:
        def _signed(pl_):
            ts2 = int(time.time())
            return {"Stripe-Signature": f"t={ts2},v1=" + hmac.new(b"whsec_test_ej", f"{ts2}.".encode() + pl_, hashlib.sha256).hexdigest(), "Content-Type": "application/json"}
        payload = json.dumps({"id": "evt_ej_1", "object": "event", "api_version": "2024-06-20", "created": int(time.time()), "livemode": True,
                              "type": "checkout.session.completed", "data": {"object": {"object": "checkout.session", "id": "cs_wh_j1",
                              "payment_status": "paid", "amount_total": 19800, "customer_details": {"email": "wh@example.invalid", "name": ""},
                              "metadata": {"system": "juku-payment-eikaishaku", "plan": "ej-std"}}}}).encode()
        wr = client.post("/api/stripe/webhook", content=payload, headers=_signed(payload))
        check("G1. 署名付き webhook → 記録し、応答は juku-payment skip", wr.status_code == 200 and wr.json().get("skipped_reason") == "juku-payment system tag"
              and mod._ej_keys_for_email("wh@example.invalid") == ["ej-koubun"], (wr.status_code, wr.text[:200]))
        payload2 = payload.replace(b"evt_ej_1", b"evt_ej_2").replace(b"cs_wh_j1", b"cs_wh_j2").replace(b"wh@example", b"wh2@example")
        conn = mod.db(); conn.cursor().execute("ALTER TABLE ej_purchases RENAME TO ej_purchases_tmp"); conn.commit(); conn.close()
        wf = client.post("/api/stripe/webhook", content=payload2, headers=_signed(payload2))
        conn = mod.db(); conn.cursor().execute("ALTER TABLE ej_purchases_tmp RENAME TO ej_purchases"); conn.commit(); conn.close()
        wr2 = client.post("/api/stripe/webhook", content=payload2, headers=_signed(payload2))
        check("G2. 記録に失敗したら 500 (Stripe が再送)・同じイベントの再送で記録できる", wf.status_code == 500 and wr2.status_code == 200
              and mod._ej_keys_for_email("wh2@example.invalid") == ["ej-koubun"], (wf.status_code, wr2.text[:200]))

    # ---- H. 画面と表記 ----
    app_js = read("payment/app.js")
    check("H1. 月謝アプリの Stripe 取込は juku-payment-eikaishaku を除外・?v= を上げた", "system === 'juku-payment-eikaishaku')" in app_js
          and (re.search(r"app\.js\?v=(\d{8})", read("payment/index.html")) or [None, ""])[1] >= "20261215")
    cvh = read("course-videos.html")
    check("H2. 視聴ページに講座の説明と期限", 'id="ejNote"' in cvh and "me.ej_view_until" in cvh and "(me.ej || [])" in cvh and "難関大 構文で読む英文解釈・" in cvh)
    ceo = read("ceo.html")
    check("H3. CEO の選択肢の見出しに講座", "addEp2Options(d.ep2_courses" in ceo and "難関大 英文解釈" in ceo)
    legal = read("legal.html")
    sec = legal.split('id="tokusho-eikaishaku"', 1)[1].split("</section>", 1)[0] if 'id="tokusho-eikaishaku"' in legal else ""
    check("H4. 特商法の金額・期間がサーバと同じ", "19,800円" in sec and f"お支払いの日から{M}か月" in sec and "#tokusho-eikaishaku" in legal, sec[:200])
    check("H5. 特商法を含め声の作り方を書かない (塾長 12-15「講義の声はAI音声とは書かないで」)", sec and "合成音声" not in sec and "AI" not in sec and "ナレーション" not in sec)
    msrc = read("server/main.py")
    ejsrc = msrc.split("# 📘 難関大 構文で読む英文解釈 (動画 全20回", 1)[1].split("# 📐 高校数学 文系の基礎講座 見放題パス", 1)[0]
    check("H6. 購入者へのメール・画面の文に合成音声・AI の声を書かない", "合成音声" not in ejsrc and "AIナレーション" not in ejsrc)

    # ---- Z. 入口の GET・エラー画面 ----
    rg = client.get("/api/ej/checkout")
    check("Z1. GET の決済入口は日本語の案内・戻り先は eikaishaku", rg.status_code == 400 and "申込ページでもう一度" in rg.text and "eikaishaku" in rg.text,
          (rg.status_code, rg.text[:200]))

    # ---- W. 本体 webhook の分岐・2500 字 ----
    mw = re.search(r'if event\["type"\] == "checkout\.session\.completed":(.{0,2500})', msrc, re.S)
    check("W1. checkout.session.completed の分岐で記録し、juku-payment skip が 2500 字以内に残る",
          bool(mw) and "EJ_SYSTEM_TAG: _ej_webhook_record" in mw.group(1) and '_meta_system.startswith("juku-payment")' in mw.group(1))
    check("W2. 返金の分岐に講座", "_ej_on_refund(charge)" in msrc)

    print()
    if FAILURES:
        print(f"❌ {len(FAILURES)} 件失敗: {FAILURES}")
        sys.exit(1)
    print("✅ すべて合格")


if __name__ == "__main__":
    main()
