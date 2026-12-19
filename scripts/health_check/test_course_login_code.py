#!/usr/bin/env python3
"""🔑 視聴ページの短いログインリンクと 6 桁のログインコード (2026-12-19) の回帰テスト (in-process・一時 SQLite)。
保護者がログインのメールを子のアドレスへ転送し、子の端末で開くと長いリンク (約174字) が途中で切れて入れなかった相談から。
Stripe は _course_fetch_from_stripe を偽物に、メールは _course_send_email を記録器に差し替える (ネットワーク不要)。

  A. ログインのメール: リンクは短い (?t=<16字>・70 字以内)・6 桁のログインコードと、入れるメールアドレスが書いてある
  B. 短いリンク: 何度でも入れる・途中で切れた/でたらめ → 401「途中で切れて」・期限切れ → 401「有効期限（7 日）」
  C. 従来の長いリンク: 有効なら入れる・期限切れは「有効期限」・壊れたものは「途中で切れて」 (送信済みのメールを生かす)
  D. コードで入る: 正しいコード → 30 日のセッション (/me が開ける)・大文字や空白のメール/全角数字/区切りも受ける・
     まちがい・知らないメールは同じ 401・5 回まちがえるとそのコードは使えない (リンクは使える)・新しいメールのコードは使える
  E. コードで入れるのは新しい 3 つまで (古いメールのリンクは期限まで使える)
  F. お知らせメールの「視聴はこちら」も短いリンク＋コード・台帳に書けないときは従来の長いリンクに戻る
  G. メールの HTML: URL を押せるリンク (<a>) にする・日本語の続きを吸い込まない
  H. 視聴ページ: コードの欄・メモリでの保存・保存できない案内・途中で切れたリンクの案内がある
"""
import importlib.util
import os
import re
import sys
import tempfile
import time

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MAIN_PY = os.path.join(REPO, "server", "main.py")
sys.path.insert(0, os.path.join(REPO, "server"))
FAILURES = []


def check(label, cond, detail=""):
    print(f"  {'✅' if cond else '❌'} {label}" + (f"  — {str(detail)[:400]}" if (detail and not cond) else ""))
    if not cond:
        FAILURES.append(label)


def load_main():
    tmpdb = os.path.join(tempfile.mkdtemp(prefix="courselogincode_"), "test.db")
    os.environ.update({
        "DB_PATH": tmpdb, "DATABASE_URL": "", "STRIPE_SECRET_KEY": "sk_test_dummy_for_course_code", "STRIPE_WEBHOOK_SECRET": "",
        "MONITORING_ENABLED": "0", "POST_DEPLOY_SMOKE_ENABLED": "0", "EXAM_QUESTIONS_ENABLED": "0",
        "RESEND_API_KEY": "re_dummy", "BASE_URL": "https://example.invalid",
    })
    spec = importlib.util.spec_from_file_location("aijuku_main_course_code", MAIN_PY)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    mod.init_db()
    return mod


def main():
    mod = load_main()
    from fastapi.testclient import TestClient
    client = TestClient(mod.app)
    print("🔑 視聴ページ 短いリンクとログインコード 回帰テスト")

    STRIPE = {e: {"courses": ["bunpo"], "customer_id": f"cus_{i}", "name": ""}
              for i, e in enumerate(["a@example.invalid", "b@example.invalid", "c@example.invalid", "d@example.invalid", "e@example.invalid"])}
    mod._course_fetch_from_stripe = lambda email, customer_id="": (dict(STRIPE[email], found=True) if email in STRIPE
                                                                   else {"courses": [], "customer_id": "", "name": "", "found": False})
    MAILS = []
    mod._course_send_email = lambda to, subject, body: (MAILS.append({"to": to, "subject": subject, "body": body}) or {"sent": True, "resend_id": "re_x"})
    mod._email_rate_limit = lambda *a, **k: None

    def ask(email):
        MAILS.clear()
        client.post("/api/course/login/request", json={"email": email})
        body = MAILS[-1]["body"] if MAILS else ""
        links = [l for l in body.splitlines() if "course-videos.html?t=" in l]
        code = re.search(r"\nログインコード：([0-9]{6})（7 日間有効）", body)
        return body, (links[0].split("?t=", 1)[1].strip() if links else ""), (code.group(1) if code else ""), (links[0] if links else "")

    def verify(t):
        return client.post("/api/course/login/verify", json={"token": t})

    def by_code(email, code):
        return client.post("/api/course/login/code", json={"email": email, "code": code})

    # ---- A. メール ----
    body, t, code, line = ask("a@example.invalid")
    check("A1. リンクは ?t=<16字> で、行全体が 70 字以内", bool(re.fullmatch(r"[A-Za-z0-9_-]{16}", t)) and len(line) <= 70, line)
    check("A2. 6 桁のログインコードが書いてある", bool(code), body)
    check("A3. コードと一緒に入れるメールアドレスが書いてある・コードの入れ方の案内がある",
          "メールアドレス：a@example.invalid\n" in body and "ログインコードで入る" in body and "転送するか、上のメールアドレスとログインコードを伝えて" in body, body)

    # ---- B. 短いリンク ----
    v1, v2 = verify(t), verify(t)
    check("B1. 短いリンクで入れる・同じリンクを何度でも使える", v1.status_code == 200 and v2.status_code == 200 and v1.json().get("token"), (v1.text, v2.text))
    me = client.get("/api/course/me", headers={"Authorization": "Bearer " + v1.json().get("token", "")})
    check("B2. 受け取ったセッションで /me が開ける", me.status_code == 200 and me.json().get("email") == "a@example.invalid", me.text)
    cut, fake = verify(t[:15]), verify("A" * 16)
    check("B3. 途中で切れた・でたらめなリンクは 401「途中で切れて」(コードの案内つき)",
          cut.status_code == 401 and fake.status_code == 401 and "途中で切れて" in cut.json()["detail"] and "ログインコード" in fake.json()["detail"], (cut.text, fake.text))
    check("B4. 前後のごみ (空白・改行) は除いて受ける", verify(" " + t + "\n").status_code == 200)
    conn = mod.db(); c = conn.cursor()
    c.execute("UPDATE course_login_links SET expires_ts = ? WHERE link_id = ?", (int(time.time()) - 10, t)); conn.commit(); conn.close()
    ex = verify(t)
    check("B5. 期限切れの短いリンクは 401「有効期限（7 日）」", ex.status_code == 401 and "有効期限（7 日）" in ex.json()["detail"], ex.text)

    # ---- C. 従来の長いリンク ----
    mid = mod._course_member_by_email("a@example.invalid")["id"]
    long_ok = mod._sign_session_token(mid, ttl_seconds=3600, token_type="coursemagic")
    long_old = mod._sign_session_token(mid, ttl_seconds=-10, token_type="coursemagic")
    r_ok, r_old, r_cut = verify(long_ok), verify(long_old), verify(long_ok[:60])
    check("C1. 送信済みの長いリンクも入れる", r_ok.status_code == 200, r_ok.text)
    check("C2. 長いリンクの期限切れは「有効期限」、途中で切れたものは「途中で切れて」と言い分ける",
          r_old.status_code == 401 and "有効期限" in r_old.json()["detail"] and r_cut.status_code == 401 and "途中で切れて" in r_cut.json()["detail"], (r_old.text, r_cut.text))
    check("C3. 塾生用の magic・講座のセッションはログインリンクとして使えない",
          verify(mod._sign_session_token(mid, token_type="magic")).status_code == 401 and verify(v1.json()["token"]).status_code == 401)

    # ---- D. コードで入る ----
    _, tb, cb, _ = ask("b@example.invalid")
    ok = by_code("b@example.invalid", cb)
    check("D1. 正しいコードで 30 日のセッション・/me が開ける", ok.status_code == 200 and ok.json().get("expires_in") == mod.COURSE_SESSION_TTL_SEC
          and client.get("/api/course/me", headers={"Authorization": "Bearer " + ok.json().get("token", "")}).status_code == 200, ok.text)
    zen = cb.translate(str.maketrans("0123456789", "０１２３４５６７８９"))
    v = by_code(" B@Example.invalid ", zen[:3] + " - " + zen[3:])
    check("D2. メールの大文字・空白、全角数字・区切りも受ける", v.status_code == 200, v.text)
    check("D2b. コードで入ると、そのメールの短いリンクも返す (保存できない端末の再読み込み用)", v.json().get("link") == tb, (v.json().get("link"), tb))
    wrong = str((int(cb) + 1) % 10**6).zfill(6)
    w, nob = by_code("b@example.invalid", wrong), by_code("nobody@example.invalid", cb)
    check("D3. まちがい・知らないメールは同じ 401", w.status_code == 401 and nob.status_code == 401 and w.json()["detail"] == nob.json()["detail"], (w.text, nob.text))
    check("D4. コードはセッションとして使えない・桁ちがいは 401",
          client.get("/api/course/me", headers={"Authorization": "Bearer " + cb}).status_code == 401 and by_code("b@example.invalid", cb[:5]).status_code == 401)
    _, tc, cc, _ = ask("c@example.invalid")
    wc = str((int(cc) + 7) % 10**6).zfill(6)
    for _ in range(5):
        by_code("c@example.invalid", wc)
    locked = by_code("c@example.invalid", cc)
    check("D5. 5 回まちがえるとそのコードは使えない (正しくても 401)", locked.status_code == 401, locked.text)
    check("D6. コードが止まってもリンクは使える", verify(tc).status_code == 200)
    _, _, cc2, _ = ask("c@example.invalid")
    check("D7. 新しいメールのコードは使える", by_code("c@example.invalid", cc2).status_code == 200)
    many = [by_code("b@example.invalid", wrong).status_code for _ in range(12)]
    check("D8. 同じメールで試せるのは 10 分に 10 回まで (超えたら 429)", 429 in many, many)

    # ---- E. コードは新しい 3 つまで ----
    olds = [ask("d@example.invalid") for _ in range(4)]
    first_t, first_code = olds[0][1], olds[0][2]
    check("E1. 4 通目を送ると 1 通目のコードは使えない", first_code not in [o[2] for o in olds[1:]] and by_code("d@example.invalid", first_code).status_code == 401)
    check("E2. 1 通目のリンクは期限まで使える・4 通目のコードは使える",
          verify(first_t).status_code == 200 and by_code("d@example.invalid", olds[3][2]).status_code == 200)

    # ---- E2b. お知らせメールが続いても、ログインのメールのコードは切れない ----
    _, _, cd_login, _ = ask("d@example.invalid")
    mid_d = mod._course_member_by_email("d@example.invalid")["id"]
    for _ in range(5):
        mod._course_login_how(mid_d)
    check("E2b. お知らせメールが 5 通続いても、ログインのメールのコードで入れる", by_code("d@example.invalid", cd_login).status_code == 200)

    # ---- E3. まちがいの上限は受講者ごとに 24 時間で 10 回 (新しいメールを送らせても戻らない・DB) ----
    _rl = mod._check_rate_limit_value
    mod._check_rate_limit_value = lambda *a, **k: None   # メモリの上限 (10 分に 10 回) を外して、DB の上限だけを見る
    try:
        _, _, ce, _ = ask("e@example.invalid")
        ok_e = by_code("e@example.invalid", ce)
        conn = mod.db(); c = conn.cursor(); c.execute("SELECT COUNT(*) AS n FROM course_login_code_tries WHERE member_id = (SELECT id FROM course_members WHERE email = ?)", ("e@example.invalid",))
        n_after_ok = c.fetchone()["n"]; conn.close()
        check("E3. 当たった回は数に残らない", ok_e.status_code == 200 and n_after_ok == 0, (ok_e.text, n_after_ok))
        we = str((int(ce) + 3) % 10**6).zfill(6)
        codes = []
        for i in range(10):
            if i % 4 == 0:
                _, _, ce, _ = ask("e@example.invalid")   # 攻撃者がリンクを送らせて新しい行を作っても
                we = str((int(ce) + 3) % 10**6).zfill(6)
            codes.append(by_code("e@example.invalid", we).status_code)
        _, _, ce2, _ = ask("e@example.invalid")
        lk = by_code("e@example.invalid", ce2)
        check("E4. 10 回まちがえたら、新しいメールの正しいコードでも 429 (最長 24 時間)", codes == [401] * 10 and lk.status_code == 429 and "最長 24 時間" in lk.json()["detail"], (codes, lk.text))
        _, te, _, _ = ask("e@example.invalid")
        check("E5. 止まってもリンクでは入れる", verify(te).status_code == 200)
    finally:
        mod._check_rate_limit_value = _rl

    # ---- F. お知らせメール ----
    how = mod._course_login_how(mid)
    m = re.search(r"\?t=([A-Za-z0-9_-]+)\n・リンクが開けないとき：.*メールアドレス（([^）]+)）とログインコード ([0-9]{6})", how)
    check("F1. お知らせの「視聴はこちら」も短いリンク＋コード＋入れるメールアドレス", bool(m) and len(m.group(1)) == 16 and m.group(2) == "a@example.invalid", how)
    if m:
        check("F2. そのリンクとコードで入れる", verify(m.group(1)).status_code == 200 and by_code("a@example.invalid", m.group(3)).status_code == 200)
    conn = mod.db(); c = conn.cursor(); c.execute("ALTER TABLE course_login_links RENAME TO course_login_links_x"); conn.commit(); conn.close()
    try:
        fb = mod._course_new_login(mid)
    finally:
        conn = mod.db(); c = conn.cursor(); c.execute("ALTER TABLE course_login_links_x RENAME TO course_login_links"); conn.commit(); conn.close()
    check("F3. 台帳に書けないときは従来の長いリンクに戻る (コードなし)・そのリンクで入れる",
          fb["code"] is None and len(fb["url"].split("?t=", 1)[1]) > 60 and verify(fb["url"].split("?t=", 1)[1]).status_code == 200, fb)
    # 実際の受講者向けのお知らせメール (月額講座の新着) の本文にも短いリンクが入るか: 送信の関数を通す
    src = open(MAIN_PY, encoding="utf-8").read()
    check("F4. ログインの印を直接作るのは予備の 1 か所だけ (お知らせメールはすべて _course_login_how)",
          src.count('token_type="coursemagic")') == 1 and src.count("_course_login_how(") >= 9, src.count('token_type="coursemagic")'))

    # ---- G. メールの HTML ----
    html = mod._course_autolink(mod.__dict__.get("_esc_test", lambda s: s)("下のリンク\nhttps://example.invalid/course-videos.html?t=AbC-_123456789xy\n開いた端末では（https://lin.ee/ZHlrRjh）"))
    check("G1. URL を <a href> にする・日本語や括弧は吸い込まない",
          '<a href="https://example.invalid/course-videos.html?t=AbC-_123456789xy"' in html and 'href="https://lin.ee/ZHlrRjh"' in html and "）</a>" not in html, html)
    check("G2. エスケープ済みの &amp; を含む URL も 1 本のリンクにする",
          'href="https://example.invalid/x?a=1&amp;b=2"' in mod._course_autolink("https://example.invalid/x?a=1&amp;b=2 です"))

    # ---- H. 視聴ページ ----
    page = open(os.path.join(REPO, "course-videos.html"), encoding="utf-8").read()
    check("H0. 転送されたメールなら保護者のアドレスを入れる、と書いてある", "転送した方（保護者の方）のアドレス" in page)
    check("H1. コードで入る欄があり /api/course/login/code を呼ぶ", 'id="codeForm"' in page and "/api/course/login/code" in page and 'autocomplete="one-time-code"' in page)
    check("H2. 保存できない端末はメモリに持ち、案内を出す", "memToken" in page and 'id="storageNote"' in page and "return localStorage.getItem(TOKEN_KEY) === tok" in page)
    check("H3. 途中で切れたリンク (?t= が空・短い) の案内がある", "params.has('t') && t.length < 16" in page and "途中で切れている" in page)
    check("H4. 通信・表示の失敗ではログインを消さない (401/403 のときだけ消す)",
          "if (err.status === 401 || err.status === 403) {   // 本当にログインが無効なときだけ消す" in page and "showRetry(" in page)
    check("H5. JSON でない返事 (フィルタのページ) を言い分ける", "ef.filtered = true" in page and "フィルタ" in page)

    print()
    if FAILURES:
        print(f"❌ {len(FAILURES)} 件失敗: {FAILURES}")
        sys.exit(1)
    print("✅ 全件 OK")


if __name__ == "__main__":
    main()
