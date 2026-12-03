#!/usr/bin/env python3
"""❓ 動画の質問 (2026-12-03 塾長の決定)。

通塾生が塾生アプリのメッセージで「授業動画で分からなかった所」を質問 → AI担任 (管理者トークン) が答える →
難しいものは塾長へ回す (塾長へ LINE・無ければメール)。CEO に「❓ 未対応 N件・🙋 塾長へ回された M件」。

固定する性質 (一時 SQLite・外部通信なし・LINE API とメールは偽物・生徒名とメールは架空 = 公開リポジトリ):
  [1] 生徒の送信で q_status='open'・video_title / video_at_sec が残る
  [2] AI の返信 (answered_by='ai'・reply_to_id) で ai_answered・返信行に reply_to_id
  [3] 塾長の返信 (既定 ceo) で closed
  [4] 別の生徒の質問・塾長の送信を reply_to_id に指す / 一斉送信に reply_to_id / answered_by の誤り → 400 (行を作らない)
  [5] escalate: escalated・担当 ceo・生徒へアプリ内 1 通 (reply_to_id・escalate_notice・返信の数に入れない)・
      LINE 連携済みの生徒へ LINE・塾長へ LINE (userId 未設定ならメール)・2 回目は already で何も送らない・閉じた質問は 409
  [6] status で closed / open・それ以外は 400
  [7] 一覧と件数の要約: 旧データ (q_status NULL) は open に数えない・status=all には出る (legacy)・student_id で絞る・
      添付の有無と URL・GET /api/admin/messages の question_counts と inquiries[].q_status
  [8] AI の返信は escalated / closed を下げない
  [9] AIなし枠 (ai_disabled=1) の通塾生も送信できる (許可リストの中)
  [10] 塾長 LINE の登録コード: 「塾長通知 NNNNNN」で userId を kv に保存・1 回だけ・期限・間違い 5 回で無効・
       生徒の連携コード (24 字) は今までどおり生徒に連携され、塾長の userId にならない・塾長のコードは生徒の連携に入らない・
       env OWNER_LINE_USER_ID が優先・status は userId を返さない
  [11] 添付は GET /api/admin/messages/{id}/attachment で取れる (AI担任が写真を見る)
  [12] 管理 API は管理者だけ (401)
  [14] 同じ質問の escalate が同時に 2 回来ても送るのは 1 回 (状態の条件つき更新)
  [15] 塾長 LINE の再配送 (登録済みの相手から同じ形) は「設定済み」と返す
  [16] 申込の問い合わせ (course-inquiry) は q_status NULL・質問の数に入らない・kind='inquiry'
  [17] LINE の「質問 …」: 通塾生は open・通塾生でない人は NULL
  [18] 在籍中でない生徒 (退塾・削除) の質問は数えない・一斉送信の行も数えない
  [19] 起動時の列の追加が飛んだ DB でも、生徒の送信・個別/一斉送信・受信箱・管理の一覧・LINE の質問が 500 にならない (質問 API は 503)
  [20] メッセージの数式は単独の $ を区切りにしない (class.html・mypage.js)
  [13] CI (server-tests.yml) に登録

実行:
    python3 scripts/health_check/test_video_questions.py
    # exit 0 = PASS / 1 = FAIL
"""
import base64
import datetime
import hashlib
import hmac
import importlib.util
import json
import os
import sys
import tempfile
import time

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MAIN_PY = os.path.join(REPO, "server", "main.py")
CI_YML = os.path.join(REPO, ".github", "workflows", "server-tests.yml")
sys.path.insert(0, os.path.join(REPO, "server"))
FAILURES = []

OWNER = "U" + "o" * 32      # 塾長の LINE (架空)
CHILD = "U" + "c" * 32      # 生徒の LINE (架空)
STRANGER = "U" + "x" * 32   # 知らない人の LINE (架空)
PNG = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * 64).decode()


def check(label, cond, detail=""):
    print(f"  {'✅' if cond else '❌'} {label}" + (f"  — {str(detail)[:400]}" if (detail and not cond) else ""))
    if not cond:
        FAILURES.append(label)


def load_main():
    tmpdb = os.path.join(tempfile.mkdtemp(prefix="video_q_"), "test.db")
    os.environ.update({
        "DB_PATH": tmpdb,
        "DATABASE_URL": "",   # ★空にしないと本番 Postgres を見る
        "STRIPE_SECRET_KEY": "",
        "MONITORING_ENABLED": "0",
        "POST_DEPLOY_SMOKE_ENABLED": "0",
        "EXAM_QUESTIONS_ENABLED": "0",
        "RESEND_API_KEY": "",
        "ANTHROPIC_API_KEY": "",
        "BASE_URL": "https://example.invalid",
    })
    os.environ.pop("OWNER_LINE_USER_ID", None)
    spec = importlib.util.spec_from_file_location("aijuku_main_video_q", MAIN_PY)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    mod.init_db()
    return mod


def admin_token(mod, hours=1):
    exp = int((datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=hours)).timestamp())
    sig = hmac.new(mod.MAGIC_LINK_SECRET.encode(), f"admin.{exp}".encode(), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode(f"admin.{exp}.{sig}".encode()).decode().rstrip("=")


_N = [0]


def mk(mod, line_user_id=None, ai_disabled=0, grade="高2", plan="student_addon", status="paid"):
    _N[0] += 1
    n = _N[0]
    conn = mod.db(); c = conn.cursor()
    c.execute("INSERT INTO students (name, email, status, plan, grade, ai_disabled, line_user_id) "
              "VALUES (?,?,?,?,?,?,?) RETURNING id",
              (f"架空 生徒{n:02d}", f"video-q-{n:02d}@example.invalid", status, plan, grade,
               ai_disabled, line_user_id))
    sid = c.fetchone()["id"]
    conn.commit(); conn.close()
    return sid


def one(mod, sql, params=()):
    conn = mod.db(); c = conn.cursor()
    c.execute(sql, params)
    r = c.fetchone()
    conn.close()
    return dict(r) if r else None


def rows(mod, sql, params=()):
    conn = mod.db(); c = conn.cursor()
    c.execute(sql, params)
    r = [dict(x) for x in c.fetchall()]
    conn.close()
    return r


class FakeLine:
    def __init__(self, ok=True):
        self.calls, self.ok = [], ok

    def __call__(self, endpoint, body):
        self.calls.append((endpoint, body))
        return self.ok

    def pushes_to(self, uid):
        return [m.get("text") for e, b in self.calls if e == "message/push" and b.get("to") == uid
                for m in (b.get("messages") or [])]

    def replies(self):
        return [m.get("text") for e, b in self.calls if e == "message/reply" for m in (b.get("messages") or [])]


_EV = [0]


def line_send(mod, fake, uid, text):
    fake.calls.clear()
    _EV[0] += 1
    mod._handle_line_event({"type": "message", "replyToken": f"rt-{_EV[0]}", "webhookEventId": f"ev-{_EV[0]}",
                            "source": {"type": "user", "userId": uid}, "message": {"type": "text", "text": text}})
    return fake.replies()


def main():
    print("== 動画の質問 ==")
    mod = load_main()
    from fastapi.testclient import TestClient
    client = TestClient(mod.app)
    H = {"Authorization": f"Bearer {admin_token(mod)}"}
    fake = FakeLine()
    mod._line_api_call = fake
    mod.LINE_CHANNEL_ACCESS_TOKEN = "test-token"
    mod._line_quota_status = lambda force=False: None   # LINE の通数は見に行かない
    mails = []
    mod._send_message_email = lambda to, subject, body, student_name=None: (mails.append((to, subject, body)) or {"sent": True})

    def stoken(sid):
        return {"Authorization": "Bearer " + mod._sign_session_token(sid)}

    a = mk(mod, line_user_id=CHILD)
    b = mk(mod)
    lite = mk(mod, ai_disabled=1)

    def ask(sid, **kw):
        body = {"subject": kw.pop("subject", "動画の質問：テスト動画A"), "body": kw.pop("body", "12分あたりの式変形が分かりません $x^2$")}
        body.update(kw)
        r = client.post("/api/student/messages/send", json=body, headers=stoken(sid))
        return r

    # [1] 生徒の送信
    print("[1] 生徒の送信で open")
    r = ask(a, video_title="テスト動画A", video_at_sec=725, attachment_filename="q.png",
            attachment_mime="image/png", attachment_data_b64=PNG)
    check("送信 200", r.status_code == 200, r.text)
    q1 = r.json().get("message_id")
    row = one(mod, "SELECT * FROM messages WHERE id = ?", (q1,))
    check("q_status=open", row and row["q_status"] == "open", row)
    check("video_title / video_at_sec", row and row["video_title"] == "テスト動画A" and row["video_at_sec"] == 725, row)
    check("q_updated_at が入る", row and row["q_updated_at"], row)

    # [9] AIなし枠
    print("[9] AIなし枠の通塾生も送れる")
    r = ask(lite, body="AIなし枠からの質問")
    check("AIなし枠 200", r.status_code == 200, r.text)
    q_lite = r.json().get("message_id")
    check("AIなし枠も open", one(mod, "SELECT q_status FROM messages WHERE id=?", (q_lite,))["q_status"] == "open")
    check("/api/student/messages/send は許可リストのまま", "/api/student/messages/send" in mod._AI_DISABLED_ALLOWED_EXACT)

    # [11] 添付
    print("[11] 管理側から添付を取れる")
    r = client.get(f"/api/admin/messages/{q1}/attachment", headers=H)
    check("添付 200・image/png", r.status_code == 200 and r.headers.get("content-type", "").startswith("image/png"), r.status_code)

    # [2] AI の返信
    print("[2] AI の返信で ai_answered")
    n_before = one(mod, "SELECT COUNT(*) AS n FROM messages")["n"]
    r = client.post("/api/admin/messages/send", headers=H, json={
        "target": "student", "student_id": a, "subject": "Re: 動画の質問", "body": "式変形はこうです $a+b$",
        "send_email": False, "reply_to_id": q1, "answered_by": "ai"})
    check("AI 返信 200", r.status_code == 200, r.text)
    check("応答 question_status=ai_answered", r.json().get("question_status") == "ai_answered", r.json())
    row = one(mod, "SELECT q_status, q_assignee FROM messages WHERE id=?", (q1,))
    check("元の質問 ai_answered・担当 ai", row["q_status"] == "ai_answered" and row["q_assignee"] == "ai", row)
    rep = one(mod, "SELECT * FROM messages WHERE reply_to_id=? AND sender_type='admin' ORDER BY id DESC", (q1,))
    check("返信行に reply_to_id", rep and rep["recipient_id"] == a and rep["q_status"] is None, rep)
    check("行は 1 つだけ増える", one(mod, "SELECT COUNT(*) AS n FROM messages")["n"] == n_before + 1)

    # [3] 塾長の返信
    print("[3] 塾長の返信で closed")
    q2 = ask(a, body="2問目").json()["message_id"]
    r = client.post("/api/admin/messages/send", headers=H, json={
        "target": "student", "student_id": a, "body": "塾長の答え", "send_email": False, "reply_to_id": q2})
    check("塾長返信 200・closed", r.status_code == 200 and r.json().get("question_status") == "closed", r.text)
    row = one(mod, "SELECT q_status, q_assignee FROM messages WHERE id=?", (q2,))
    check("元の質問 closed・担当 ceo", row["q_status"] == "closed" and row["q_assignee"] == "ceo", row)

    # [4] 400 の場合
    print("[4] 返信先の誤りは 400")
    qb = ask(b, body="生徒Bの質問").json()["message_id"]
    n_before = one(mod, "SELECT COUNT(*) AS n FROM messages")["n"]
    r = client.post("/api/admin/messages/send", headers=H, json={
        "target": "student", "student_id": a, "body": "x", "send_email": False, "reply_to_id": qb})
    check("別の生徒の質問 → 400", r.status_code == 400, r.text)
    r = client.post("/api/admin/messages/send", headers=H, json={
        "target": "student", "student_id": a, "body": "x", "send_email": False, "reply_to_id": rep["id"]})
    check("塾長の送信を指す → 400", r.status_code == 400, r.text)
    r = client.post("/api/admin/messages/send", headers=H, json={
        "target": "broadcast", "broadcast_filter": "all", "body": "x", "send_email": False, "reply_to_id": q1})
    check("一斉送信に reply_to_id → 400", r.status_code == 400, r.text)
    r = client.post("/api/admin/messages/send", headers=H, json={
        "target": "student", "student_id": a, "body": "x", "send_email": False, "reply_to_id": q1, "answered_by": "bot"})
    check("answered_by の誤り → 400", r.status_code == 400, r.text)
    check("400 では行を作らない", one(mod, "SELECT COUNT(*) AS n FROM messages")["n"] == n_before)
    check("生徒Bの質問は open のまま", one(mod, "SELECT q_status FROM messages WHERE id=?", (qb,))["q_status"] == "open")

    # [5] escalate (塾長の LINE 未設定 → メール)
    print("[5] 塾長へ回す")
    q3 = ask(a, subject="動画の質問：テスト動画B", body="難しい質問").json()["message_id"]
    fake.calls.clear(); mails.clear()
    os.environ["DAILY_SNS_TO_EMAIL"] = "owner@example.invalid"
    mod.RESEND_API_KEY = "re_test"
    r = client.post(f"/api/admin/questions/{q3}/escalate", headers=H, json={"reason": "図が必要"})
    check("escalate 200", r.status_code == 200, r.text)
    j = r.json()
    row = one(mod, "SELECT q_status, q_assignee, q_escalate_reason FROM messages WHERE id=?", (q3,))
    check("escalated・担当 ceo・理由", row["q_status"] == "escalated" and row["q_assignee"] == "ceo" and row["q_escalate_reason"] == "図が必要", row)
    notes = rows(mod, "SELECT * FROM messages WHERE reply_to_id=? AND sender_type='admin'", (q3,))
    check("生徒へアプリ内 1 通 (escalate_notice・既定の文)", len(notes) == 1 and notes[0]["q_status"] == "escalate_notice"
          and notes[0]["recipient_id"] == a and "先生が確認して返します" in notes[0]["body"], notes)
    check("生徒 (連携済み) へ LINE 1 通", len(fake.pushes_to(CHILD)) == 1 and j.get("student_line") == "sent", (fake.calls, j))
    check("塾長の LINE 未設定 → メール", j.get("owner_notify") == "email" and len(mails) == 1, (j, mails))
    check("塾長への文に学年・件名・理由・CEO の URL", mails and "（高2）" in mails[0][2] and "テスト動画B" in mails[0][2]
          and "図が必要" in mails[0][2] and "ceo.html" in mails[0][2], mails)
    check("塾長への文に生徒名を書かない", mails and "架空" not in mails[0][2], mails)
    fake.calls.clear(); mails.clear()
    r = client.post(f"/api/admin/questions/{q3}/escalate", headers=H, json={"reason": "もう一度"})
    check("2 回目は already・何も送らない", r.status_code == 200 and r.json().get("already") is True and not fake.calls and not mails, r.text)
    check("知らせの行は増えない", len(rows(mod, "SELECT id FROM messages WHERE reply_to_id=?", (q3,))) == 1)
    r = client.post(f"/api/admin/questions/{q3}/escalate", headers=H, json={"reason": ""})
    check("理由なし → 400", r.status_code == 400, r.text)
    r = client.post(f"/api/admin/questions/{q2}/escalate", headers=H, json={"reason": "x"})
    check("済みの質問 → 409", r.status_code == 409, r.text)
    r = client.post(f"/api/admin/questions/{rep['id']}/escalate", headers=H, json={"reason": "x"})
    check("質問でない行 → 404", r.status_code == 404, r.text)
    # LINE 未連携の生徒・塾長は LINE 設定済み
    mod._kv_set("owner_line_user_id", OWNER)
    fake.calls.clear(); mails.clear()
    r = client.post(f"/api/admin/questions/{qb}/escalate", headers=H, json={"reason": "B の理由", "student_note": "少し待ってね"})
    j = r.json()
    check("未連携の生徒は LINE なし", j.get("student_line") is None and not fake.pushes_to(CHILD), j)
    check("塾長へ LINE", j.get("owner_notify") == "line" and len(fake.pushes_to(OWNER)) == 1 and not mails, (j, fake.calls))
    check("塾長の LINE の文", fake.pushes_to(OWNER) and fake.pushes_to(OWNER)[0].startswith("🙋 塾長へ回された質問：")
          and "B の理由" in fake.pushes_to(OWNER)[0], fake.pushes_to(OWNER))
    check("student_note を使う", one(mod, "SELECT body FROM messages WHERE reply_to_id=?", (qb,))["body"] == "少し待ってね")
    # 塾長の LINE が失敗 → メール
    fake.ok = False; fake.calls.clear(); mails.clear()
    q4 = ask(b, body="LINE 失敗の確認").json()["message_id"]
    j = client.post(f"/api/admin/questions/{q4}/escalate", headers=H, json={"reason": "r", "notify_student": False}).json()
    check("LINE 失敗 → メール", j.get("owner_notify") == "email" and len(mails) == 1, j)
    check("notify_student=false は生徒への行なし", not rows(mod, "SELECT id FROM messages WHERE reply_to_id=?", (q4,)))
    fake.ok = True

    # [8] AI の返信は escalated / closed を下げない
    print("[8] AI の返信で塾長の手元から消えない")
    r = client.post("/api/admin/messages/send", headers=H, json={
        "target": "student", "student_id": a, "body": "AI の補足", "send_email": False, "reply_to_id": q3, "answered_by": "ai"})
    check("escalated のまま", r.status_code == 200 and one(mod, "SELECT q_status FROM messages WHERE id=?", (q3,))["q_status"] == "escalated", r.text)
    client.post("/api/admin/messages/send", headers=H, json={
        "target": "student", "student_id": a, "body": "AI の補足2", "send_email": False, "reply_to_id": q2, "answered_by": "ai"})
    check("closed のまま", one(mod, "SELECT q_status FROM messages WHERE id=?", (q2,))["q_status"] == "closed")

    # [6] status
    print("[6] 手で済みにする")
    r = client.post(f"/api/admin/questions/{q_lite}/status", headers=H, json={"status": "closed"})
    check("closed 200", r.status_code == 200 and one(mod, "SELECT q_status FROM messages WHERE id=?", (q_lite,))["q_status"] == "closed", r.text)
    r = client.post(f"/api/admin/questions/{q_lite}/status", headers=H, json={"status": "open"})
    check("open に戻せる", r.status_code == 200 and one(mod, "SELECT q_status FROM messages WHERE id=?", (q_lite,))["q_status"] == "open", r.text)
    r = client.post(f"/api/admin/questions/{q_lite}/status", headers=H, json={"status": "ai_answered"})
    check("それ以外 → 400", r.status_code == 400, r.text)
    r = client.post("/api/admin/questions/999999/status", headers=H, json={"status": "closed"})
    check("無い質問 → 404", r.status_code == 404, r.text)

    # [7] 一覧と要約 (旧データ)
    print("[7] 一覧と件数")
    conn = mod.db(); c = conn.cursor()
    c.execute("INSERT INTO messages (sender_type, sender_id, recipient_type, subject, body, sent_via) VALUES ('student', ?, 'admin', '旧', '旧データの問い合わせ', 'in_app') RETURNING id", (b,))
    legacy = c.fetchone()["id"]
    conn.commit(); conn.close()
    exp_open = one(mod, "SELECT COUNT(*) AS n FROM messages WHERE sender_type='student' AND recipient_type='admin' AND q_status='open'")["n"]
    exp_esc = one(mod, "SELECT COUNT(*) AS n FROM messages WHERE sender_type='student' AND recipient_type='admin' AND q_status='escalated'")["n"]
    r = client.get("/api/admin/questions", headers=H)
    j = r.json()
    check("既定 status=open", r.status_code == 200 and j.get("status") == "open" and all(i["status"] == "open" for i in j["items"]), j)
    check("要約 {open, escalated}", j.get("summary") == {"open": exp_open, "escalated": exp_esc}, (j.get("summary"), exp_open, exp_esc))
    check("旧データは open に出ない", legacy not in [i["id"] for i in j["items"]])
    ja = client.get("/api/admin/questions?status=all&limit=200", headers=H).json()
    leg = [i for i in ja["items"] if i["id"] == legacy]
    check("status=all には legacy で出る", leg and leg[0]["status"] == "legacy", leg)
    ji = client.get("/api/admin/questions?status=ai_answered", headers=H).json()
    it = [i for i in ji["items"] if i["id"] == q1]
    check("ai_answered の項目 (動画・添付・返信の数)", it and it[0]["video_title"] == "テスト動画A" and it[0]["video_at_sec"] == 725
          and it[0]["has_attachment"] and it[0]["attachment"]["url"] == f"/api/admin/messages/{q1}/attachment"
          and it[0]["reply_count"] == 1 and it[0]["last_reply_at"] and it[0]["grade"] == "高2", it)
    je = client.get("/api/admin/questions?status=escalated", headers=H).json()
    e3 = [i for i in je["items"] if i["id"] == q3]
    check("escalate の知らせは返信の数に入れない (AI の補足 1 つだけ)", e3 and e3[0]["reply_count"] == 1 and e3[0]["escalate_reason"] == "図が必要", e3)
    jb = client.get(f"/api/admin/questions?status=all&student_id={b}", headers=H).json()
    check("student_id で絞る", jb["items"] and all(i["student_id"] == b for i in jb["items"]), jb)
    check("status の誤り → 400", client.get("/api/admin/questions?status=bogus", headers=H).status_code == 400)
    jm = client.get("/api/admin/messages", headers=H).json()
    check("GET /api/admin/messages に question_counts", jm.get("question_counts") == {"open": exp_open, "escalated": exp_esc}, jm.get("question_counts"))
    inq = {i["id"]: i for i in jm.get("inquiries", [])}
    check("inquiries に q_status (旧データは None)", inq.get(q1, {}).get("q_status") == "ai_answered" and legacy in inq and inq[legacy]["q_status"] is None)
    jme = client.get("/api/messages/me", headers=stoken(a)).json()
    mine = {m["id"]: m for m in jme.get("messages", [])}
    check("生徒の受信箱: 自分の質問の状態・返信の reply_to_id", mine.get(q3, {}).get("q_status") == "escalated"
          and mine.get(rep["id"], {}).get("reply_to_id") == q1, mine.get(q3))

    # [12] 管理者だけ
    print("[12] 管理 API は管理者だけ")
    for meth, path, body in (("get", "/api/admin/questions", None), ("post", f"/api/admin/questions/{q1}/escalate", {"reason": "x"}),
                             ("post", f"/api/admin/questions/{q1}/status", {"status": "closed"}),
                             ("post", "/api/admin/owner-line/code", None), ("get", "/api/admin/owner-line/status", None)):
        rr = getattr(client, meth)(path, json=body) if body is not None else getattr(client, meth)(path)
        check(f"{path} 無認証 → 401", rr.status_code == 401, rr.status_code)
        rr = getattr(client, meth)(path, json=body, headers=stoken(a)) if body is not None else getattr(client, meth)(path, headers=stoken(a))
        check(f"{path} 生徒のトークン → 401/403", rr.status_code in (401, 403), rr.status_code)

    # [10] 塾長 LINE の登録コード
    print("[10] 塾長 LINE の登録コード")
    mod._kv_set("owner_line_user_id", "")
    st = client.get("/api/admin/owner-line/status", headers=H).json()
    check("未設定", st.get("configured") is False and st.get("source") is None, st)
    r = client.post("/api/admin/owner-line/code", headers=H)
    code = r.json().get("code")
    check("コード発行 (6 桁・送る文)", r.status_code == 200 and code and len(code) == 6 and r.json().get("text_to_send") == f"塾長通知 {code}", r.text)
    check("kv にコードそのものを持たない", code not in (mod._kv_get("owner_line_bind_code") or ""))
    wrong = f"{(int(code) + 1) % 1000000:06d}"
    rep_txt = line_send(mod, fake, OWNER, f"塾長通知 {wrong}")
    check("違うコード → 無効の返事・未設定のまま", rep_txt and "無効" in rep_txt[0] and not mod._owner_line_user_id(), rep_txt)
    rep_txt = line_send(mod, fake, OWNER, f"塾長通知　{code}".replace(code, "".join(chr(ord(ch) + 0xFEE0) for ch in code)))
    check("全角の数字でも登録できる", rep_txt and "塾長への通知を設定しました" in rep_txt[0] and mod._owner_line_user_id() == OWNER, rep_txt)
    st = client.get("/api/admin/owner-line/status", headers=H).json()
    check("status は configured・userId を返さない", st.get("configured") is True and st.get("source") == "app" and OWNER not in json.dumps(st), st)
    rep_txt = line_send(mod, fake, STRANGER, f"塾長通知 {code}")
    check("2 回目は使えない (1 回だけ)", rep_txt and "無効" in rep_txt[0] and mod._owner_line_user_id() == OWNER, rep_txt)
    # 期限切れ
    code2 = client.post("/api/admin/owner-line/code", headers=H).json()["code"]
    stt = json.loads(mod._kv_get("owner_line_bind_code")); stt["exp"] = time.time() - 1
    mod._kv_set("owner_line_bind_code", json.dumps(stt))
    rep_txt = line_send(mod, fake, STRANGER, f"塾長通知 {code2}")
    check("期限切れ → 無効", rep_txt and "無効" in rep_txt[0] and mod._owner_line_user_id() == OWNER, rep_txt)
    # 間違い 5 回で無効
    code3 = client.post("/api/admin/owner-line/code", headers=H).json()["code"]
    bad3 = f"{(int(code3) + 7) % 1000000:06d}"
    for _ in range(5):
        line_send(mod, fake, STRANGER, f"塾長通知 {bad3}")
    rep_txt = line_send(mod, fake, STRANGER, f"塾長通知 {code3}")
    check("間違い 5 回のあとは正しいコードも無効", rep_txt and "無効" in rep_txt[0] and mod._owner_line_user_id() == OWNER, rep_txt)
    # 生徒の連携コードとの混線なし
    stu = mk(mod)
    scode = mod._create_line_link_token(stu)
    rep_txt = line_send(mod, fake, CHILD + "2", scode)
    check("生徒の連携コードは生徒に連携される", one(mod, "SELECT line_user_id FROM students WHERE id=?", (stu,))["line_user_id"] == CHILD + "2", rep_txt)
    check("生徒の連携で塾長の userId は変わらない", mod._owner_line_user_id() == OWNER)
    code4 = client.post("/api/admin/owner-line/code", headers=H).json()["code"]
    stu2 = mk(mod)
    rep_txt = line_send(mod, fake, STRANGER, f"塾長通知 {code4}")
    check("塾長のコードは生徒に連携しない", not rows(mod, "SELECT id FROM students WHERE line_user_id=?", (STRANGER,))
          and one(mod, "SELECT line_user_id FROM students WHERE id=?", (stu2,))["line_user_id"] in (None, ""), rep_txt)
    check("塾長のコードで塾長が付け替わる (新しいコードを発行した塾長の操作)", mod._owner_line_user_id() == STRANGER)
    check("「塾長通知」を含むふつうの文は反応しない", line_send(mod, fake, CHILD, "塾長通知 の設定はどこですか") == [])
    check("_line_code_candidate は塾長のコードを生徒のコードと見ない", mod._line_code_candidate(f"塾長通知 {code4}") == "")
    # env が優先
    os.environ["OWNER_LINE_USER_ID"] = OWNER
    check("env OWNER_LINE_USER_ID が優先", mod._owner_line_user_id() == OWNER)
    st = client.get("/api/admin/owner-line/status", headers=H).json()
    check("status source=env", st.get("source") == "env", st)
    os.environ.pop("OWNER_LINE_USER_ID", None)

    # [14] escalate の同時 2 回
    print("[14] escalate を同時に 2 回")
    q5 = ask(a, body="同時に回す質問").json()["message_id"]
    fake.calls.clear(); mails.clear()
    r1 = client.post(f"/api/admin/questions/{q5}/escalate", headers=H, json={"reason": "1 回目"})
    real_row = mod._question_row

    def stale_row(c, qid):   # 2 回目が「まだ open」と読んだ瞬間を再現する
        r = real_row(c, qid)
        if not r:
            return r
        d = dict(r); d["q_status"] = "open"
        return d
    mod._question_row = stale_row
    r2 = client.post(f"/api/admin/questions/{q5}/escalate", headers=H, json={"reason": "2 回目"})
    mod._question_row = real_row
    check("1 回目は送る・2 回目は already", r1.json().get("already") is False and r2.status_code == 200 and r2.json().get("already") is True, (r1.text, r2.text))
    check("塾長への知らせは 1 回・生徒への行は 1 つ・理由は 1 回目のまま",
          len(fake.pushes_to(mod._owner_line_user_id())) + len(mails) == 1 and len(fake.pushes_to(CHILD)) == 1
          and len(rows(mod, "SELECT id FROM messages WHERE reply_to_id=?", (q5,))) == 1
          and one(mod, "SELECT q_escalate_reason FROM messages WHERE id=?", (q5,))["q_escalate_reason"] == "1 回目",
          (fake.calls, mails))

    # [15] 塾長 LINE の再配送
    print("[15] 塾長 LINE の再配送")
    mod._kv_set("owner_line_user_id", "")
    c5 = client.post("/api/admin/owner-line/code", headers=H).json()["code"]
    first = line_send(mod, fake, OWNER, f"塾長通知 {c5}")
    again = line_send(mod, fake, OWNER, f"塾長通知 {c5}")
    check("1 回目は設定・同じ相手から同じ形の再配送は「設定済み」", first and "設定しました" in first[0] and again and "設定済み" in again[0]
          and "無効" not in again[0] and mod._owner_line_user_id() == OWNER, (first, again))
    other = line_send(mod, fake, STRANGER, f"塾長通知 {c5}")
    check("別の相手は「無効」", other and "無効" in other[0] and mod._owner_line_user_id() == OWNER, other)
    client.post("/api/admin/owner-line/code", headers=H)
    raw_before = mod._kv_get("owner_line_bind_code")
    check("書き換え済みの値に対しては条件つき書き換えが効かない (古い内容で上書きしない)",
          mod._kv_cas("owner_line_bind_code", "古い値", "") is False and mod._kv_get("owner_line_bind_code") == raw_before)

    def counts():
        return client.get("/api/admin/questions?limit=1", headers=H).json()["summary"]

    # [16] 申込の問い合わせ
    print("[16] 申込の問い合わせ")
    before = counts()
    r = client.post("/api/student/course-inquiry", headers=stoken(b), json={"course": "kokuritsu_nankan", "note": "申込したい"})
    check("申込 200", r.status_code == 200, r.text)
    inq_row = one(mod, "SELECT id, q_status FROM messages WHERE sender_type='student' AND sender_id=? ORDER BY id DESC", (b,))
    check("申込の行は q_status NULL", inq_row and inq_row["q_status"] is None, inq_row)
    check("質問の数に入らない", counts() == before, (counts(), before))
    jm = client.get("/api/admin/messages", headers=H).json()
    inq = {i["id"]: i for i in jm.get("inquiries", [])}
    check("kind='inquiry'・加入済みでない (CEO が申込の未対応として別に数える)", inq.get(inq_row["id"], {}).get("kind") == "inquiry"
          and inq[inq_row["id"]]["is_already_enrolled"] is False and inq.get(q1, {}).get("kind") == "question", inq.get(inq_row["id"]))
    ceo_js = open(os.path.join(REPO, "ceo.js"), encoding="utf-8").read()
    check("ceo.js: 申込の未対応は「加入済みでない」で別に数える", "inqPendingN = inquiries.filter(q => !isQ(q) && !q.is_already_enrolled)" in ceo_js)

    # [17] LINE の質問
    print("[17] LINE の「質問 …」")
    nt = mk(mod, line_user_id="U" + "n" * 32, plan=None)
    line_send(mod, fake, "U" + "n" * 32, "質問 通塾生でない人の質問です")
    r_nt = one(mod, "SELECT q_status, sent_via FROM messages WHERE sender_id=? ORDER BY id DESC", (nt,))
    check("通塾生でない人は NULL", r_nt and r_nt["sent_via"] == "line" and r_nt["q_status"] is None, r_nt)
    line_send(mod, fake, CHILD, "質問 通塾生の LINE の質問です")
    r_t = one(mod, "SELECT q_status, sent_via FROM messages WHERE sender_id=? AND sent_via='line' ORDER BY id DESC", (a,))
    check("通塾生は open", r_t and r_t["q_status"] == "open", r_t)

    # [18] 在籍中の生徒だけ・一斉送信は数えない
    print("[18] 数えるのは在籍中の生徒の質問だけ")
    gone = mk(mod)
    gq = ask(gone, body="やめる前の質問").json()["message_id"]
    gone2 = mk(mod)
    gq2 = ask(gone2, body="消される前の質問").json()["message_id"]
    base = counts()
    conn = mod.db(); c = conn.cursor()
    c.execute("UPDATE students SET status='canceled' WHERE id=?", (gone,))
    c.execute("DELETE FROM students WHERE id=?", (gone2,))
    conn.commit(); conn.close()
    after = counts()
    check("退塾・削除の生徒の open は数えない", after["open"] == base["open"] - 2, (base, after))
    lst = [i["id"] for i in client.get("/api/admin/questions?status=open&limit=200", headers=H).json()["items"]]
    check("open の一覧にも出ない", gq not in lst and gq2 not in lst)
    check("status=all には残る", gq in [i["id"] for i in client.get("/api/admin/questions?status=all&limit=200", headers=H).json()["items"]])
    before = counts()
    r = client.post("/api/admin/messages/send", headers=H, json={"target": "broadcast", "broadcast_filter": "all", "body": "一斉のお知らせ", "send_email": False})
    check("一斉送信 200・数えに入らない", r.status_code == 200 and counts() == before, (r.text, counts(), before))
    check("一斉送信の行は q_status NULL", all(x["q_status"] is None for x in rows(mod, "SELECT q_status FROM messages WHERE broadcast_group_id IS NOT NULL")))

    # [20] 数式の区切り
    print("[20] 数式は単独の $ を区切りにしない")
    import re as _re
    cls = open(os.path.join(REPO, "class.html"), encoding="utf-8").read()
    mpj = open(os.path.join(REPO, "mypage.js"), encoding="utf-8").read()
    blk_c = cls[cls.index("var MSG_MATH_DELIMS"):cls.index("async function loadMessages")]
    blk_m = mpj[mpj.index("function _msgApplyMath"):mpj.index("async function loadMyMessages")]
    check("class.html のメッセージの区切りに単独の $ が無い", "left: '$'," not in blk_c and "left: '$$'" in blk_c, blk_c)
    check("mypage.js のメッセージの区切りに単独の $ が無い", "left: '$'," not in blk_m and "left: '$$'" in blk_m, blk_m)
    gate = _re.compile(r"\$\$|\\\(|\\\[")   # 画面の /\$\$|\\\(|\\\[/ と同じ
    check("画面の判定の正規表現が同じ形", "/\\$\\$|\\\\\\(|\\\\\\[/" in blk_c and "/\\$\\$|\\\\\\(|\\\\\\[/" in blk_m)
    check("「$20 と $30」は描画に入らない・\\( \\) は入る", not gate.search("$20 と $30 でした") and gate.search("式は \\(x^2\\) です"))
    check("class.html のメッセージは msgApplyMath (ドリルの gdApplyMath を使わない)", "msgApplyMath(body, msgs.map" in cls)
    check("添付の accept にサーバの許可一覧と .heic", "image/heic" in cls and ".heic" in cls and "heic: 'image/heic'" in cls)

    # [19] 列が無い DB
    print("[19] 質問の列が無い DB")
    conn = mod.db(); c = conn.cursor()
    for col in ("reply_to_id", "q_status", "q_assignee", "q_escalate_reason", "q_updated_at", "video_title", "video_at_sec"):
        c.execute(f"ALTER TABLE messages DROP COLUMN {col}")
    conn.commit(); conn.close()
    mod._MSG_Q_COLS_CACHE.update({"ok": None, "at": 0.0})
    r = ask(a, body="列が無い DB の質問", video_title="動画")
    check("生徒の送信 200", r.status_code == 200, r.text)
    r = client.post("/api/admin/messages/send", headers=H, json={"target": "student", "student_id": a, "body": "個別", "send_email": False})
    check("個別送信 200", r.status_code == 200, r.text)
    r = client.post("/api/admin/messages/send", headers=H, json={"target": "broadcast", "broadcast_filter": "all", "body": "一斉2", "send_email": False})
    check("一斉送信 200", r.status_code == 200, r.text)
    r = client.post("/api/admin/messages/send", headers=H, json={"target": "student", "student_id": a, "body": "返信", "send_email": False, "reply_to_id": q1})
    check("返信 (reply_to_id) は 503", r.status_code == 503, r.text)
    r = client.get("/api/messages/me", headers=stoken(a))
    check("受信箱 200", r.status_code == 200 and r.json().get("messages"), r.text[:200])
    r = client.get("/api/admin/messages", headers=H)
    check("管理の一覧 200・件数は 0", r.status_code == 200 and r.json().get("question_counts") == {"open": 0, "escalated": 0}, r.text[:200])
    n0 = one(mod, "SELECT COUNT(*) AS n FROM messages WHERE sent_via='line'")["n"]
    line_send(mod, fake, CHILD, "質問 列が無いときの LINE の質問")
    check("LINE の質問も保存される", one(mod, "SELECT COUNT(*) AS n FROM messages WHERE sent_via='line'")["n"] == n0 + 1)
    check("質問の一覧 API は 503", client.get("/api/admin/questions", headers=H).status_code == 503)
    check("escalate は 503", client.post(f"/api/admin/questions/{q1}/escalate", headers=H, json={"reason": "x"}).status_code == 503)

    # [13] CI
    print("[13] CI に登録")
    with open(CI_YML, encoding="utf-8") as f:
        check("server-tests.yml が呼ぶ", "scripts/health_check/test_video_questions.py" in f.read())

    print()
    if FAILURES:
        print(f"FAIL ({len(FAILURES)})")
        for x in FAILURES:
            print("  -", x)
        sys.exit(1)
    print("PASS")


if __name__ == "__main__":
    main()
