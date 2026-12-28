#!/usr/bin/env python3
"""🧮 科目の月額プラン (数学・国語・理科・社会の自作動画・/api/sp/checkout・月額の定期課金) の回帰テスト。
in-process・一時 SQLite。Stripe は偽物、メールは記録器 (ネットワーク不要)。数学の見放題パス (test_hm1_mathbasic_pass.py) と同じ形。

  A. プランと値段: 1科目 1,500・2科目 2,500・3科目 3,300・全科目 3,980・全科目＋英語 5,980 円 / 申込ページの選び方 → プラン
  B. 決済の入口: 販売開始前・動画が無い科目があると閉じる・フォーム送信 → Stripe (月額) へ 303・日本語の HTML
  C. 見られる科目: Stripe の Price の lookup_key / metadata.combo から科目を決める (全科目＋英語は英語の 3 講座も)
  D. 決済完了: course_members に科目が入る・案内メール (今日から全部・AI の声・質問なし・解約) ・塾長への知らせ・英語講座の文面は使わない
  E. 二重の契約: 科目プラン契約中・全科目＋英語で英語の講座を契約中は入口で止める
  F. 視聴ページ: 科目の動画が見られる・他の科目は見えない・sp の一覧
  G. 通塾生の付与: CEO で付ける → 全科目が見える・ログインリンク・外すと見えない・認証
  H. 画面と表記: Vercel の英語講座の案内メールは科目プランでは送らない・CEO の選択肢・視聴ページ・特商法・状態 API
"""
import base64
import datetime
import hashlib
import hmac
import importlib.util
import os
import sys
import tempfile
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
    tmpdb = os.path.join(tempfile.mkdtemp(prefix="sp_"), "test.db")
    os.environ.update({
        "DB_PATH": tmpdb, "DATABASE_URL": "", "STRIPE_SECRET_KEY": "sk_test_dummy_for_sp", "STRIPE_WEBHOOK_SECRET": "",
        "MONITORING_ENABLED": "0", "POST_DEPLOY_SMOKE_ENABLED": "0", "EXAM_QUESTIONS_ENABLED": "0",
        "RESEND_API_KEY": "re_dummy", "BASE_URL": "https://example.invalid", "WINTER_SITE_URL": "https://site.example.invalid",
        "SP_SALES_FROM": "",
    })
    spec = importlib.util.spec_from_file_location("aijuku_main_sp", MAIN_PY)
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
        self.sessions, self.prices, self.products = [], [], []
        outer = self

        class _Session:
            @staticmethod
            def create(**kw):
                outer.sessions.append(kw)
                n = len(outer.sessions)
                return {"id": f"cs_test_{n}", "url": f"https://checkout.stripe.com/c/pay/cs_test_{n}"}

        class _Checkout:
            Session = _Session

        class _Price:
            @staticmethod
            def list(lookup_keys=None, active=True, limit=1):
                return {"data": [p for p in outer.prices if p["lookup_key"] in (lookup_keys or [])][:limit]}

            @staticmethod
            def create(**kw):
                for p in outer.prices:   # transfer_lookup_key
                    if p["lookup_key"] == kw.get("lookup_key"):
                        p["lookup_key"] = ""
                p = dict(kw, id=f"price_{len(outer.prices) + 1}")
                outer.prices.append(p)
                return p

        class _Product:
            @staticmethod
            def create(**kw):
                outer.products.append(kw)
                return {"id": f"prod_{len(outer.products)}"}
        self.checkout, self.Price, self.Product = _Checkout, _Price, _Product


def read(rel):
    with open(os.path.join(REPO, rel), encoding="utf-8") as f:
        return f.read()


def form_post(client, data):
    return client.post("/api/sp/checkout", content=urllib.parse.urlencode(data, doseq=True).encode(),
                       headers={"Content-Type": "application/x-www-form-urlencoded"}, follow_redirects=False)


def main():
    mod = load_main()
    from fastapi.testclient import TestClient
    client = TestClient(mod.app)
    print("🧮 科目の月額プラン 回帰テスト")

    STRIPE = {"eng@example.invalid": {"courses": ["bunpo"], "customer_id": "cus_e1", "name": "英語 花子"}}
    def fake_fetch(email, customer_id=""):
        if email in STRIPE:
            return dict(STRIPE[email], found=True)
        return {"courses": [], "customer_id": "", "name": "", "found": False}
    mod._course_fetch_from_stripe = fake_fetch
    MAILS = []
    mod._course_send_email = lambda to, subject, body: (MAILS.append({"to": to, "subject": subject, "body": body}) or {"sent": True})
    mod._email_rate_limit = lambda *a, **k: None
    fake = FakeStripe()
    mod.get_stripe = lambda: fake
    ADMIN = {"Authorization": "Bearer " + admin_token(mod)}

    # ---- A. プランと値段 ----
    P = mod.SP_PLANS
    check("A1. 値段 1,500 / 2,500 / 3,300 / 3,980 / 5,980 円",
          P["sp1-math"]["price"] == 1500 and P["sp2-math-rika"]["price"] == 2500 and P["sp3"]["price"] == 3300
          and P["spall"]["price"] == 3980 and P["spallen"]["price"] == 5980)
    check("A2. 全科目は社会を含み、全科目＋英語は英語の 3 講座も含む",
          "sp-shakai" in P["spall"]["keys"] and set(["kaishaku", "bunpo", "kyotsu"]) <= set(P["spallen"]["keys"])
          and "sp-shakai" not in P["sp3"]["keys"])
    check("A3. 社会は単独で売らない (1科目・2科目に社会なし)", all("sp-shakai" not in v["keys"] for k, v in P.items() if k.startswith(("sp1", "sp2"))))
    f = mod._sp_plan_from_form
    check("A4. 申込ページの選び方 → プラン", f("sp1", ["rika"]) == "sp1-rika" and f("sp2", ["rika", "math"]) == "sp2-math-rika"
          and f("sp2", ["kokugo", "rika"]) == "sp2-kokugo-rika" and f("sp3en", []) == "sp3en" and f("sp3", ["math"]) == "sp3")
    check("A4b. 2026-12-29 から新しい申込に日本史 (社会) を付けない: 全科目パス・全科目＋英語は選べない・前の契約の行は残す",
          f("spall", []) == "" and f("spallen", []) == "" and P["spall"].get("legacy") and P["spallen"].get("legacy")
          and all("sp-shakai" not in v["keys"] for v in mod.SP_SALE_PLANS.values()) and "spall" not in mod.SP_SALE_PLANS
          and set(["kaishaku", "bunpo", "kyotsu"]) <= set(P["sp3en"]["keys"]))
    check("A5. 数が合わない・社会を選ぶ・知らない値は空", f("sp1", ["math", "rika"]) == "" and f("sp2", ["math"]) == ""
          and f("sp1", ["shakai"]) == "" and f("spx", []) == "" and f("sp1", ["math", "math"]) == "sp1-math")
    check("A6. 科目は英語の月額講座と同じ表 (COURSE_KEYS) に入る", all(k in mod.COURSE_KEYS for k in mod.SP_SUBJECTS)
          and mod.COURSE_KEYS["kaishaku"] == "英文解釈講座")

    # ---- B. 決済の入口 ----
    r = form_post(client, {"email": "a@example.invalid", "plan": "sp1", "subj": "math"})
    check("B1. 販売開始前は 403 の日本語の HTML", r.status_code == 403 and "受け付けていません" in r.text)
    st = client.get("/api/sp/status").json()
    check("B2. 状態 API: 受付前は on_sale=false・選べるプラン 8 つ (全科目パス・全科目＋英語は出さない)", st.get("ok") and st["on_sale"] is False and len(st["plans"]) == 8
          and not {"spall", "spallen"} & {x["id"] for x in st["plans"]})
    mod.SP_SALES_FROM = "2026-01-01"
    r = form_post(client, {"email": "a@example.invalid", "plan": "sp1", "subj": "math"})
    check("B3. 動画が無い科目があると 503 (すぐ見られると書いて売るため)", r.status_code == 503 and "準備中" in r.text)
    for key, title in [("sp-math", "【文系の基礎】数学Ⅰ 第01章 式の計算"), ("sp-kokugo", "【古文文法】第01講 用言"),
                       ("sp-rika", "【化学 有機】第01講 有機化合物の分類")]:
        rr = client.post("/api/admin/course/videos", json={"course_key": key, "title": title, "youtube_url": "https://youtu.be/AbCdEfGhIj" + key[-1],
                                                           "publish_date": "2026-01-02", "notify": False}, headers=ADMIN)
        check(f"B4. CEO から {key} に動画を登録できる", rr.status_code == 200, rr.text)
    st = client.get("/api/sp/status").json()
    check("B5. 状態 API: 受付中・科目ごとの本数 (社会は 0)", st["on_sale"] is True and st["counts"] == {"math": 1, "kokugo": 1, "rika": 1, "shakai": 0}, st)
    r = form_post(client, {"email": "a@example.invalid", "plan": "sp2", "subj": ["rika", "math"], "app_id": "abc12345"})
    check("B6. フォーム送信 → Stripe へ 303", r.status_code == 303 and r.headers.get("location", "").startswith("https://checkout.stripe.com/"), r.text[:200])
    kw = fake.sessions[-1] if fake.sessions else {}
    check("B7. 月額 (mode=subscription)・明細は lookup_key の Price 1 つ", kw.get("mode") == "subscription"
          and kw.get("line_items") == [{"price": "price_1", "quantity": 1}] and fake.prices[0]["lookup_key"] == "subjpass_sp2-math-rika_monthly"
          and fake.prices[0]["unit_amount"] == 2500 and fake.prices[0]["recurring"] == {"interval": "month"} and fake.prices[0]["currency"] == "jpy")
    md = kw.get("metadata") or {}
    check("B8. metadata: 英語の月額講座と同じタグ・sp_plan・combo・サブスクにも同じ", md.get("system") == "juku-payment-course"
          and md.get("sp_plan") == "sp2-math-rika" and md.get("combo") == "sp-math+sp-rika"
          and (kw.get("subscription_data") or {}).get("metadata") == md and kw.get("customer_email") == "a@example.invalid")
    check("B9. 戻り先は subjects-thanks.html / subjects.html", "subjects-thanks.html?session_id={CHECKOUT_SESSION_ID}" in kw.get("success_url", "")
          and kw.get("cancel_url", "").endswith("/subjects.html?canceled=1") and kw.get("client_reference_id") == "sp-abc12345")
    form_post(client, {"email": "b@example.invalid", "plan": "sp2", "subj": ["math", "rika"]})
    check("B10. 2 回目は同じ Price を使い回す (作り直さない)", len(fake.prices) == 1 and fake.sessions[-1]["line_items"][0]["price"] == "price_1")
    r = form_post(client, {"email": "a@example.invalid", "plan": "sp2", "subj": "math"})
    check("B11. 科目の数が合わないと 400", r.status_code == 400 and "2つの科目" in r.text)
    r = form_post(client, {"email": "not-an-email", "plan": "sp3"})
    check("B12. メールの形が違うと 400", r.status_code == 400)
    os.environ["SP_CHECKOUT_ENABLED"] = "0"
    r = form_post(client, {"email": "c@example.invalid", "plan": "sp3"})
    check("B13. SP_CHECKOUT_ENABLED=0 で止まる", r.status_code == 503 and "止めています" in r.text and client.get("/api/sp/status").json()["on_sale"] is False)
    os.environ.pop("SP_CHECKOUT_ENABLED")
    fake.prices[0]["unit_amount"] = 2000   # Stripe 側の金額が違う → 作り直して lookup_key を移す
    mod._SP_PRICE_CACHE.clear()
    form_post(client, {"email": "d@example.invalid", "plan": "sp2", "subj": ["math", "rika"]})
    check("B14. 金額が違う Price は使わず作り直す", len(fake.prices) == 2 and fake.prices[1]["unit_amount"] == 2500
          and fake.sessions[-1]["line_items"][0]["price"] == "price_2")

    # ---- C. 見られる科目 ----
    sub = {"metadata": {"system": "juku-payment-course"}, "items": {"data": [{"price": {"lookup_key": "subjpass_spallen_monthly"}}]}}
    check("C1. 前からの全科目＋英語の契約は、今までどおり 7 講座 (日本史＝社会も見られる)", mod._course_keys_from_subscription(sub)
          == sorted(["sp-math", "sp-kokugo", "sp-rika", "sp-shakai", "kaishaku", "bunpo", "kyotsu"]))
    sub_a = {"metadata": {"system": "juku-payment-course"}, "items": {"data": [{"price": {"lookup_key": "subjpass_spall_monthly"}}]}}
    sub_n = {"metadata": {"system": "juku-payment-course"}, "items": {"data": [{"price": {"lookup_key": "subjpass_sp3en_monthly"}}]}}
    check("C1b. 前からの全科目パスは社会つきのまま・新しい3科目＋英語は社会なし", "sp-shakai" in mod._course_keys_from_subscription(sub_a)
          and mod._course_keys_from_subscription(sub_n) == sorted(["sp-math", "sp-kokugo", "sp-rika", "kaishaku", "bunpo", "kyotsu"]))
    sub2 = {"metadata": {"system": "juku-payment-course", "combo": "sp-kokugo"}, "items": {"data": [{"price": {"lookup_key": ""}}]}}
    check("C2. lookup_key が無ければ metadata.combo", mod._course_keys_from_subscription(sub2) == ["sp-kokugo"])
    sub3 = {"metadata": {}, "items": {"data": [{"price": {"lookup_key": "subjpass_nope_monthly"}}]}}
    check("C3. 知らないプランは何も見られない", mod._course_keys_from_subscription(sub3) == [])
    sub4 = {"metadata": {}, "items": {"data": [{"price": {"lookup_key": "course_bunpo_monthly"}}]}}
    check("C4. 英語の月額講座はこれまでどおり", mod._course_keys_from_subscription(sub4) == ["bunpo"])

    # ---- D. 決済完了 ----
    STRIPE["new@example.invalid"] = {"courses": ["sp-math", "sp-rika"], "customer_id": "cus_n1", "name": "新規 太郎"}
    MAILS.clear()
    sess = {"id": "cs_live_x1", "livemode": True, "payment_status": "paid", "customer": "cus_n1", "subscription": "sub_n1",
            "customer_details": {"email": "New@Example.invalid", "name": "新規 太郎"},
            "metadata": {"system": "juku-payment-course", "sp_plan": "sp2-math-rika", "combo": "sp-math+sp-rika", "app_id": "abc12345"}}
    mod._course_webhook_touch(sess, "checkout")
    m = mod._course_member_by_email("new@example.invalid")
    check("D1. course_members に数学・理科が入る", m and m["status"] == "active" and m["courses"] == ["sp-math", "sp-rika"], m)
    to_user = [x for x in MAILS if x["to"] == "new@example.invalid"]
    to_owner = [x for x in MAILS if x["to"] == mod.COURSE_CONTACT_EMAIL]
    body = to_user[0]["body"] if to_user else ""
    check("D2. 案内メール 1 通 (件名にプラン・ログインリンク)", len(to_user) == 1 and "2科目セット（数学・理科）" in to_user[0]["subject"]
          and "course-videos.html?t=" in body)
    check("D3. 案内: 今日から全部・AI の声・質問なし・月額 2,500 円・解約は前日まで・日割りなし",
          "今日からすべて" in body and "AI の合成音声" in body and "ご質問は受け付けていません" in body and "2,500円" in body
          and "前日まで" in body and "日割り" in body)
    check("D4. 英語講座の文面 (毎週月曜・初回の動画は) を使わない", "毎週月曜" not in body and "初回の動画" not in body)
    check("D5. 塾長に知らせる (プラン・メール)", len(to_owner) == 1 and "2科目セット" in to_owner[0]["subject"] and "new@example.invalid" in to_owner[0]["body"].lower())
    MAILS.clear()
    mod._course_webhook_touch(dict(sess, livemode=False), "checkout")
    check("D6. テストモードの決済は何もしない", MAILS == [])
    STRIPE["all@example.invalid"] = {"courses": sorted(P["spallen"]["keys"]), "customer_id": "cus_a1", "name": ""}
    MAILS.clear()
    mod._course_webhook_touch({"id": "cs_live_x2", "livemode": True, "payment_status": "paid", "customer": "cus_a1",
                               "customer_details": {"email": "all@example.invalid"},
                               "metadata": {"system": "juku-payment-course", "sp_plan": "spallen", "combo": "+".join(P["spallen"]["keys"])}}, "checkout")
    b2 = next((x["body"] for x in MAILS if x["to"] == "all@example.invalid"), "")
    check("D7. 全科目＋英語の案内は英語の講座 (毎週月曜) も書く", "英語の月額講座" in b2 and "5,980円" in b2)

    # ---- E. 二重の契約 ----
    r = form_post(client, {"email": "new@example.invalid", "plan": "sp1", "subj": "kokugo"})
    check("E1. 科目プラン契約中は 409 (変更は LINE で)", r.status_code == 409 and "ご契約中" in r.text and "LINE" in r.text)
    r = form_post(client, {"email": "eng@example.invalid", "plan": "sp3en"})
    check("E2. 英語の講座を契約中に3科目＋英語は 409", r.status_code == 409 and "英語の月額講座" in r.text)
    r = form_post(client, {"email": "old@example.invalid", "plan": "spall"})
    check("E2b. 古い申込ページから全科目パスで来たら 400 (選び直しの案内・決済画面を作らない)", r.status_code == 400 and "受付を終えました" in r.text)
    n = len(fake.sessions)
    r = form_post(client, {"email": "eng@example.invalid", "plan": "sp1", "subj": "math"})
    check("E3. 英語の講座を契約中でも科目プランは買える", r.status_code == 303 and len(fake.sessions) == n + 1)

    # ---- F. 視聴ページ ----
    tok = mod._sign_session_token(m["id"], ttl_seconds=3600, token_type="course")
    me = client.get("/api/course/me", headers={"Authorization": "Bearer " + tok}).json()
    vk = sorted({v["course_key"] for v in me.get("videos", [])})
    check("F1. 契約した科目の動画だけ見える (国語は見えない)", vk == ["sp-math", "sp-rika"], vk)
    check("F2. sp の一覧 (並べ方用)・付与ではない", [x["key"] for x in me.get("sp", [])] == ["sp-math", "sp-rika"] and me.get("sp_grant") is False)

    # ---- G. 通塾生の付与 ----
    r = client.post("/api/admin/sp/grants", json={"email": "juku@example.invalid", "note": "通塾生オプション"})
    check("G1. 管理者でないと 401/403", r.status_code in (401, 403))
    MAILS.clear()
    r = client.post("/api/admin/sp/grants", json={"email": "Juku@Example.invalid", "note": "通塾生オプション"}, headers=ADMIN)
    check("G2. 付けるとログインリンクを送る", r.status_code == 200 and r.json().get("mailed") is True
          and any(x["to"] == "juku@example.invalid" and "スタディサプリ" in x["body"] for x in MAILS), r.text)
    gm = mod._course_member_by_email("juku@example.invalid")
    tok2 = mod._sign_session_token(gm["id"], ttl_seconds=3600, token_type="course")
    me2 = client.get("/api/course/me", headers={"Authorization": "Bearer " + tok2})
    vk2 = sorted({v["course_key"] for v in me2.json().get("videos", [])}) if me2.status_code == 200 else me2.text
    check("G3. 付与の人は全科目 (数学・国語・理科) が見える", vk2 == ["sp-kokugo", "sp-math", "sp-rika"] and me2.json().get("sp_grant") is True, vk2)
    MAILS.clear()
    client.post("/api/admin/sp/grants", json={"email": "juku@example.invalid", "note": "x"}, headers=ADMIN)
    check("G4. もう付いている人に付け直してもメールは送らない", MAILS == [])
    gl = client.get("/api/admin/sp/grants", headers=ADMIN).json()
    check("G5. 一覧に出る", any(g["email"] == "juku@example.invalid" and g["active"] for g in gl["grants"]))
    client.post("/api/admin/sp/grants", json={"email": "juku@example.invalid", "active": False}, headers=ADMIN)
    me3 = client.get("/api/course/me", headers={"Authorization": "Bearer " + tok2})
    check("G6. 外すと入れない (ほかの講座が無いので 401)", me3.status_code == 401, me3.status_code)
    MAILS.clear()
    client.post("/api/admin/sp/grants", json={"email": "new@example.invalid"}, headers=ADMIN)
    me4 = client.get("/api/course/me", headers={"Authorization": "Bearer " + tok}).json()
    check("G7. 月額で契約中の科目は付与と重ねない (同じ講座が 2 回出ない)",
          sorted(x["key"] for x in me4.get("sp", [])) == ["sp-kokugo", "sp-math", "sp-rika", "sp-shakai"]
          and len([x for x in me4["courses"] if x["key"] == "sp-math"]) == 1, me4.get("courses"))

    # ---- H. 画面と表記 ----
    vw = read("api/stripe-webhook.py")
    check("H1. Vercel: 科目プランでは英語講座の案内メールを送らない", 'get("sp_plan")' in vw and "welcome mail is sent by the main server" in vw)
    ceo = read("ceo.html")
    check("H2. CEO: 動画の登録で科目を選べる・付与の欄", all(k in ceo for k in mod.SP_SUBJECTS) and "/api/admin/sp/grants" in ceo)
    cv = read("course-videos.html")
    check("H3. 視聴ページ: 科目の並べ方と案内", "me.sp" in cv and "spNote" in cv)
    lg = read("legal.html")
    check("H4. 特商法: 5 つの値段・いつでも解約・AI の声", all(x in lg for x in ["1,500", "2,500", "3,300", "3,980", "5,980"])
          and "tokusho-subjects" in lg and "合成音声" in lg)

    print(f"\n{'❌ 失敗 ' + str(len(FAILURES)) + ' 件: ' + ', '.join(FAILURES) if FAILURES else '✅ すべて合格'}")
    sys.exit(1 if FAILURES else 0)


if __name__ == "__main__":
    main()
