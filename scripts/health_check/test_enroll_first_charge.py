#!/usr/bin/env python3
"""🏫 入塾申込書からの初回カード決済 (2026-09-17) の回帰テスト (ネットワークなし)。

対象:
  api/register-subscribe.py  firstCharge=true → mode=payment の Checkout (入塾金+設備費+初月受講料・カード保存) と CORS
  api/stripe-webhook.py      その完了イベント → reg:completed (setup 相当) / 当月の charge:done+history / 確認メール+塾長通知

  A1. _validate が firstCharge / appId を受け取る (不正な appId は拒否)
  A2. Checkout のパラメータ: mode=payment・setup_future_usage=off_session・明細の合計=入塾金+月額・metadata.monthly_fee は月額のみ・
      PaymentIntent の metadata に month を付けない・戻り先は申込書サイトの enroll-thanks.html・Idempotency-Key
  A3. CORS: 許可オリジンだけ echo
  B1. 決済完了 → 名簿 (checkout_mode=setup + payment_method + monthly_fee) と当月台帳 (done / history / audit) と 2 通のメール
  B2. 同じセッションの再送 → 台帳もメールも増えない
  B3. 未払い (payment_status=unpaid) → 何も登録しない
  B4. テストモード (livemode=false) → 登録と台帳は書くがメールは送らない
  B5. pending が消えていても metadata から復元して登録・メール
  B6. 従来の setup モードは変わらない (台帳を書かない)
  B7. payment_intent.succeeded (rid あり・month なし) は台帳を書かない
"""
import importlib.util
import io
import json
import os
import sys
import urllib.error
import urllib.request

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
WEBHOOK = os.path.join(REPO, "api", "stripe-webhook.py")
REGISTER = os.path.join(REPO, "api", "register-subscribe.py")
FAILURES = []
# 架空のテスト値 (個人情報ゲートは「studentName: "氏名"」の直書きを止めるので変数で渡す)
TARO = "テスト 太郎"
HANAKO = "テスト 花子"
JIRO = "テスト 次郎"
SABURO = "テスト 三郎"


def check(label, cond, detail=""):
    print(f"  {'✅' if cond else '❌'} {label}" + (f"  — {str(detail)[:400]}" if (detail and not cond) else ""))
    if not cond:
        FAILURES.append(label)


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


class FakeKV:
    def __init__(self):
        self.store, self.zsets, self.lists = {}, {}, {}

    def __call__(self, *args):
        cmd = args[0]
        if cmd == "SET":
            key, val = args[1], args[2]
            if "NX" in args[3:] and key in self.store:
                return {"result": None}
            self.store[key] = val
            return {"result": "OK"}
        if cmd == "GET":
            return {"result": self.store.get(args[1])}
        if cmd == "DEL":
            return {"result": 1 if self.store.pop(args[1], None) is not None else 0}
        if cmd == "ZADD":
            self.zsets.setdefault(args[1], []).append(args[3])
            return {"result": 1}
        if cmd == "RPUSH":
            self.lists.setdefault(args[1], []).append(args[2])
            return {"result": len(self.lists[args[1]])}
        if cmd == "EXPIRE":
            return {"result": 1}
        if cmd == "ZRANGE":
            return {"result": list(self.zsets.get(args[1], []))}
        if cmd == "MGET":
            return {"result": [self.store.get(k) for k in args[1:]]}
        if cmd == "INCR":
            self.store[args[1]] = str(int(self.store.get(args[1]) or 0) + 1)
            return {"result": int(self.store[args[1]])}
        return {"result": None}


class DownKV(FakeKV):
    """KV 障害: 全コマンドが None (通信失敗) を返す"""
    def __call__(self, *args):
        return None


class FakeNet:
    """urllib.request.urlopen の差し替え: Stripe GET payment_intents と Resend POST だけ受ける"""
    def __init__(self, pm="pm_card_1", pi_customer="cus_1", amount=18850, courseapp_fail=None, courseapp_body=b'{"detail":"boom"}'):
        self.sent, self.headers, self.stripe_gets, self.courseapps = [], [], [], []
        self.pm, self.pi_customer, self.amount, self.courseapp_fail, self.courseapp_body = pm, pi_customer, amount, courseapp_fail, courseapp_body

    def __call__(self, req, timeout=None):
        url = req.full_url
        if "api.stripe.com/v1/payment_intents/" in url:
            self.stripe_gets.append(url)
            if self.pm is None:
                raise urllib.error.HTTPError(url, 500, "boom", {}, io.BytesIO(b"{}"))
            pi_id = url.rsplit("/", 1)[1]
            return io.BytesIO(json.dumps({"id": pi_id, "object": "payment_intent", "payment_method": self.pm,
                                          "customer": self.pi_customer, "amount_received": self.amount, "status": "succeeded"}).encode())
        if "api.stripe.com/v1/customers/" in url and "/payment_methods" in url:
            self.stripe_gets.append(url)
            return io.BytesIO(json.dumps({"data": [{"id": "pm_from_customer", "type": "card"}]}).encode())
        if "api.resend.com" in url:
            self.headers.append(dict(req.header_items()))
            self.sent.append(json.loads(req.data.decode("utf-8")))
            return io.BytesIO(json.dumps({"id": f"re_{len(self.sent)}"}).encode())
        if "/api/course-applications" in url:   # 本体 API (CEO 申込待ち) への「入塾申込フォーム」行の作成 (2026-09-23)
            if self.courseapp_fail:
                raise urllib.error.HTTPError(url, self.courseapp_fail, "boom", {}, io.BytesIO(self.courseapp_body))
            self.courseapps.append(json.loads(req.data.decode("utf-8")))
            return io.BytesIO(json.dumps({"ok": True, "application_id": len(self.courseapps)}).encode())
        raise AssertionError("unexpected network call: " + url)


def payload(**kw):
    d = {"studentName": TARO, "grade": "高校2年", "parentName": HANAKO, "email": "parent@example.invalid",
         "phone": "090-0000-0000", "courses": ["kou2-grammar"], "options": ["facility-1350"], "firstCharge": True, "appId": "AB12CD34"}
    d.update(kw)
    return d


def pending(rid, fee=8850):
    return {"registration_id": rid, "session_id": "cs_enroll_1", "status": "pending", "created_at": 1789000000,
            "fee": fee, "monthly_fee": fee, "breakdown": ["高2 英文法 ¥7,500", "設備費 (¥1,350) ¥1,350"],
            "fee_breakdown": "高2 英文法 ¥7,500 / 設備費 (¥1,350) ¥1,350", "stripe_customer_id": "cus_1",
            "checkout_mode": "payment", "system": "juku-payment-monthly", "first_charge": True, "entry_fee": 10000,
            "first_total": 10000 + fee, "app_id": "AB12CD34", "studentName": TARO, "grade": "高校2年",
            "parentName": HANAKO, "email": "parent@example.invalid", "phone": "090-0000-0000",
            "courses": ["kou2-grammar"], "options": ["facility-1350"], "firstCharge": True, "appId": "AB12CD34"}


def session(rid, sid="cs_enroll_1", paid=True, livemode=True, mode="payment", first="1"):
    md = {"registration_id": rid, "system": "juku-payment-monthly", "student_name": TARO, "grade": "高校2年",
          "parent_name": HANAKO, "email": "parent@example.invalid", "phone": "090-0000-0000", "courses": "kou2-grammar",
          "options": "facility-1350", "fee_breakdown": "高2 英文法 ¥7,500 / 設備費 (¥1,350) ¥1,350", "monthly_fee": "8850",
          "entry_fee": "10000", "first_total": "18850", "app_id": "AB12CD34", "source": "enrollment-form-v1-payment"}
    if first:
        md["first_charge"] = first
    obj = {"id": sid, "object": "checkout.session", "mode": mode, "livemode": livemode,
           "payment_status": "paid" if paid else "unpaid", "amount_total": 18850, "currency": "jpy",
           "customer": "cus_1", "customer_email": None, "customer_details": {"email": "parent@example.invalid"},
           "created": 1789000000, "metadata": md}
    if mode == "payment":
        obj["payment_intent"] = "pi_first_1"
    else:
        obj["setup_intent"] = "seti_1"
        obj["amount_total"] = 0
    return obj


def event(obj, eid="evt_1", etype="checkout.session.completed"):
    return {"id": eid, "type": etype, "data": {"object": obj}}


class FakeHandler:
    def __init__(self, origin):
        self.headers = {"Origin": origin} if origin else {}


def main():
    os.environ.update({"STRIPE_SECRET_KEY": "sk_test_dummy", "KV_REST_API_URL": "", "KV_REST_API_TOKEN": "",
                       "RESEND_API_KEY": "re_dummy", "FROM_EMAIL": "noreply@example.invalid",
                       "COURSE_NOTIFY_EMAIL": "owner@example.invalid", "REGISTER_CORS_ORIGINS": "",
                       "ENROLL_WELCOME_ENABLED": "1", "COURSE_REPLY_TO": "",
                       "ENROLL_ZOOM_ID": "12345", "ENROLL_ZOOM_PASS": "abc", "ENROLL_APP_REGISTER_URL": "",
                       # 申込待ちへの行作成: 有効にしつつ送り先は到達不能なローカルにする (FakeNet が URL 部分一致で受ける。万一 patch が外れても本番に POST しない)
                       "ENROLL_COURSEAPP_ENABLED": "1", "ENROLL_COURSEAPP_URL": "http://127.0.0.1:9/api/course-applications"})
    print("🏫 入塾申込書 初回カード決済 回帰テスト\n")
    reg = load(REGISTER, "register_subscribe_vercel")
    wh = load(WEBHOOK, "stripe_webhook_vercel_enroll")

    # ---- A1 validate ----
    errs, clean = reg._validate(payload())
    check("A1a. firstCharge/appId を受理", not errs and clean["firstCharge"] is True and clean["appId"] == "AB12CD34", (errs, clean))
    errs, _ = reg._validate(payload(appId="bad id!"))
    check("A1b. 不正な appId は拒否", any("申込ID" in e for e in errs), errs)
    errs, clean2 = reg._validate(payload(firstCharge="true"))
    check("A1c. firstCharge は真偽値 true のみ (文字列は false)", not errs and clean2["firstCharge"] is False, clean2.get("firstCharge"))
    errs, _ = reg._validate(payload(courses=["kokugo", "kou2-grammar"]))
    check("A1d. 高校国語 (kokugo) がカタログにある", not errs, errs)
    errs, _ = reg._validate(payload(options=[]))
    check("A1f. 初回決済は設備費なしを拒否 (安い月額での登録防止)", any("設備費" in e for e in errs), errs)
    errs, _ = reg._validate(payload(firstCharge=False, options=[]))
    check("A1g. 従来の setup 登録は設備費なしでも可 (挙動不変)", not errs, errs)
    fee, breakdown = reg._calculate_fee(clean["courses"], clean["options"])
    check("A1e. 月額 = 7,500 + 1,350", fee == 8850, fee)
    check("A1k. 内訳は申込書と同じ表示名 (label): 「高2 英文法 ¥7,500」", any(b.startswith("高2 英文法 ¥7,500") for b in breakdown), breakdown)
    # ---- AI学習アプリ (ai-app-5000・2026-09-23) ----
    errs, clean_ai = reg._validate(payload(options=["facility-1350", "ai-app-5000"]))
    fee_ai, breakdown_ai = reg._calculate_fee(clean_ai["courses"], clean_ai["options"])
    check("A1h. AI学習アプリを足すと月額 = 7,500 + 1,350 + 5,000 で内訳に載る",
          not errs and fee_ai == 13850 and any("AI学習アプリ" in b for b in breakdown_ai), (errs, fee_ai, breakdown_ai))
    errs, clean_kk = reg._validate(payload(courses=["kokuritsu"], options=["facility-1350", "ai-app-5000"]))
    fee_kk, _ = reg._calculate_fee(clean_kk["courses"], clean_kk["options"])
    check("A1i. 国公立難関大学コースは AI学習アプリ同梱 → 一緒に送られても 5,000 円を落とす (月額 25,000 + 1,350)",
          not errs and "ai-app-5000" not in clean_kk["options"] and "facility-1350" in clean_kk["options"] and fee_kk == 26350,
          (errs, clean_kk["options"], fee_kk))
    _, clean_kk2 = reg._validate(payload(courses=["kokuritsu"]))
    # ---- 全科目の動画＋スタディサプリ (sapuri-3980・2026-12-17 に 3,000 円から 3,980 円へ。旧 sapuri-3000 も受け付ける) ----
    errs_sp, clean_sp = reg._validate(payload(options=["facility-1350", "sapuri-3980"]))
    fee_sp, breakdown_sp = reg._calculate_fee(clean_sp["courses"], clean_sp["options"])
    check("A1sp1. 全科目の動画＋スタディサプリを足すと月額 = 7,500 + 1,350 + 3,980 で内訳に載る（名前に「スタディサプリ」）",
          not errs_sp and fee_sp == 12830 and any("全科目の動画" in b and "スタディサプリ" in b and "¥3,980" in b for b in breakdown_sp), (errs_sp, fee_sp, breakdown_sp))
    errs_spo, clean_spo = reg._validate(payload(options=["facility-1350", "sapuri-3000"]))
    fee_spo, _ = reg._calculate_fee(clean_spo["courses"], clean_spo["options"])
    check("A1sp1o. 旧料金 sapuri-3000 も受け付けて 3,000 円のまま (月額 7,500 + 1,350 + 3,000)",
          not errs_spo and fee_spo == 11850, (errs_spo, fee_spo))
    for _opt in ("sapuri-3980", "sapuri-3000"):
        errs_spk, clean_spk = reg._validate(payload(courses=["kokuritsu"], options=["facility-1350", _opt, "ai-app-5000"]))
        fee_spk, _ = reg._calculate_fee(clean_spk["courses"], clean_spk["options"])
        check(f"A1sp2. 国公立は全科目の動画＋スタディサプリも含む → {_opt} も落とす (月額 25,000 + 1,350)",
              not errs_spk and _opt not in clean_spk["options"] and fee_spk == 26350, (errs_spk, clean_spk["options"], fee_spk))
    errs_sm, clean_sm = reg._validate(payload(startMonth="next"))
    check("A1m. 受講開始月: next を受理・既定は current・不正値は拒否",
          not errs_sm and clean_sm["startMonth"] == "next" and clean.get("startMonth") == "current"
          and any("受講開始月" in e for e in reg._validate(payload(startMonth="later"))[0]), (errs_sm, clean_sm.get("startMonth")))
    check("A1j. aiAppIncluded: 国公立なら AI を送っていなくても True (¥0 の同梱行の元)・国公立でなければ False",
          clean_kk.get("aiAppIncluded") is True and clean_kk2.get("aiAppIncluded") is True and clean.get("aiAppIncluded") is False and clean_ai.get("aiAppIncluded") is False,
          (clean_kk.get("aiAppIncluded"), clean_kk2.get("aiAppIncluded"), clean.get("aiAppIncluded"), clean_ai.get("aiAppIncluded")))

    # ---- A2 checkout params ----
    posts = []

    def fake_post(secret_key, path, form, idempotency_key=None):
        posts.append((path, list(form), idempotency_key))
        if path == "customers":
            return {"id": "cus_new"}
        if path == "checkout/sessions":
            return {"id": "cs_new", "url": "https://checkout.stripe.com/c/pay/cs_new", "customer": "cus_new"}
        return {}
    reg._stripe_post = fake_post
    reg._stripe_get = lambda *a, **k: {"data": []}
    sess = reg._create_first_charge_session("sk_test_dummy", clean, fee, breakdown, "reg_test1", "https://trillion-ai-juku.com",
                                            "https://graceful-eclair-56bdac.netlify.app")
    cs = [p for p in posts if p[0] == "checkout/sessions"]
    check("A2a. Checkout を 1 回作成 (Customer も 1 回)", len(cs) == 1 and sum(1 for p in posts if p[0] == "customers") == 1, [p[0] for p in posts])
    form = dict(cs[0][1]) if cs else {}
    check("A2b. mode=payment・カード限定・customer 明示", form.get("mode") == "payment" and form.get("payment_method_types[]") == "card" and form.get("customer") == "cus_new", form)
    check("A2c. setup_future_usage=off_session (カード保存)", form.get("payment_intent_data[setup_future_usage]") == "off_session")
    amounts = [int(v) for k, v in (cs[0][1] if cs else []) if k.endswith("[price_data][unit_amount]")]
    names = [v for k, v in (cs[0][1] if cs else []) if k.endswith("[product_data][name]")]
    check("A2d. 明細 3 行 = 入塾金 10,000 + 受講料 7,500 + 設備費 1,350 = 18,850", amounts == [10000, 7500, 1350] and sum(amounts) == 18850, amounts)
    ml0, ml1 = reg._month_label(reg._jst_month(0)), reg._month_label(reg._jst_month(1))
    check("A2e. 明細名は申込書と同じ表示名＋開始月: 入塾金（初回のみ）/ 高2 英文法 受講料（◯月分）/ 設備費（◯月分）", names == ["入塾金（初回のみ）", f"高2 英文法 受講料（{ml0}分）", f"設備費（{ml0}分）"], names)
    check("A2e2. 今月開始 (既定): metadata.start_month=今月・start_choice=current・確認文に「今月分の初回分」",
          form.get("metadata[start_month]") == reg._jst_month(0) and form.get("metadata[start_choice]") == "current"
          and f"入塾金＋{ml0}分の設備費・受講料" in form.get("custom_text[submit][message]", ""), (form.get("metadata[start_month]"), form.get("custom_text[submit][message]")))
    check("A2f. metadata.monthly_fee は月額 8,850 (入塾金を含めない)・first_total=18,850・first_charge=1・app_id",
          form.get("metadata[monthly_fee]") == "8850" and form.get("metadata[first_total]") == "18850"
          and form.get("metadata[first_charge]") == "1" and form.get("metadata[app_id]") == "AB12CD34", form)
    check("A2g. PaymentIntent の metadata に registration_id と system はあるが month は無い",
          form.get("payment_intent_data[metadata][registration_id]") == "reg_test1"
          and form.get("payment_intent_data[metadata][system]") == "juku-payment-monthly"
          and "payment_intent_data[metadata][month]" not in form, [k for k in form if k.startswith("payment_intent_data[metadata]")])
    check("A2h. 戻り先は申込書サイトの enroll-thanks.html (成功は session_id 付き・中断は canceled=1)",
          form.get("success_url") == "https://graceful-eclair-56bdac.netlify.app/enroll-thanks.html?session_id={CHECKOUT_SESSION_ID}"
          and form.get("cancel_url") == "https://graceful-eclair-56bdac.netlify.app/enroll-thanks.html?canceled=1", (form.get("success_url"), form.get("cancel_url")))
    check("A2i. Idempotency-Key に registration_id", cs and cs[0][2] == "juku-first-charge-reg_test1", cs[0][2] if cs else None)
    check("A2j. 決済画面の確認文に初回額と月額", "18,850 円" in form.get("custom_text[submit][message]", "") and "8,850 円" in form.get("custom_text[submit][message]", ""), form.get("custom_text[submit][message]"))
    check("A2k. 返り値に customer と first_total", sess.get("_juku_customer_id") == "cus_new" and sess.get("_juku_first_total") == 18850, sess)
    # ---- A2x AI学習アプリ付きの初回決済 (2026-09-23) ----
    posts.clear()
    reg._create_first_charge_session("sk_test_dummy", clean_ai, fee_ai, breakdown_ai, "reg_test_ai", "https://trillion-ai-juku.com",
                                     "https://graceful-eclair-56bdac.netlify.app")
    cs_ai = [p for p in posts if p[0] == "checkout/sessions"]
    form_ai = dict(cs_ai[0][1]) if cs_ai else {}
    amounts_ai = [int(v) for k, v in (cs_ai[0][1] if cs_ai else []) if k.endswith("[price_data][unit_amount]")]
    names_ai = [v for k, v in (cs_ai[0][1] if cs_ai else []) if k.endswith("[product_data][name]")]
    check("A2x1. 明細 4 行 = 入塾金 10,000 + 受講料 7,500 + 設備費 1,350 + AI学習アプリ 5,000 = 23,850", amounts_ai == [10000, 7500, 1350, 5000] and sum(amounts_ai) == 23850, amounts_ai)
    check("A2x2. 明細名に「AI学習アプリ（◯月分）」", f"AI学習アプリ（{ml0}分）" in names_ai, names_ai)
    # ---- A2y 翌月開始 (2026-09-23): metadata.start_month が翌月、明細と確認文も翌月の「◯月分」 ----
    posts.clear()
    reg._create_first_charge_session("sk_test_dummy", clean_sm, fee, breakdown, "reg_test_sm", "https://trillion-ai-juku.com",
                                     "https://graceful-eclair-56bdac.netlify.app")
    cs_sm = [p for p in posts if p[0] == "checkout/sessions"]
    form_sm = dict(cs_sm[0][1]) if cs_sm else {}
    names_sm = [v for k, v in (cs_sm[0][1] if cs_sm else []) if k.endswith("[product_data][name]")]
    check("A2y. 翌月開始: metadata.start_month=翌月・start_choice=next・明細「受講料（翌月分）」・確認文「本日は翌月分の初回分」",
          form_sm.get("metadata[start_month]") == reg._jst_month(1) and form_sm.get("metadata[start_choice]") == "next"
          and f"高2 英文法 受講料（{ml1}分）" in names_sm and f"入塾金＋{ml1}分の設備費・受講料" in form_sm.get("custom_text[submit][message]", ""),
          (form_sm.get("metadata[start_month]"), names_sm, form_sm.get("custom_text[submit][message]")))
    # ---- A2t 体験授業を受けた (2026-10-01): 申込書の任意欄 → metadata.took_trial。true 以外 (文字列・未指定) は "0" ----
    errs_t, clean_t = reg._validate(payload(tookTrial=True))
    check("A2t1. _validate: tookTrial=true は True、未指定・文字列 \"true\" は False (エラーにはしない)",
          not errs_t and clean_t["tookTrial"] is True and clean["tookTrial"] is False
          and reg._validate(payload(tookTrial="true"))[1]["tookTrial"] is False and not reg._validate(payload(tookTrial="true"))[0], clean_t.get("tookTrial"))
    posts.clear()
    reg._create_first_charge_session("sk_test_dummy", clean_t, fee, breakdown, "reg_test_tt", "https://trillion-ai-juku.com",
                                     "https://graceful-eclair-56bdac.netlify.app")
    form_t = dict([p for p in posts if p[0] == "checkout/sessions"][0][1])
    check("A2t2. metadata.took_trial: 申告ありは \"1\"・既定 (A2e2 のセッション) は \"0\"・金額は変わらない",
          form_t.get("metadata[took_trial]") == "1" and form.get("metadata[took_trial]") == "0"
          and form_t.get("metadata[first_total]") == form.get("metadata[first_total]"), (form_t.get("metadata[took_trial]"), form.get("metadata[took_trial]")))
    check("A2x3. metadata.monthly_fee=13,850・options に ai-app-5000・fee_breakdown に AI学習アプリ",
          form_ai.get("metadata[monthly_fee]") == "13850" and "ai-app-5000" in form_ai.get("metadata[options]", "")
          and "AI学習アプリ ¥5,000" in form_ai.get("metadata[fee_breakdown]", ""), form_ai)
    check("A2x4. 決済画面の確認文に「＋AI学習アプリ」と初回額 23,850", "＋AI学習アプリ" in form_ai.get("custom_text[submit][message]", "")
          and "23,850 円" in form_ai.get("custom_text[submit][message]", ""), form_ai.get("custom_text[submit][message]"))

    # ---- A3 CORS ----
    check("A3a. 既定の許可オリジン (Netlify) は echo", reg._cors_origin(FakeHandler("https://graceful-eclair-56bdac.netlify.app")) == "https://graceful-eclair-56bdac.netlify.app")
    check("A3b. 他のオリジンは空 (ヘッダなし)", reg._cors_origin(FakeHandler("https://evil.example")) == "")
    check("A3c. Origin なし (同一オリジン) は空", reg._cors_origin(FakeHandler("")) == "")
    os.environ["REGISTER_CORS_ORIGINS"] = "https://a.example, https://b.example/"
    check("A3d. env で上書き (末尾スラッシュ許容)", reg._cors_origin(FakeHandler("https://b.example")) == "https://b.example" and reg._cors_origin(FakeHandler("https://graceful-eclair-56bdac.netlify.app")) == "")
    os.environ["REGISTER_CORS_ORIGINS"] = ""

    # ---- A4 申込 API (do_POST): 同じメールの兄弟は通る・同じ生徒は 409 ----
    class FakeReq:
        def __init__(self, body, origin="https://graceful-eclair-56bdac.netlify.app"):
            self.headers = {"Content-Length": str(len(body)), "Origin": origin, "Host": "trillion-ai-juku.com"}
            self.rfile, self.wfile, self.client_address = io.BytesIO(body), io.BytesIO(), ("203.0.113.1", 0)
            self.status, self.hdrs = None, {}
        def send_response(self, code): self.status = code
        def send_header(self, k, v): self.hdrs[k] = v
        def end_headers(self): pass
        def do_POST(self): return reg.handler.do_POST(self)
    regkv = FakeKV()
    reg._redis_safe = regkv
    regkv.store["reg:completed:reg_old"] = json.dumps({"registration_id": "reg_old", "email": "parent@example.invalid", "studentName": TARO}, ensure_ascii=False)
    regkv.zsets["reg:completed:index"] = ["reg_old"]
    r1 = FakeReq(json.dumps(payload(studentName=JIRO), ensure_ascii=False).encode()); r1.do_POST()
    j1 = json.loads(r1.wfile.getvalue().decode() or "{}")
    check("A4a. 兄弟 (同じメール・別の生徒名) の入塾申込は 200 で決済 URL が返る", r1.status == 200 and j1.get("checkoutUrl", "").startswith("https://checkout.stripe.com/") and j1.get("firstTotal") == 18850 and j1.get("amount") == 8850, (r1.status, j1))
    check("A4h. 応答に startMonth (今月・YYYY-MM)", j1.get("startMonth") == reg._jst_month(0), j1)
    check("A4b. 応答に許可オリジンの CORS ヘッダ", r1.hdrs.get("Access-Control-Allow-Origin") == "https://graceful-eclair-56bdac.netlify.app" and r1.hdrs.get("Vary") == "Origin", r1.hdrs)
    pend = [k for k in regkv.store if k.startswith("reg:pending:")]
    check("A4i. pending に start_month / start_choice", len(pend) == 1 and json.loads(regkv.store[pend[0]]).get("start_month") == reg._jst_month(0) and json.loads(regkv.store[pend[0]]).get("start_choice") == "current", [regkv.store[k] for k in pend])
    check("A4c. pending に first_charge / entry_fee / app_id / checkout_mode=payment", len(pend) == 1 and json.loads(regkv.store[pend[0]]).get("first_charge") is True and json.loads(regkv.store[pend[0]]).get("entry_fee") == 10000 and json.loads(regkv.store[pend[0]]).get("app_id") == "AB12CD34" and json.loads(regkv.store[pend[0]]).get("checkout_mode") == "payment", [regkv.store[k] for k in pend])
    r2 = FakeReq(json.dumps(payload(), ensure_ascii=False).encode()); r2.do_POST()
    j2 = json.loads(r2.wfile.getvalue().decode() or "{}")
    check("A4d. 同じメール・同じ生徒名は 409 ALREADY_REGISTERED", r2.status == 409 and j2.get("error") == "ALREADY_REGISTERED", (r2.status, j2))
    r3 = FakeReq(json.dumps(payload(firstCharge=False, studentName=JIRO), ensure_ascii=False).encode()); r3.do_POST()
    check("A4e. 従来の setup 登録は同じメールなら生徒名が違っても 409 (挙動不変)", r3.status == 409, r3.status)
    reg._redis_safe = FakeKV()   # 同じメールは 1 時間に 3 回までのレート制限に当たるので KV を新しくする
    r4 = FakeReq(json.dumps(payload(studentName=SABURO), ensure_ascii=False).encode(), origin="https://evil.example"); r4.do_POST()
    check("A4f. 許可外オリジンには CORS ヘッダを付けない (応答自体は返る)", r4.status == 200 and "Access-Control-Allow-Origin" not in r4.hdrs, (r4.status, r4.hdrs))
    # ---- A4g 国公立 + AI学習アプリ を do_POST に通す: 5,000 円は落ち、pending の内訳末尾に ¥0 の同梱行 (B1x4 はこの実物を使う = 往復テスト) ----
    kv5 = FakeKV(); reg._redis_safe = kv5
    r5 = FakeReq(json.dumps(payload(studentName=SABURO, courses=["kokuritsu"], options=["facility-1350", "ai-app-5000"]), ensure_ascii=False).encode()); r5.do_POST()
    j5 = json.loads(r5.wfile.getvalue().decode() or "{}")
    pend5 = [k for k in kv5.store if k.startswith("reg:pending:")]
    p5 = json.loads(kv5.store[pend5[0]]) if pend5 else {}
    cs5 = [p for p in posts if p[0] == "checkout/sessions"]
    form5 = dict(cs5[-1][1]) if cs5 else {}
    kokuritsu_breakdown = p5.get("breakdown") or []
    check("A4g. 国公立 + AI学習アプリ: 月額 26,350 (5,000 円は落ちる)・pending の options は設備費だけ・内訳末尾に ¥0 の同梱行・metadata.fee_breakdown にも載る",
          r5.status == 200 and j5.get("amount") == 26350 and p5.get("options") == ["facility-1350"]
          and kokuritsu_breakdown[-1:] == ["AI学習アプリ（国公立難関大学コースに同梱） ¥0"]
          and "AI学習アプリ（国公立難関大学コースに同梱） ¥0" in form5.get("metadata[fee_breakdown]", ""),
          (r5.status, j5, kokuritsu_breakdown, form5.get("metadata[fee_breakdown]")))

    # ---- B1 webhook 正常系 ----
    rid = "reg_t1"
    kv, net = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    kv.store[f"reg:pending:{rid}"] = json.dumps(pending(rid), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(rid)))
    rec = json.loads(kv.store.get(f"reg:completed:{rid}") or "{}")
    month = wh._course_jst(1789000000).strftime("%Y-%m")   # 台帳の月はセッション作成 (=決済) の JST 月 (2026-09)。処理時刻ではない
    check("B0. 台帳の月は決済時刻 (session.created) の JST 月", month == "2026-09" and rec.get("paid_at") == 1789000000, (month, rec.get("paid_at")))
    check("B1a. reg:completed が setup 相当 (checkout_mode=setup・payment_method・customer)", rec.get("checkout_mode") == "setup" and rec.get("stripe_payment_method_id") == "pm_card_1" and rec.get("stripe_customer_id") == "cus_1", rec)
    check("B1b. monthly_fee=8,850 (月額のみ)・amount=18,850・first_charge 情報", rec.get("monthly_fee") == 8850 and rec.get("amount") == 18850 and rec.get("first_charge") is True and rec.get("first_charge_month") == month and rec.get("entry_fee") == 10000 and rec.get("app_id") == "AB12CD34", rec)
    check("B1c. pending 削除・index 登録", f"reg:pending:{rid}" not in kv.store and rid in kv.zsets.get("reg:completed:index", []))
    _keys = list(kv.store)
    check("B1c2. 台帳 (charge:done) を名簿 (reg:completed) より先に書く (26 日のバッチと同時でも二重にならない・2026-09-23)",
          f"charge:done:{rid}:{month}" in _keys and f"reg:completed:{rid}" in _keys and _keys.index(f"charge:done:{rid}:{month}") < _keys.index(f"reg:completed:{rid}"), _keys)
    done = json.loads(kv.store.get(f"charge:done:{rid}:{month}") or "{}")
    check("B1d. 当月の charge:done (succeeded・18,850・source=enroll-first-charge)", done.get("status") == "succeeded" and done.get("amount") == 18850 and done.get("source") == "enroll-first-charge" and done.get("payment_intent_id") == "pi_first_1", done)
    hist = json.loads(kv.store.get(f"charge:history:{rid}:{month}") or "{}")
    check("B1e. charge:history (氏名・メール・月・entry_fee・monthly_fee)", hist.get("student_name") == "テスト 太郎" and hist.get("email") == "parent@example.invalid" and hist.get("month") == month and hist.get("entry_fee") == 10000 and hist.get("monthly_fee") == 8850, hist)
    check("B1f. history index と audit に 1 件", f"{rid}:{month}" in kv.zsets.get("charge:history:index", []) and len(kv.lists.get(f"charge:history:audit:{rid}:{month}", [])) == 1)
    check("B1g. PaymentIntent を 1 回取得", len(net.stripe_gets) == 1 and net.stripe_gets[0].endswith("/payment_intents/pi_first_1"), net.stripe_gets)
    check("B1h. メール 2 通 (保護者・塾長)", len(net.sent) == 2, [m.get("to") for m in net.sent])
    m = net.sent[0] if net.sent else {}
    body = m.get("text", "")
    check("B1i. 保護者宛・件名", m.get("to") == ["parent@example.invalid"] and m.get("subject") == "【トリリオン英語塾】ご入塾のお申し込みとお支払いの確認", (m.get("to"), m.get("subject")))
    check("B1j. 宛名は保護者名", body.startswith("テスト 花子 様"), body[:40])
    for s_ in ("入塾金（初回のみ）：10,000円", "設備費：1,350円", "受講料（2026年9月分・日割りなし）：7,500円", "合計：18,850円", "月額 8,850円", "高2 英文法", "前月 15 日まで", "26 日前後"):
        check(f"B1k. 本文に「{s_}」", s_ in body, body)
    check("B1k2. AI 無しの申込のメールに AI学習アプリの案内は出ない", "AI学習アプリ" not in body, body)
    ml, nl = wh._enroll_month_label(month), wh._enroll_month_label(wh._enroll_next_month(month))
    check("B1l. 本文に 当月分/翌月分 のラベル (今月分/翌月分どちらの月末運用でも嘘にならない文)", f"（{ml}分）" in body and f"{nl}分以降は" in body and f"{nl}分は {ml} 26 日前後" in body and "末の引き落としはありません" not in body and "LINE でお知らせします）" not in body, body)
    check("B1m. 本文に LINE URL・受付番号・申込ID・窓口", "https://lin.ee/ZHlrRjh" in body and "cs_enroll_1" in body and "AB12CD34" in body and "info@trillion-ai-juku.com" in body, body)
    check("B1m2. 本文に Zoom の ID とパスコード (環境変数から)・塾生アプリ登録 URL・授業ルール",
          "ミーティング ID：12345" in body and "パスコード：abc" in body and "https://trillion-ai-juku.com/juku-register.html" in body
          and "5 分前には入室" in body and "画面（カメラ）はオン、音声はオフ" in body and "LINE でお知らせします。" not in body.split("■ 授業について")[1].split("■")[0], body)
    check("B1n. From に塾名・reply_to は窓口・Idempotency-Key", m.get("from") == "トリリオン英語塾 <noreply@example.invalid>" and m.get("reply_to") == "info@trillion-ai-juku.com" and any(v == f"enroll-welcome/{rid}" for v in net.headers[0].values()), (m.get("from"), m.get("reply_to"), net.headers[:1]))
    o = net.sent[1] if len(net.sent) > 1 else {}
    check("B1o. 塾長通知 (宛先・件名に 名簿登録済み・本文に台帳の月と申込ID・金額照合の指示・★なし)", o.get("to") == ["owner@example.invalid"] and "名簿登録済み" in o.get("subject", "") and f"{ml}分を「引き落とし済み」" in o.get("text", "") and "AB12CD34" in o.get("text", "") and "送信済み" in o.get("text", "") and "金額_初月合計" in o.get("text", "") and "★" not in o.get("text", ""), o)
    check("B1q. reg:by_customer に rid", kv.store.get("reg:by_customer:cus_1") == rid, kv.store.get("reg:by_customer:cus_1"))
    wrec = json.loads(kv.store.get(f"enroll:welcome:{rid}") or "{}")
    check("B1p. enroll:welcome に status=sent", wrec.get("status") == "sent" and wrec.get("resend_id") == "re_1", wrec)
    check("B1r. Resend への送信に User-Agent (Cloudflare 1010 対策)", all(any(k.lower() == "user-agent" and v.startswith("ai-juku/") for k, v in h.items()) for h in net.headers), net.headers)
    # ---- B1s CEO 申込待ちへ「入塾申込フォーム」の行 (2026-09-23: 旧申込書が担っていた保護者メール自動入力の導線) ----
    ca = net.courseapps[0] if net.courseapps else {}
    check("B1s1. 本体 API /api/course-applications に 1 回 POST (氏名・保護者メール・referrer=入塾申込フォーム・学年・電話)",
          len(net.courseapps) == 1 and ca.get("name") == TARO and ca.get("email") == "parent@example.invalid" and ca.get("referrer") == "入塾申込フォーム"
          and ca.get("grade") == "高校2年" and ca.get("phone") == "090-0000-0000", net.courseapps)
    check("B1s2. note に 申込ID・受付番号・初回決済額・月額・内訳", all(s_ in ca.get("note", "") for s_ in ("AB12CD34", "cs_enroll_1", "18,850円", "8,850円", "高2 英文法 ¥7,500", "2 行まとめて承認")), ca.get("note"))
    check("B1s3. 二重作成防止の印 enroll:courseapp:<rid>", f"enroll:courseapp:{rid}" in kv.store, [k for k in kv.store if k.startswith("enroll:courseapp")])
    check("B1s4. 塾長通知に「作成済み」と『2 行まとめて承認』の指示・★なし", "CEO 申込待ちの「入塾申込フォーム」行: 作成済み" in o.get("text", "") and "2 行まとめて承認" in o.get("text", "") and "★" not in o.get("text", ""), o.get("text"))

    # ---- B1x AI学習アプリ付き (2026-09-23): 受講料とは別の行でメールに載る・月額に含まれる ----
    ridx = "reg_tx"
    kvx, netx = FakeKV(), FakeNet(amount=23850)
    wh._redis_safe, urllib.request.urlopen = kvx, netx
    px = pending(ridx, fee=13850)
    px["breakdown"] = ["高2 英文法 ¥7,500", "設備費 (¥1,350) ¥1,350", "AI学習アプリ ¥5,000"]
    px["fee_breakdown"] = " / ".join(px["breakdown"]); px["options"] = ["facility-1350", "ai-app-5000"]; px["first_total"] = 23850
    kvx.store[f"reg:pending:{ridx}"] = json.dumps(px, ensure_ascii=False)
    sx = session(ridx, sid="cs_enroll_x")
    sx["metadata"].update({"options": "facility-1350,ai-app-5000", "fee_breakdown": px["fee_breakdown"], "monthly_fee": "13850", "first_total": "23850"})
    sx["amount_total"] = 23850
    wh._handle_checkout_completed(event(sx))
    recx = json.loads(kvx.store.get(f"reg:completed:{ridx}") or "{}")
    bx = netx.sent[0].get("text", "") if netx.sent else ""
    ox = netx.sent[1].get("text", "") if len(netx.sent) > 1 else ""
    check("B1x1. 名簿の monthly_fee=13,850 (AI学習アプリ込み)・amount=23,850", recx.get("monthly_fee") == 13850 and recx.get("amount") == 23850, recx)
    check("B1x2. 保護者メール: 受講料 7,500 とは別に AI学習アプリ 5,000 の行・合計 23,850・月額 13,850（設備費＋受講料＋AI学習アプリ）・今月分に AI も含む",
          "受講料（2026年9月分・日割りなし）：7,500円" in bx and "AI学習アプリ（月額オプション・2026年9月分）：5,000円" in bx and "合計：23,850円" in bx
          and "月額 13,850円（設備費＋受講料＋AI学習アプリ・税込）" in bx and "受講料・AI学習アプリと設備費は含まれています" in bx
          and "AI学習アプリ（月額オプション）は、塾生アプリのご登録を塾長が承認したあと" in bx, bx)
    check("B1x3. 塾長通知: オプション行・初回決済額の内訳に AI学習アプリ・承認は［OK］(AIあり) の指示。申込待ちの行の note にも同じ指示 (ceo.js _aiHint が読む)",
          "オプション: AI学習アプリ 5,000円/月" in ox and "受講料 7,500 + AI学習アプリ 5,000" in ox and "［OK］(AIあり)" in ox
          and "AI学習アプリ（月額オプション +5,000 円）申込済み → 承認は［OK］(AIあり) で" in (netx.courseapps[0].get("note", "") if netx.courseapps else ""), (ox, netx.courseapps))
    check("B1x3b. AI 無しの申込 (B1) の note にはその指示が無い", "AIあり" not in (net.courseapps[0].get("note", "") if net.courseapps else "x"), net.courseapps)
    # 国公立難関大学コース: AI学習アプリは同梱 (0 円の内訳行) → メールに「含まれています」と出て、受講料は 25,000 のまま
    ridk = "reg_tk"
    kvk, netk = FakeKV(), FakeNet(amount=36350)
    wh._redis_safe, urllib.request.urlopen = kvk, netk
    pk = pending(ridk, fee=26350)
    pk["breakdown"] = kokuritsu_breakdown   # A4g で do_POST が実際に書いた内訳 (文字列を手書きしない = register-subscribe と webhook の往復テスト)
    pk["fee_breakdown"] = " / ".join(pk["breakdown"]); pk["courses"] = ["kokuritsu"]; pk["first_total"] = 36350
    kvk.store[f"reg:pending:{ridk}"] = json.dumps(pk, ensure_ascii=False)
    sk = session(ridk, sid="cs_enroll_k")
    sk["metadata"].update({"courses": "kokuritsu", "fee_breakdown": pk["fee_breakdown"], "monthly_fee": "26350", "first_total": "36350"})
    sk["amount_total"] = 36350
    wh._handle_checkout_completed(event(sk))
    bk = netk.sent[0].get("text", "") if netk.sent else ""
    ok_ = netk.sent[1].get("text", "") if len(netk.sent) > 1 else ""
    check("B1x4. 国公立: 受講料 25,000・AI学習アプリは 0 円で「含まれています」・月額 26,350 (＋AI学習アプリ と書かない)・塾長通知に同梱",
          "受講料（2026年9月分・日割りなし）：25,000円" in bk and "AI学習アプリ：0円（国公立難関大学コースに含まれています）" in bk and "合計：36,350円" in bk
          and "月額 26,350円（設備費＋受講料・税込）" in bk and "オプション: AI学習アプリ（国公立難関大学コースに同梱・0円）" in ok_
          and "国公立難関大学コースに含まれる AI学習アプリも" in bk, (bk, ok_))
    # ---- B1sp スタディサプリ付き (2026-11-16): 受講料とは別の行・月額に含まれる・塾長通知と note に★ ----
    rids = "reg_tsp"
    kvs, nets = FakeKV(), FakeNet(amount=22830)
    wh._redis_safe, urllib.request.urlopen = kvs, nets
    ps = pending(rids, fee=12830)
    ps["breakdown"] = ["高2 英文法 ¥7,500", "設備費 (¥1,350) ¥1,350", "全科目の動画（数学・国語・理科・社会）＋スタディサプリ ¥3,980"]
    ps["fee_breakdown"] = " / ".join(ps["breakdown"]); ps["options"] = ["facility-1350", "sapuri-3980"]; ps["first_total"] = 22830
    kvs.store[f"reg:pending:{rids}"] = json.dumps(ps, ensure_ascii=False)
    ss = session(rids, sid="cs_enroll_sp")
    ss["metadata"].update({"options": "facility-1350,sapuri-3980", "fee_breakdown": ps["fee_breakdown"], "monthly_fee": "12830", "first_total": "22830"})
    ss["amount_total"] = 22830
    wh._handle_checkout_completed(event(ss))
    recs = json.loads(kvs.store.get(f"reg:completed:{rids}") or "{}")
    bs = nets.sent[0].get("text", "") if nets.sent else ""
    os_ = nets.sent[1].get("text", "") if len(nets.sent) > 1 else ""
    check("B1sp1. 名簿の monthly_fee=12,830 (全科目の動画＋スタディサプリ込み)", recs.get("monthly_fee") == 12830 and recs.get("amount") == 22830, recs)
    check("B1sp2. 保護者メール: 受講料 7,500 とは別に全科目の動画＋スタディサプリ 3,980 の行・月額 12,830（設備費＋受講料＋スタディサプリ）",
          "受講料（2026年9月分・日割りなし）：7,500円" in bs and "全科目の動画＋スタディサプリ（月額オプション・2026年9月分）：3,980円" in bs
          and "合計：22,830円" in bs and "月額 12,830円（設備費＋受講料＋スタディサプリ・税込）" in bs and "AI学習アプリ" not in bs, bs)
    check("B1sp3. 塾長通知: オプション行と内訳に全科目の動画＋スタディサプリ・申込待ちの note に★全科目の動画＋スタディサプリ",
          "全科目の動画＋スタディサプリ 3,980円/月" in os_ and "+ スタディサプリ 3,980" in os_
          and "★全科目の動画＋スタディサプリ" in (nets.courseapps[0].get("note", "") if nets.courseapps else ""), (os_, nets.courseapps))
    wh._redis_safe, urllib.request.urlopen = kv, net

    # ---- B1y 申込待ちへの行作成が失敗しても名簿・台帳・メールは止めず、塾長通知が ★要対応 になる ----
    ridy = "reg_ty"
    kvy, nety = FakeKV(), FakeNet(courseapp_fail=500)
    wh._redis_safe, urllib.request.urlopen = kvy, nety
    kvy.store[f"reg:pending:{ridy}"] = json.dumps(pending(ridy), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(ridy, sid="cs_enroll_y")))
    oy = nety.sent[1] if len(nety.sent) > 1 else {}
    check("B1y1. 失敗しても名簿と台帳は書かれ、メール 2 通は出る", f"reg:completed:{ridy}" in kvy.store and f"charge:done:{ridy}:{month}" in kvy.store and len(nety.sent) == 2, list(kvy.store))
    check("B1y2. 塾長通知は ★要対応・本文に失敗と復旧の指示・印は消えている", "★要対応" in oy.get("subject", "") and "『入塾申込フォーム』行の自動作成に失敗" in oy.get("text", "")
          and "parent@example.invalid" in oy.get("text", "") and f"enroll:courseapp:{ridy}" not in kvy.store, (oy.get("subject"), oy.get("text")))
    # 409 (同じ氏名+メール+referrer の pending が既にある) は作成済み扱い・★なし
    ridz2 = "reg_tz2"
    kvz2, netz2 = FakeKV(), FakeNet(courseapp_fail=409, courseapp_body='{"detail":"「テスト 太郎」さんのお申し込みは既に受け付けています (1-2営業日以内に塾長から連絡があります)"}'.encode("utf-8"))
    wh._redis_safe, urllib.request.urlopen = kvz2, netz2
    kvz2.store[f"reg:pending:{ridz2}"] = json.dumps(pending(ridz2), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(ridz2, sid="cs_enroll_z2")))
    oz2 = netz2.sent[1] if len(netz2.sent) > 1 else {}
    check("B1y3. 409『既に受け付けています』(同じ pending あり) は「作成済み（既にあり）」・★なし", "作成済み（既にあり）" in oz2.get("text", "") and "★" not in oz2.get("text", ""), oz2.get("text"))
    # 409『既に承認済み』= 同じ保護者メールで承認済みの生徒がいる (兄弟の 2 人目) → 行は作られない → 作成済み扱いにせず ★要対応
    ridb = "reg_tb"
    kvb, netb = FakeKV(), FakeNet(courseapp_fail=409, courseapp_body='{"detail":"このメールアドレスは既に承認済みです"}'.encode("utf-8"))
    wh._redis_safe, urllib.request.urlopen = kvb, netb
    kvb.store[f"reg:pending:{ridb}"] = json.dumps(pending(ridb), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(ridb, sid="cs_enroll_b")))
    ob = netb.sent[1] if len(netb.sent) > 1 else {}
    check("B1y5. 409『既に承認済み』(兄弟の 2 人目) は作成済み扱いにしない: ★要対応・本文に兄弟と保護者メール設定の依頼・印は消える",
          "★要対応" in ob.get("subject", "") and "兄弟の 2 人目" in ob.get("text", "") and "parent@example.invalid" in ob.get("text", "")
          and "作成済み" not in ob.get("text", "") and f"enroll:courseapp:{ridb}" not in kvb.store, (ob.get("subject"), ob.get("text")))
    os.environ["ENROLL_COURSEAPP_ENABLED"] = "0"
    ridd = "reg_td"
    kvd, netd = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kvd, netd
    kvd.store[f"reg:pending:{ridd}"] = json.dumps(pending(ridd), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(ridd, sid="cs_enroll_d")))
    check("B1y4. ENROLL_COURSEAPP_ENABLED=0 なら POST しない・通知に「無効化中」", not netd.courseapps and "無効化中" in (netd.sent[1].get("text", "") if len(netd.sent) > 1 else ""), netd.courseapps)
    os.environ["ENROLL_COURSEAPP_ENABLED"] = "1"
    wh._redis_safe, urllib.request.urlopen = kv, net

    # ---- B1w 受講開始月 = 翌月 (2026-09-23): 台帳の月が翌月になり、26 日前後の「翌月分」バッチはこの生徒を飛ばす ----
    ridw = "reg_tw"
    kvw, netw = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kvw, netw
    pw = pending(ridw); pw["start_month"] = "2026-10"; pw["start_choice"] = "next"
    kvw.store[f"reg:pending:{ridw}"] = json.dumps(pw, ensure_ascii=False)
    sw = session(ridw, sid="cs_enroll_w"); sw["metadata"].update({"start_month": "2026-10", "start_choice": "next"})
    wh._handle_checkout_completed(event(sw))
    recw = json.loads(kvw.store.get(f"reg:completed:{ridw}") or "{}")
    bw = netw.sent[0].get("text", "") if netw.sent else ""
    ow = netw.sent[1].get("text", "") if len(netw.sent) > 1 else ""
    check("B1w1. 台帳の月は翌月 2026-10 (charge:done / first_charge_month / start_month)・決済月 2026-09 には書かない",
          f"charge:done:{ridw}:2026-10" in kvw.store and f"charge:done:{ridw}:2026-09" not in kvw.store
          and recw.get("first_charge_month") == "2026-10" and recw.get("start_month") == "2026-10" and recw.get("start_choice") == "next", (list(kvw.store), recw.get("first_charge_month")))
    check("B1w2. 保護者メール: （2026年10月分）・2026年11月分以降は・2026年11月分は 2026年10月 26 日前後",
          "（2026年10月分）" in bw and "2026年11月分以降は" in bw and "2026年11月分は 2026年10月 26 日前後" in bw
          and "受講開始月：2026年10月（2026年9月分のお支払いはありません）" in bw and "受講料（2026年10月分・日割りなし）：7,500円" in bw, bw)
    check("B1w2b. 今月開始 (B1) のメールにはその注記が出ない", "お支払いはありません" not in body, body)
    check("B1w3. 塾長通知: 受講開始月 2026年10月（翌月から）・台帳は 10月分を引き落とし済み",
          "受講開始月: 2026年10月（申込書の選択: 翌月から）" in ow and "台帳: 2026年10月分を「引き落とし済み」" in ow, ow)
    check("B1w4. 申込待ちの note にも 受講開始月", "受講開始月: 2026年10月（申込書の選択: 翌月から）" in (netw.courseapps[0].get("note", "") if netw.courseapps else ""), netw.courseapps)
    ridv = "reg_tv"
    kvv, netv = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kvv, netv
    kvv.store[f"reg:pending:{ridv}"] = json.dumps(pending(ridv), ensure_ascii=False)
    sv = session(ridv, sid="cs_enroll_v"); sv["metadata"].update({"start_month": "2026-12", "start_choice": "next"})
    wh._handle_checkout_completed(event(sv))
    check("B1w5. 決済月・翌月以外の start_month (改ざん/古い) は無視して決済月 2026-09", f"charge:done:{ridv}:2026-09" in kvv.store and f"charge:done:{ridv}:2026-12" not in kvv.store, list(kvv.store))
    check("B1w6. 今月開始 (B1) の塾長通知は「今月から」・台帳は 2026年9月分", "受講開始月: 2026年9月（申込書の選択: 今月から）" in o.get("text", ""), o.get("text"))

    # ---- B1edge 月末 0 時の境目 (2026-10-01): 9/30 23:59:59 に「今月から」で受け付け (start_month=9月)、セッション作成が 10/1 0:00 を過ぎた ----
    #   明細・完了画面は 9 月分なので、台帳も 9 月にそろえる。0 時から 10 分を過ぎたもの・「翌月から」・前月以外は従来どおり決済月
    def edge_case(rid, created, start_month, start_choice):
        k, n = FakeKV(), FakeNet()
        wh._redis_safe, urllib.request.urlopen = k, n
        p = pending(rid); p["start_month"] = start_month; p["start_choice"] = start_choice
        k.store[f"reg:pending:{rid}"] = json.dumps(p, ensure_ascii=False)
        s = session(rid, sid=f"cs_enroll_{rid}"); s["created"] = created
        s["metadata"].update({"start_month": start_month, "start_choice": start_choice})
        wh._handle_checkout_completed(event(s, eid=f"evt_{rid}"))
        return k, json.loads(k.store.get(f"reg:completed:{rid}") or "{}"), n
    ke, re_, ne = edge_case("reg_te1", 1790780405, "2026-09", "current")   # 10/01 00:00:05 JST
    oe = ne.sent[1].get("text", "") if len(ne.sent) > 1 else ""
    check("B1edge1. 0 時直後 (00:00:05) の今月開始 9 月分は、台帳・first_charge_month・start_month とも 2026-09",
          "charge:done:reg_te1:2026-09" in ke.store and "charge:done:reg_te1:2026-10" not in ke.store
          and re_.get("first_charge_month") == "2026-09" and re_.get("start_month") == "2026-09", (list(ke.store), re_.get("first_charge_month")))
    check("B1edge2. 塾長通知も 2026年9月（今月から）", "受講開始月: 2026年9月（申込書の選択: 今月から）" in oe, oe)
    ke, re_, _ = edge_case("reg_te2", 1790780999, "2026-09", "current")   # 00:09:59
    check("B1edge3. 00:09:59 までは前月にそろえる", "charge:done:reg_te2:2026-09" in ke.store and "charge:done:reg_te2:2026-10" not in ke.store, list(ke.store))
    ke, re_, _ = edge_case("reg_te3", 1790781000, "2026-09", "current")   # 00:10:00
    check("B1edge4. 0 時から 10 分を過ぎたら従来どおり決済月 2026-10 (古いセッションの前月は使わない)",
          "charge:done:reg_te3:2026-10" in ke.store and "charge:done:reg_te3:2026-09" not in ke.store, list(ke.store))
    ke, re_, _ = edge_case("reg_te4", 1790780405, "2026-09", "next")
    check("B1edge5. 「翌月から」で前月の start_month は無視して決済月 2026-10",
          "charge:done:reg_te4:2026-10" in ke.store and "charge:done:reg_te4:2026-09" not in ke.store, list(ke.store))
    ke, re_, _ = edge_case("reg_te5", 1790780405, "2026-08", "current")
    check("B1edge6. 2 か月前の start_month は無視して決済月 2026-10", "charge:done:reg_te5:2026-10" in ke.store and "charge:done:reg_te5:2026-08" not in ke.store, list(ke.store))
    ke, re_, _ = edge_case("reg_te6", 1798729203, "2026-12", "current")   # 2027-01-01 00:00:03 JST (年またぎ)
    check("B1edge7. 年またぎ: 2027-01-01 00:00:03 の今月開始 2026-12 は台帳 2026-12", "charge:done:reg_te6:2026-12" in ke.store and "charge:done:reg_te6:2027-01" not in ke.store, list(ke.store))
    ke, re_, _ = edge_case("reg_te7", 1790780405, "2026-10", "current")
    check("B1edge8. 0 時直後でも start_month が決済月 (10 月) なら従来どおり 2026-10", "charge:done:reg_te7:2026-10" in ke.store and "charge:done:reg_te7:2026-09" not in ke.store, list(ke.store))
    check("B1edge9. _enroll_prev_month: 1 月→前年 12 月・不正値はそのまま", wh._enroll_prev_month("2027-01") == "2026-12" and wh._enroll_prev_month("2026-10") == "2026-09" and wh._enroll_prev_month("x") == "x")
    wh._redis_safe, urllib.request.urlopen = kv, net

    # ---- B1t 体験授業を受けた (2026-10-01): 塾長通知に ★返金・件名が ★要対応。申告なしは「申告なし」の行だけ ----
    kt, rt, nt = edge_case("reg_tt1", 1789000000, "2026-09", "current")
    ot_none = nt.sent[1].get("text", "") if len(nt.sent) > 1 else ""
    kt2, nt2 = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kt2, nt2
    pt = pending("reg_tt2"); kt2.store["reg:pending:reg_tt2"] = json.dumps(pt, ensure_ascii=False)
    st = session("reg_tt2", sid="cs_enroll_tt2"); st["metadata"].update({"took_trial": "1"})
    wh._handle_checkout_completed(event(st, eid="evt_tt2"))
    rt2 = json.loads(kt2.store.get("reg:completed:reg_tt2") or "{}")
    ot = nt2.sent[1] if len(nt2.sent) > 1 else {}
    check("B1t1. 申告あり: 塾長通知に「体験授業（申込書の申告）: 受けた（★1,500円を返金する）」と ★返金の行・件名は ★要対応",
          "体験授業（申込書の申告）: 受けた（★1,500円を返金する）" in ot.get("text", "") and "★体験授業を受けたと申込書で申告あり" in ot.get("text", "")
          and "★要対応" in ot.get("subject", "") and "体験授業1,500円の返金" in ot.get("subject", "") and "要確認あり" not in ot.get("subject", "")
          and rt2.get("took_trial") is True, (ot.get("subject"), ot.get("text", "")[:400]))
    check("B1t2. 申告なし: 「申告なし（念のため下の手順で確かめる）」・★返金の行なし",
          "体験授業（申込書の申告）: 申告なし" in ot_none and "★体験授業を受けたと" not in ot_none and rt.get("took_trial") is False, ot_none[:400])
    check("B1t3. 申告ありでも保護者メールは通常どおり (★は出さない)・台帳は 1 件",
          nt2.sent and "★" not in nt2.sent[0].get("text", "") and "charge:done:reg_tt2:2026-09" in kt2.store, list(kt2.store))
    wh._redis_safe, urllib.request.urlopen = kv, net

    # ---- B1z Zoom 未設定なら「LINE でお知らせ」 ----
    os.environ["ENROLL_ZOOM_ID"] = ""
    kvz, netz = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kvz, netz
    kvz.store["reg:pending:reg_tz"] = json.dumps(pending("reg_tz"), ensure_ascii=False)
    wh._handle_checkout_completed(event(session("reg_tz", sid="cs_enroll_z")))
    bz = netz.sent[0].get("text", "") if netz.sent else ""
    check("B1z. Zoom の環境変数が無ければ「ミーティング ID とパスコードは公式 LINE でお知らせします」", "ミーティング ID とパスコードは公式 LINE でお知らせします" in bz and "パスコード：" not in bz, bz)
    os.environ["ENROLL_ZOOM_ID"] = "12345"
    wh._redis_safe, urllib.request.urlopen = kv, net

    # ---- B2 再送 ----
    wh._handle_checkout_completed(event(session(rid), eid="evt_2"))
    check("B2a. 再送でもメールは増えない", len(net.sent) == 2, len(net.sent))
    check("B2e. 再送でも申込待ちの行は増えない (enroll:courseapp NX)", len(net.courseapps) == 1, len(net.courseapps))
    check("B2b. 再送でも台帳の audit は増えない・done は元のまま", len(kv.lists.get(f"charge:history:audit:{rid}:{month}", [])) == 1 and json.loads(kv.store[f"charge:done:{rid}:{month}"]).get("source") == "enroll-first-charge")
    check("B2d. 自分が書いた台帳への再実行は written 扱い (★誤警告を出さない)", wh._enroll_write_ledger(rid, month, "pi_first_1", 18850, json.loads(kv.store[f"reg:completed:{rid}"]), 1) == "written" and wh._enroll_write_ledger(rid, month, "pi_other", 18850, {}, 1) == "exists")
    check("B2c. 再送後も名簿は setup 相当のまま", json.loads(kv.store[f"reg:completed:{rid}"]).get("checkout_mode") == "setup")

    # ---- B3 未払い ----
    rid3 = "reg_t3"
    kv, net = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    kv.store[f"reg:pending:{rid3}"] = json.dumps(pending(rid3), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(rid3, sid="cs_enroll_3", paid=False)))
    check("B3. 未払いは名簿・台帳・メールを一切書かない", f"reg:completed:{rid3}" not in kv.store and not any(k.startswith("charge:") for k in kv.store) and not net.sent and f"reg:pending:{rid3}" in kv.store, list(kv.store))

    # ---- B4 テストモード ----
    rid4 = "reg_t4"
    kv, net = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    kv.store[f"reg:pending:{rid4}"] = json.dumps(pending(rid4), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(rid4, sid="cs_enroll_4", livemode=False)))
    check("B4. テストモードは登録と台帳は書くがメールは送らない", f"reg:completed:{rid4}" in kv.store and f"charge:done:{rid4}:{month}" in kv.store and not net.sent, (list(kv.store), net.sent))

    # ---- B5 pending 消失 ----
    rid5 = "reg_t5"
    kv, net = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    wh._handle_checkout_completed(event(session(rid5, sid="cs_enroll_5")))
    rec5 = json.loads(kv.store.get(f"reg:completed:{rid5}") or "{}")
    check("B5a. metadata から復元して登録 (氏名・entry_fee・app_id・monthly_fee)", rec5.get("student_name") == "テスト 太郎" and rec5.get("entry_fee") == 10000 and rec5.get("app_id") == "AB12CD34" and rec5.get("monthly_fee") == 8850 and rec5.get("restored_from_metadata") is True, rec5)
    b5 = net.sent[0].get("text", "") if net.sent else ""
    check("B5b. fee_breakdown 文字列から内訳を復元してメール", "受講料（2026年9月分・日割りなし）：7,500円" in b5 and "設備費：1,350円" in b5 and "テスト 太郎 さん" in b5, b5)
    h5 = json.loads(kv.store.get(f"charge:history:{rid5}:{month}") or "{}")
    check("B5c. 台帳にも氏名", h5.get("student_name") == "テスト 太郎", h5)

    # ---- B6 従来 setup ----
    rid6 = "reg_t6"
    kv, net = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    _orig_get = wh._stripe_get
    wh._stripe_get = lambda sk, path: {"id": "seti_1", "payment_method": "pm_setup_1", "customer": "cus_1"}
    wh._handle_checkout_completed(event(session(rid6, sid="cs_setup_6", mode="setup", first="")))
    wh._stripe_get = _orig_get
    rec6 = json.loads(kv.store.get(f"reg:completed:{rid6}") or "{}")
    check("B6. setup モードは従来どおり (pm 保存・amount=0・台帳なし・メールなし)", rec6.get("checkout_mode") == "setup" and rec6.get("stripe_payment_method_id") == "pm_setup_1" and rec6.get("amount") == 0 and not any(k.startswith("charge:") for k in kv.store) and not net.sent, (rec6, list(kv.store)))

    # ---- B7 payment_intent.succeeded (month なし) ----
    kv, net = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    wh._handle_payment_intent_succeeded(event({"id": "pi_first_1", "object": "payment_intent", "customer": "cus_1", "amount_received": 18850,
                                               "metadata": {"registration_id": "reg_t1", "system": "juku-payment-monthly", "first_charge": "1"}},
                                              etype="payment_intent.succeeded"))
    check("B7. PI 成功イベントは pi:succeeded だけ記録し charge:* を書かない", "pi:succeeded:pi_first_1" in kv.store and not any(k.startswith("charge:") for k in kv.store), list(kv.store))

    # ---- B8 PaymentIntent 取得失敗 → 顧客のカードから復元 ----
    rid8 = "reg_t8"
    kv, net = FakeKV(), FakeNet(pm=None)
    wh._redis_safe, urllib.request.urlopen = kv, net
    kv.store[f"reg:pending:{rid8}"] = json.dumps(pending(rid8), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(rid8, sid="cs_enroll_8")))
    rec8 = json.loads(kv.store.get(f"reg:completed:{rid8}") or "{}")
    check("B8a. PI が取れなくても顧客の保存カードで payment_method を埋める", rec8.get("stripe_payment_method_id") == "pm_from_customer" and any("/payment_methods" in u for u in net.stripe_gets), (rec8.get("stripe_payment_method_id"), net.stripe_gets))
    check("B8b. amount_total から初回額 18,850 (PI 不要)", rec8.get("amount") == 18850 and json.loads(kv.store[f"charge:done:{rid8}:{month}"]).get("amount") == 18850)

    # ---- B9 翌月分の月末バッチが実行済み → 塾長通知に★個別請求 ----
    rid9 = "reg_t9"
    kv, net = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    nm = wh._enroll_next_month(month)
    kv.zsets["charge:history:index"] = [f"reg_other:{nm}", f"reg_spot:{nm}"]
    kv.store[f"charge:history:reg_other:{nm}"] = json.dumps({"source": "month-end-batch-v1", "status": "succeeded"})
    kv.store[f"charge:history:reg_spot:{nm}"] = json.dumps({"source": "spot", "status": "succeeded"})
    kv.store[f"reg:pending:{rid9}"] = json.dumps(pending(rid9), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(rid9, sid="cs_enroll_9")))
    o9 = net.sent[1] if len(net.sent) > 1 else {}
    check("B9. 翌月分バッチ実行済みなら塾長通知が ★要対応 で「翌月分は個別に請求」", o9.get("subject", "").startswith("★要対応") and f"{wh._enroll_month_label(nm)}分の月末バッチ" in o9.get("text", "") and "個別に請求" in o9.get("text", ""), o9)
    check("B9b. 保護者メールは通常どおり", net.sent and net.sent[0].get("to") == ["parent@example.invalid"], net.sent[:1])
    # 翌月のエントリが個別請求だけ (バッチ由来なし) なら★を付けない
    kv, net = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    kv.zsets["charge:history:index"] = [f"reg_spot:{nm}"]
    kv.store[f"charge:history:reg_spot:{nm}"] = json.dumps({"source": "manual-mark-paid", "status": "succeeded"})
    kv.store["reg:pending:reg_t9b"] = json.dumps(pending("reg_t9b"), ensure_ascii=False)
    wh._handle_checkout_completed(event(session("reg_t9b", sid="cs_enroll_9b")))
    check("B9c. 翌月分に個別請求しか無ければ★を付けない (バッチ実行済みと誤認しない)", len(net.sent) > 1 and not net.sent[1].get("subject", "").startswith("★"), [m.get("subject") for m in net.sent])

    # ---- B10 同じ顧客の 2 件目 (申込書を送り直して 2 回支払った) ----
    rid10a, rid10b = "reg_t10a", "reg_t10b"
    kv, net = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    kv.store[f"reg:pending:{rid10a}"] = json.dumps(pending(rid10a), ensure_ascii=False)
    kv.store[f"reg:pending:{rid10b}"] = json.dumps(pending(rid10b), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(rid10a, sid="cs_enroll_10a")))
    wh._handle_checkout_completed(event(session(rid10b, sid="cs_enroll_10b"), eid="evt_10b"))
    dup = json.loads(kv.store.get(f"reg:duplicate:{rid10b}") or "{}")
    check("B10a. 2 件目は名簿 (reg:completed) に入らず reg:duplicate に duplicate_of 付きで残る", f"reg:completed:{rid10b}" not in kv.store and dup.get("duplicate_of") == rid10a and rid10b not in kv.zsets.get("reg:completed:index", []), (list(kv.store), dup))
    check("B10b. 2 件目は台帳を書かない・pending は消す", f"charge:done:{rid10b}:{month}" not in kv.store and f"reg:pending:{rid10b}" not in kv.store)
    check("B10c. 2 件目は保護者メールなし・塾長に「二重」の返金確認メール", len(net.sent) == 3 and "二重" in net.sent[2].get("subject", "") and rid10a in net.sent[2].get("text", "") and "cs_enroll_10b" in net.sent[2].get("text", ""), [m.get("subject") for m in net.sent])
    # 既存の登録が退塾処理で消えていれば通常登録
    kv.store.pop(f"reg:completed:{rid10a}")
    rid10c = "reg_t10c"
    kv.store[f"reg:pending:{rid10c}"] = json.dumps(pending(rid10c), ensure_ascii=False)
    wh._handle_checkout_completed(event(session(rid10c, sid="cs_enroll_10c"), eid="evt_10c"))
    check("B10d. 既存登録が消えていれば (退塾後の再入塾) 通常どおり名簿に入る", f"reg:completed:{rid10c}" in kv.store and kv.store.get("reg:by_customer:cus_1") == rid10c)

    # ---- B11 KV 障害 → _RetryLater (Stripe に再送してもらう) ----
    kv, net = DownKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    raised = None
    try:
        wh._handle_checkout_completed(event(session("reg_t11", sid="cs_enroll_11")))
    except Exception as e:
        raised = e
    check("B11. KV に名簿を書けなければ _RetryLater (メールも送らない)", isinstance(raised, wh._RetryLater) and not net.sent, (repr(raised), net.sent))

    # ---- B12 async_payment_succeeded も入塾セッションを扱う ----
    rid12 = "reg_t12"
    kv, net = FakeKV(), FakeNet()
    wh._redis_safe, urllib.request.urlopen = kv, net
    kv.store[f"reg:pending:{rid12}"] = json.dumps(pending(rid12), ensure_ascii=False)
    wh._handle_course_async_paid(event(session(rid12, sid="cs_enroll_12"), etype="checkout.session.async_payment_succeeded"))
    check("B12. async_payment_succeeded でも登録される (支払方法を増やしたときの保険)", f"reg:completed:{rid12}" in kv.store)

    print()
    if FAILURES:
        print(f"❌ {len(FAILURES)} 件失敗: {FAILURES}")
        sys.exit(1)
    print("✅ 全て成功")


if __name__ == "__main__":
    main()
