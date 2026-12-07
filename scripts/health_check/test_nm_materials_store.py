#!/usr/bin/env python3
"""📚 塾HP の PDF 教材の直販 (/api/nm/checkout・本体 webhook の記録・視聴ページでの受け取り・返金) の回帰テスト。
in-process・一時 SQLite。Stripe は偽物、メールは記録器 (ネットワーク不要)。数学の見放題パス (test_hm1_mathbasic_pass.py) と同じ形。

  A. 商品表: 57 点・note と同じ値段・キーが他の講座と重ならない・materials-data.js と同じ id と値段
  B. 決済の入口: 販売開始前は閉じる・受け取りの登録の無い教材は売らない・フォーム送信 → Stripe へ 303・だめなときは日本語の HTML
  C. 記録: 1 行・案内メール・再送で増えない・テストモードは記録しない・記録失敗は False・セットはレベル単品のキーも付く
  D. 受け取り: 教材だけの人もログインできる・PDF だけの行 (YouTube なし) を登録できる・/me に教材と期限・期限後は見られない
  E. 二重払い: 持っている教材は確認画面 (このまま進むと決済へ)
  F. 返金・Stripe からの補い・管理 API
  G. 署名付き webhook (stripe 11.x の CI で実行)
  H. 画面と表記: 月謝アプリの取込で除外・視聴ページ・CEO の選択肢・特商法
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
    tmpdb = os.path.join(tempfile.mkdtemp(prefix="nm_"), "test.db")
    os.environ.update({
        "DB_PATH": tmpdb, "DATABASE_URL": "", "STRIPE_SECRET_KEY": "sk_test_dummy_for_nm", "STRIPE_WEBHOOK_SECRET": "",
        "MONITORING_ENABLED": "0", "POST_DEPLOY_SMOKE_ENABLED": "0", "EXAM_QUESTIONS_ENABLED": "0",
        "RESEND_API_KEY": "re_dummy", "BASE_URL": "https://example.invalid", "WINTER_SITE_URL": "https://site.example.invalid",
        "NM_SALES_FROM": "", "NM_VIEW_UNTIL": "", "NM_SITE_URL": "https://hp.example.invalid",
    })
    spec = importlib.util.spec_from_file_location("aijuku_main_nm", MAIN_PY)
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
        self.sessions = []
        outer = self

        class _List(list):
            def auto_paging_iter(self):
                return iter(self)

            def get(self, k, d=None):
                return list(self) if k == "data" else d

        class _Session:
            @staticmethod
            def create(**kw):
                if outer.fail:
                    raise RuntimeError("stripe down")
                outer.created.append(kw)
                return {"id": f"cs_test_{len(outer.created)}", "url": f"https://checkout.stripe.com/c/pay/cs_test_{len(outer.created)}"}

            @staticmethod
            def list(**kw):
                if kw.get("payment_intent"):
                    return _List([s for s in outer.sessions if s.get("payment_intent") == kw["payment_intent"]])
                return _List(outer.sessions)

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
    print("📚 PDF 教材の直販 回帰テスト")

    mod._course_fetch_from_stripe = lambda email, customer_id="": {"courses": [], "customer_id": "", "name": "", "found": False}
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

    def sess(sid, email, items, livemode=True, amount=None, pi=None):
        amt = amount if amount is not None else sum(mod.NM_PRODUCTS[i]["price"] for i in items if i in mod.NM_PRODUCTS)
        return {"id": sid, "object": "checkout.session", "payment_status": "paid", "livemode": livemode, "amount_total": amt,
                "payment_intent": pi or ("pi_" + sid), "customer_details": {"email": email, "name": ""},
                "metadata": {"system": "juku-payment-material", "items": ",".join(items), "total": str(amt)}}

    def add(key, title, pub="2026-12-01", yid="", pdf="", notify=False):
        body = {"course_key": key, "title": title, "youtube_url": ("https://youtu.be/" + yid) if yid else "", "publish_date": pub,
                "notify": notify, "material_url": pdf}
        return client.post("/api/admin/course/videos", headers=ADMIN, json=body)

    # ---- A. 商品表 ----
    P = mod.NM_PRODUCTS
    check("A1. 57 点・値段は 200〜2,980 円の整数", len(P) == 57 and all(isinstance(v["price"], int) and 200 <= v["price"] <= 2980 for v in P.values()), len(P))
    check("A2. キーは nm- で始まり、月額・講習・過去問・英検・数学と重ならない",
          all(k.startswith("nm-") and k not in mod.COURSE_KEYS and k not in mod.KT_COURSES and not mod._winter_is_video_key(k)
              and k not in (mod.EP1_COURSE_KEY, mod.EP2_COURSE_KEY, mod.HM1_COURSE_KEY) for k in P))
    check("A3. note と同じ値段 (例: 文挿入 1,250・古文漢文セット 2,980・読み物 300・東大和訳 500・動画 1,980)",
          P["nm-waseda-insertion-15"]["price"] == 1250 and P["nm-kokan-set3"]["price"] == 2980 and P["nm-yomi-juku-cost"]["price"] == 300
          and P["nm-todai-wayaku"]["price"] == 500 and P["nm-waseda-bunko-yosou-1-video"]["price"] == 1980)
    check("A4. 受付は既定で閉じている・受け取り期限は 2030-03-31", not mod._nm_on_sale() and mod.NM_VIEW_UNTIL == "2030-03-31"
          and mod._course_key_name("nm-kobun-template") == "古文の解き方テンプレと使い方")
    data_js = read("materials-data.js")
    ids = dict(re.findall(r"id: '([a-z0-9-]+)'[\s\S]*?price: (\d+),", data_js))
    mism = [k for k, v in P.items() if k[3:] in ids and int(ids[k[3:]]) != v["price"]]
    check("A5. materials-data.js にある教材は id と値段がサーバと同じ", not mism, mism)
    missing = [k for k in P if k[3:] not in ids]
    check("A6. 57 点すべてが materials-data.js に載っている", not missing, missing)

    # ---- B. 決済の入口 ----
    def post_form(fields):
        body = urllib.parse.urlencode(fields, doseq=True)
        return client.post("/api/nm/checkout", content=body, headers={"Content-Type": "application/x-www-form-urlencoded"}, follow_redirects=False)
    set_today("2026-12-10")
    rr = post_form({"items": "nm-kobun-template", "email": "a@example.invalid"})
    check("B1. 販売開始前 (NM_SALES_FROM が空) は 503・決済画面を作らない・戻り先は教材の詳細", rr.status_code == 503 and not fake.created
          and "https://hp.example.invalid/material.html?id=kobun-template" in rr.text and "冬期講習" not in rr.text, (rr.status_code, rr.text[:300]))
    mod.NM_SALES_FROM = "2026-12-10"
    st = client.get("/api/nm/status").json()
    check("B2. 受付中・受け取りの登録はまだ 0 (status API)", st.get("on_sale") is True and st.get("ready") == [] and st["prices"]["kobun-template"] == 780, st)
    rr = post_form({"items": "nm-kobun-template", "email": "a@example.invalid"})
    check("B3. 受け取りの登録の無い教材は売らない (503・準備中)", rr.status_code == 503 and "準備中" in rr.text and not fake.created, rr.status_code)
    r_pdf = add("nm-kobun-template", "古文の解き方テンプレ（購入者用 ZIP）", pdf="https://drive.google.com/file/d/AAAA/view")
    r_pdf2 = add("nm-kobun-template", "同じ PDF を二重に", pdf="https://drive.google.com/file/d/AAAA/view")
    r_nopdf = add("nm-kobun-template", "URL も PDF もなし")
    r_monthly = client.post("/api/admin/course/videos", headers=ADMIN, json={"course_key": "bunpo", "title": "月額は YouTube 必須", "youtube_url": "", "material_url": "https://drive.google.com/x"})
    check("B4. PDF だけの行 (YouTube なし) を教材に登録できる・同じ PDF の二重登録は 409・どちらも無い/月額講座は 400",
          r_pdf.status_code == 200 and r_pdf.json().get("youtube_id") == "" and r_pdf2.status_code == 409 and r_nopdf.status_code == 400
          and r_monthly.status_code in (400, 422), (r_pdf.text[:200], r_pdf2.status_code, r_nopdf.status_code, r_monthly.status_code))
    add("nm-kokan-lv1", "古文・漢文 レベル1", pdf="https://drive.google.com/file/d/レベル1/view")
    add("nm-kokan-lv2", "古文・漢文 レベル2", pdf="https://drive.google.com/file/d/レベル2/view")
    ready2 = mod._nm_ready_keys()
    add("nm-kokan-lv3", "古文・漢文 レベル3", pdf="https://drive.google.com/file/d/レベル3/view")
    ready3 = mod._nm_ready_keys()
    check("B4b. 3 段階セットはレベル 1〜3 がそろってから売る (セットのキーには登録しない)",
          "nm-kokan-lv1" in ready2 and "nm-kokan-set3" not in ready2 and "nm-kokan-set3" in ready3, (sorted(ready2), sorted(ready3)))
    add("nm-waseda-bunko-yosou-1-video", "前半", yid="VVVVVVVVVV1", pdf="https://drive.google.com/file/d/VIDP/view")
    t0 = int(time.time())
    r = post_form({"items": "nm-kobun-template", "email": " Buyer@Example.invalid ", "app_id": "NM-abc123"})
    kw = fake.created[-1] if fake.created else {}
    check("B5. 303 で Stripe の決済画面へ", r.status_code == 303 and r.headers.get("location", "").startswith("https://checkout.stripe.com/"), (r.status_code, r.text[:200]))
    li = kw.get("line_items") or []
    check("B6. 明細 = 古文の解き方テンプレ 780 円 1 つ", len(li) == 1 and li[0]["price_data"]["unit_amount"] == 780
          and li[0]["price_data"]["product_data"]["name"] == "古文の解き方テンプレと使い方", li)
    meta = kw.get("metadata") or {}
    check("B7. metadata (session と payment_intent の両方に system=juku-payment-material・items・total・app_id)",
          meta.get("system") == "juku-payment-material" and meta.get("items") == "nm-kobun-template" and meta.get("total") == "780"
          and meta.get("app_id") == "NM-abc123" and (kw.get("payment_intent_data") or {}).get("metadata") == meta, kw)
    check("B8. メールは小文字・カードのみ・日本語・戻り先は塾HP (お礼のページ / 教材の詳細)・23 時間",
          kw.get("customer_email") == "buyer@example.invalid" and kw.get("payment_method_types") == ["card"] and kw.get("locale") == "ja"
          and kw.get("mode") == "payment"
          and kw.get("success_url") == "https://hp.example.invalid/materials-thanks.html?session_id={CHECKOUT_SESSION_ID}"
          and kw.get("cancel_url") == "https://hp.example.invalid/material.html?id=kobun-template&canceled=1"
          and kw.get("client_reference_id") == "nm-NM-abc123" and abs(kw.get("expires_at", 0) - (t0 + 23 * 3600)) < 60, kw)
    r2 = post_form({"items": ["nm-kokan-lv1", "nm-kokan-set3", "nm-kobun-template", "nm-kokan-set3"], "email": "set@example.invalid"})
    kw2 = fake.created[-1] if fake.created else {}
    check("B9. 3 段階セットとレベル単品を一緒に選ぶと単品は外す・同じ商品は 1 つ・並びは商品表の順",
          r2.status_code == 303 and (kw2.get("metadata") or {}).get("items") == "nm-kobun-template,nm-kokan-set3"
          and (kw2.get("metadata") or {}).get("total") == "3760", kw2.get("metadata"))
    n_before = len(fake.created)
    for label, fields, code, text in [
        ("B10. メールの形が違う → 400", {"items": "nm-kobun-template", "email": "not-an-email"}, 400, "メールアドレス"),
        ("B11. 知らない教材 (過去問の sku) → 400", {"items": "kt-r-2026", "email": "a@example.invalid"}, 400, "正しくありません"),
        ("B12. 教材なし → 400", {"items": "", "email": "a@example.invalid"}, 400, "選ばれていません"),
    ]:
        rr = post_form(fields)
        check(label, rr.status_code == code and text in rr.text and "text/html" in rr.headers.get("content-type", ""), (rr.status_code, rr.text[:300]))
    check("B13. だめなときは決済画面を作らない", len(fake.created) == n_before)
    fake.fail = True
    rr = post_form({"items": "nm-kobun-template", "email": "x@example.invalid"})
    check("B14. Stripe の失敗は 502 の HTML", rr.status_code == 502 and "お支払いの画面を用意できませんでした" in rr.text, rr.status_code)
    fake.fail = False
    os.environ["NM_CHECKOUT_ENABLED"] = "0"
    check("B15. NM_CHECKOUT_ENABLED=0 で止まる (503・status も受付中と言わない)",
          post_form({"items": "nm-kobun-template", "email": "x@example.invalid"}).status_code == 503 and client.get("/api/nm/status").json()["on_sale"] is False)
    os.environ["NM_CHECKOUT_ENABLED"] = "1"
    check("B16. 申込の締切の翌日は閉じる・形の違う開始日は閉じる", mod._nm_on_sale("2030-01-31") and not mod._nm_on_sale("2030-02-01"))
    rg = client.get("/api/nm/checkout")
    check("B17. GET の決済入口は日本語の案内", rg.status_code == 400 and "お手続きの内容が届きませんでした" in rg.text, rg.status_code)

    # ---- C. 記録 ----
    MAILS.clear()
    s1 = sess("cs_live_n1", "Buyer@Example.invalid", ["nm-kobun-template"])
    r1 = mod._nm_webhook_record(s1)
    r2_ = mod._nm_webhook_record(dict(s1))
    conn = mod.db(); c = conn.cursor(); c.execute("SELECT * FROM nm_purchases"); rows = c.fetchall(); conn.close()
    check("C1. 1 行だけ記録 (メールは小文字・明細・金額)", r1 is True and r2_ is True and len(rows) == 1 and rows[0]["email"] == "buyer@example.invalid"
          and json.loads(rows[0]["plan"]) == ["nm-kobun-template"] and rows[0]["amount"] == 780 and rows[0]["status"] == "paid", [dict(x) for x in rows])
    welcome = [m for m in MAILS if m["to"] == "buyer@example.invalid"]
    check("C2. 案内メール 1 通 (ログインリンク・教材名・PDF の開き方・期限)・塾長へは送らない", len(welcome) == 1 and "?t=" in welcome[0]["body"]
          and "古文の解き方テンプレと使い方" in welcome[0]["body"] and "📄 教材（PDF）" in welcome[0]["body"] and "2030年3月31日" in welcome[0]["body"]
          and not [m for m in MAILS if m["to"] == mod.COURSE_CONTACT_EMAIL], [m["subject"] for m in MAILS])
    welcome_link = [ln for ln in welcome[0]["body"].splitlines() if "?t=" in ln] if welcome else []
    MAILS.clear()
    rs = mod._nm_webhook_record(sess("cs_live_set", "set@example.invalid", ["nm-kokan-set3"]))
    check("C3. 3 段階セットはレベル 1〜3 のキーも付く", rs is True and mod._nm_keys_for_email("set@example.invalid")
          == ["nm-kokan-lv1", "nm-kokan-lv2", "nm-kokan-lv3"], mod._nm_keys_for_email("set@example.invalid"))
    mod._nm_webhook_record(sess("cs_live_part", "part@example.invalid", ["nm-kokan-lv1"]))
    n_c = len(fake.created)
    rp = post_form({"items": "nm-kokan-set3", "email": "part@example.invalid"})
    check("C3b. レベル 1 だけ持っている人がセットを買う → 確認画面 (教材の文・決済は作らない)",
          rp.status_code == 200 and "お支払い済みの教材" in rp.text and "教材のページ" in rp.text and len(fake.created) == n_c, (rp.status_code, rp.text[:300]))
    MAILS.clear()
    rt = mod._nm_webhook_record(sess("cs_test_t1", "testmode@example.invalid", ["nm-kobun-template"], livemode=False))
    check("C4. テストモードは記録しない・メールも送らない", rt is True and not mod._nm_keys_for_email("testmode@example.invalid") and not MAILS)
    MAILS.clear()
    ru = mod._nm_webhook_record(sess("cs_live_bad", "bad@example.invalid", ["nm-zzz"], amount=500))
    check("C5. 知らない教材は記録せず塾長に知らせる", ru is True and not mod._nm_keys_for_email("bad@example.invalid")
          and len(MAILS) == 1 and MAILS[0]["to"] == mod.COURSE_CONTACT_EMAIL and "受け取りを付けられない" in MAILS[0]["subject"], MAILS)
    conn = mod.db(); conn.cursor().execute("ALTER TABLE nm_purchases RENAME TO nm_purchases_tmp"); conn.commit(); conn.close()
    MAILS.clear()
    rf = mod._nm_webhook_record(sess("cs_live_fail", "fail@example.invalid", ["nm-kobun-template"]))
    conn = mod.db(); conn.cursor().execute("ALTER TABLE nm_purchases_tmp RENAME TO nm_purchases"); conn.commit(); conn.close()
    check("C6. 記録そのものに失敗したら False (webhook が 500 で再送させる)・メールは送らない", rf is False and not MAILS, rf)
    mod._course_upsert_member("monthly@example.invalid", ["bunpo"], "cus_m1", "月額 花子")
    mod._course_fetch_from_stripe = lambda email, customer_id="": ({"courses": ["bunpo"], "customer_id": "cus_m1", "name": "月額 花子", "found": True}
                                                                    if email == "monthly@example.invalid" else {"courses": [], "customer_id": "", "name": "", "found": False})
    rm = mod._nm_webhook_record(sess("cs_live_m1", "monthly@example.invalid", ["nm-kobun-template"]))
    mem = mod._course_member_by_email("monthly@example.invalid")
    check("C7. 月額講座の受講者が買っても月額講座はそのまま", rm is True and mem is not None and mem["status"] == "active" and mem["courses"] == ["bunpo"], mem)

    # ---- D. 受け取り ----
    tok = welcome_link[0].split("?t=", 1)[1].strip() if welcome_link else ""
    vr = client.post("/api/course/login/verify", json={"token": tok})
    check("D1. 案内メールのリンクで教材だけの人もログインできる", vr.status_code == 200 and [c["key"] for c in vr.json().get("courses", [])] == ["nm-kobun-template"], vr.text[:300])
    H = {"Authorization": "Bearer " + (vr.json().get("token") or "")} if vr.status_code == 200 else {}
    add("nm-kobun-template", "先の公開日の PDF", pub="2027-01-01", pdf="https://drive.google.com/file/d/LATER/view")
    me = client.get("/api/course/me", headers=H)
    mj = me.json() if me.status_code == 200 else {}
    vids = [(v["title"], v["youtube_id"], v["material_url"]) for v in mj.get("videos", [])]
    check("D2. /me は買った教材の公開済みの行だけ (PDF の URL つき・YouTube は空・ほかの教材は出ない)",
          vids == [("古文の解き方テンプレ（購入者用 ZIP）", "", "https://drive.google.com/file/d/AAAA/view")], vids)
    check("D3. /me に教材と期限 (ほかの講座は付かない)", mj.get("nm") == [{"key": "nm-kobun-template", "name": "古文の解き方テンプレと使い方"}]
          and mj.get("nm_view_until") == "2030-03-31" and not mj.get("kt") and not mj.get("hm1") and not mj.get("winter"), {k: mj.get(k) for k in ("nm", "nm_view_until")})
    lr = client.post("/api/course/login/request", json={"email": "set@example.invalid"})
    check("D4. 教材だけの人はログインリンクを取り直せる", lr.status_code == 200 and any(m["to"] == "set@example.invalid" and "?t=" in m["body"] for m in MAILS), lr.text[:200])
    set_today("2030-03-31")
    check("D5. 期限の日まではまだ受け取れる", mod._nm_keys_for_email("buyer@example.invalid") == ["nm-kobun-template"])
    set_today("2030-04-01")
    check("D6. 期限の翌日は受け取れない (/me は 401・購入者の数からも外れる)", client.get("/api/course/me", headers=H).status_code == 401
          and not mod._nm_keys_for_email("buyer@example.invalid") and "buyer@example.invalid" not in mod._nm_buyers())
    set_today("2026-12-10")
    lst = client.get("/api/admin/course/videos", headers=ADMIN).json()
    nmc = {c["key"]: c["active_members"] for c in lst.get("nm_courses", [])}
    check("D7. CEO の一覧に教材の直販の講座 (購入者の数)", len(nmc) == 57 and nmc.get("nm-kobun-template") == 2 and nmc.get("nm-kokan-lv1") == 2, (nmc.get("nm-kobun-template"), nmc.get("nm-kokan-lv1")))

    # ---- E. 二重払い ----
    n0 = len(fake.created)
    rd = post_form({"items": "nm-kobun-template", "email": "buyer@example.invalid"})
    rdl = post_form({"items": "nm-kokan-lv2", "email": "set@example.invalid"})
    check("E1. 持っている教材 (セットの中身のレベル単品も) は確認画面を出す (決済画面は作らない)", rd.status_code == 200 and rdl.status_code == 200
          and "古文の解き方テンプレと使い方" in rd.text and 'name="confirm_dup"' in rd.text and len(fake.created) == n0, (rd.status_code, rd.text[:300]))
    rc = post_form({"items": "nm-kobun-template", "email": "buyer@example.invalid", "confirm_dup": "1"})
    check("E2. 「このまま進む」で決済へ", rc.status_code == 303 and len(fake.created) == n0 + 1, rc.status_code)

    # ---- F. 返金・補い・管理 ----
    MAILS.clear()
    fake.sessions = [sess("cs_live_n1", "buyer@example.invalid", ["nm-kobun-template"])]
    rres = mod._nm_on_refund({"payment_intent": "pi_cs_live_n1", "amount": 780, "amount_refunded": 780, "refunded": True})
    check("F1. 全額返金で受け取りを止める・塾長に知らせる", rres.get("updated") is True and not mod._nm_keys_for_email("buyer@example.invalid")
          and any(m["to"] == mod.COURSE_CONTACT_EMAIL and "返金" in m["subject"] for m in MAILS), rres)
    fake.sessions = [sess("cs_live_set", "set@example.invalid", ["nm-kokan-set3"])]
    rp = mod._nm_on_refund({"payment_intent": "pi_cs_live_set", "amount": 2980, "amount_refunded": 1000, "refunded": False})
    check("F2. 一部返金は止めない (塾長が決める)", rp.get("updated") is False and mod._nm_keys_for_email("set@example.invalid"), rp)
    fake.sessions = [sess("cs_live_missed", "missed@example.invalid", ["nm-kokan-lv1"]), {"id": "cs_other", "payment_status": "paid", "metadata": {"system": "juku-payment-kakomon"}}]
    dr = mod._nm_sync_from_stripe(3, dry_run=True)
    wr = mod._nm_sync_from_stripe(3, dry_run=False)
    check("F3. Stripe からの補い (ほかのタグは見ない・dry_run は記録しない)", dr["missing"] == 1 and dr["recorded"] == 0 and wr["recorded"] == 1
          and mod._nm_keys_for_email("missed@example.invalid") == ["nm-kokan-lv1"], (dr, wr))
    lp = client.get("/api/admin/nm/purchases", headers=ADMIN)
    check("F4. 管理 API は認証が要る・一覧が取れる", client.get("/api/admin/nm/purchases").status_code in (401, 403) and lp.status_code == 200
          and len(lp.json()["purchases"]) >= 4, lp.status_code)
    pid = next(p["id"] for p in lp.json()["purchases"] if p["email"] == "set@example.invalid")
    ra = client.post(f"/api/admin/nm/purchases/{pid}/status", headers=ADMIN, json={"remove_items": ["nm-kokan-lv3"]})
    rb = client.post(f"/api/admin/nm/purchases/{pid}/status", headers=ADMIN, json={"remove_items": ["nm-kobun-template"]})
    check("F5. 一部の教材だけ外せる・含まれない教材は 400", ra.status_code == 200 and "nm-kokan-lv3" not in mod._nm_keys_for_email("set@example.invalid")
          and rb.status_code == 400, (ra.text[:200], rb.status_code))

    # ---- G. 署名付き webhook ----
    mod.get_stripe = _orig_get_stripe
    os.environ["STRIPE_WEBHOOK_SECRET"] = "whsec_test_nm"
    mod.STRIPE_WEBHOOK_SECRET = "whsec_test_nm"
    import stripe as _stripe_lib
    if int(str(getattr(_stripe_lib, "VERSION", "0")).split(".")[0] or 0) >= 14:
        print(f"  ⏭ G. 署名付き webhook: stripe {_stripe_lib.VERSION} ではスキップ (CI の 11.x で実行)")
    else:
        def _signed(pl_):
            ts2 = int(time.time())
            return {"Stripe-Signature": f"t={ts2},v1=" + hmac.new(b"whsec_test_nm", f"{ts2}.".encode() + pl_, hashlib.sha256).hexdigest(), "Content-Type": "application/json"}
        payload = json.dumps({"id": "evt_nm_1", "object": "event", "api_version": "2024-06-20", "created": int(time.time()), "livemode": True,
                              "type": "checkout.session.completed", "data": {"object": {"object": "checkout.session", "id": "cs_wh_n1",
                              "payment_status": "paid", "amount_total": 780, "customer_details": {"email": "wh@example.invalid", "name": ""},
                              "metadata": {"system": "juku-payment-material", "items": "nm-kobun-template"}}}}).encode()
        wr = client.post("/api/stripe/webhook", content=payload, headers=_signed(payload))
        check("G1. 署名付き webhook → 記録し、応答は juku-payment skip", wr.status_code == 200 and wr.json().get("skipped_reason") == "juku-payment system tag"
              and mod._nm_keys_for_email("wh@example.invalid") == ["nm-kobun-template"], (wr.status_code, wr.text[:200]))
        payload2 = payload.replace(b"evt_nm_1", b"evt_nm_2").replace(b"cs_wh_n1", b"cs_wh_n2").replace(b"wh@example", b"wh2@example")
        conn = mod.db(); conn.cursor().execute("ALTER TABLE nm_purchases RENAME TO nm_purchases_tmp"); conn.commit(); conn.close()
        wf = client.post("/api/stripe/webhook", content=payload2, headers=_signed(payload2))
        conn = mod.db(); conn.cursor().execute("ALTER TABLE nm_purchases_tmp RENAME TO nm_purchases"); conn.commit(); conn.close()
        wr2 = client.post("/api/stripe/webhook", content=payload2, headers=_signed(payload2))
        check("G2. 記録に失敗したら 500 (Stripe が再送)・同じイベントの再送で記録できる", wf.status_code == 500 and wr2.status_code == 200
              and mod._nm_keys_for_email("wh2@example.invalid") == ["nm-kobun-template"], (wf.status_code, wr2.text[:200]))

    # ---- W. 本体 webhook の分岐・C3 の文字数 ----
    msrc = read("server/main.py")
    mw = re.search(r'if event\["type"\] == "checkout\.session\.completed":(.{0,2500})', msrc, re.S)
    check("W1. checkout.session.completed の分岐は教材も記録し、juku-payment skip が 2500 字以内に残る",
          bool(mw) and "NM_SYSTEM_TAG: _nm_webhook_record" in mw.group(1) and '_meta_system.startswith("juku-payment")' in mw.group(1))
    check("W2. 返金の分岐に教材", "_nm_on_refund(charge)" in msrc)

    # ---- H. 画面と表記 ----
    app_js = read("payment/app.js")
    check("H1. 月謝アプリの Stripe 取込は juku-payment-material を除外・?v= を上げた", "system === 'juku-payment-material')" in app_js
          and (re.search(r"app\.js\?v=(\d{8}[a-z-]*)", read("payment/index.html")) or [None, ""])[1] >= "20261207")
    cvh = read("course-videos.html")
    check("H2. 視聴ページに教材の説明・PDF だけの行は再生ボタンを出さない", 'id="nmNote"' in cvh and "(me.nm || [])" in cvh and "me.nm_view_until" in cvh
          and "/^nm-/.test(k)" in cvh)
    ceo = read("ceo.html")
    check("H3. CEO の動画登録の選択肢に教材の直販", "addNmOptions(d.nm_courses" in ceo and "教材の直販" in ceo)
    legal = read("legal.html")
    sec = legal.split('id="tokusho-materials"', 1)[1].split("</section>", 1)[0] if 'id="tokusho-materials"' in legal else ""
    lo, hi = min(v["price"] for v in P.values()), max(v["price"] for v in P.values())
    check("H4. 特商法の表記 (値段の幅・受け取り期限がサーバと同じ)", f"{lo:,}円〜{hi:,}円" in sec and "2030年3月31日まで" in sec and "#tokusho-materials" in legal, sec[:200])

    print()
    if FAILURES:
        print(f"❌ {len(FAILURES)} 件失敗: {FAILURES}")
        sys.exit(1)
    print("✅ すべて通過")


if __name__ == "__main__":
    main()
