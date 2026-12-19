"""Vercel Function: 月謝カード払い 自己登録 → Stripe Checkout Session (Setup Mode) 生成

🆕 v2 (2026-05-13): mode=subscription → mode=setup に変更。
カード登録時の即時引き落としを廃止し、月末バッチで一斉引き落とす運用に切替。
塾長指示「カード登録した瞬間に引き落としが確定するのは困る・月末に一斉に」(2026-05-13)。

Endpoint: POST /payment/api/register-subscribe
  (vercel.json の rewrites で /api/register-subscribe に流れる)

Body (JSON):
  {
    "studentName": "山田 太郎",
    "grade": "高校2年",
    "parentName": "山田 花子",
    "email": "yamada@example.com",
    "phone": "090-1234-5678",
    "courses": ["kou2-grammar", "eiken-jun1"],
    "options": ["facility-1500"]
  }

Env:
  STRIPE_SECRET_KEY    Stripe Dashboard → Developers → API keys → Secret key
  KV_REST_API_URL      Upstash Redis REST URL (Vercel KV 自動付与)
  KV_REST_API_TOKEN    Upstash Redis REST token
  PUBLIC_BASE_URL      (任意) https://www.trillion-ai-juku.com 既定値

Response (200):
  { "checkoutUrl": "https://checkout.stripe.com/...", "amount": 33500, "registrationId": "reg_..." }
  ※ amount は「月額予定」として保存するだけで即課金されない (setup mode)

🆕 2026-09-17 初回決済モード (入塾申込書 入塾書類/index.html から):
  Body に "firstCharge": true (+ "appId": 申込書の申込ID) を付けると mode=payment の Checkout を作る。
  入塾金 (ENTRY_FEE) + 設備費 + 選んだコースの初月受講料 (満額・日割りなし) をその場でカード決済し、
  同時にカードを保存 (setup_future_usage=off_session)。webhook (stripe-webhook.py) が決済完了で
  reg:completed (checkout_mode=setup 相当) と当月の charge:done / charge:history を書くので、
  月末バッチはその月を skip し、翌月から月額 (amount) を引き落とす。
  Response には firstTotal (初回決済額) と entryFee が加わる。
  塾長決定 (2026-09-17): 初月受講料は満額 / 入塾金の免除なし / 設備費は初回に含める。
Response (400): バリデーションエラー
Response (503): STRIPE_SECRET_KEY 未設定
Response (502): Stripe API エラー

🚨 AIコーチングとの分離強化:
  全 Stripe Object に metadata.system="juku-payment-monthly" を付与し、ai-juku webhook 側で skip 可能。
"""

from http.server import BaseHTTPRequestHandler
import json
import os
import re
import secrets
import sys
import time
import urllib.parse
import urllib.request
import urllib.error
from pathlib import Path


def _log(msg):
    """server-side log only (stdout → Vercel logs). Never returned to client."""
    try:
        print(msg, file=sys.stderr, flush=True)
    except Exception:
        pass


def _cors_origin(handler):
    """リクエストの Origin が許可リストにあればその値、無ければ "" (ヘッダを付けない = 同一オリジンのみ)。
    申込書は Netlify の別ドメインからこの API を fetch するので、許可しないとブラウザが応答を捨てて決済に進めない"""
    origin = (handler.headers.get("Origin") or "").strip()
    if not origin:
        return ""
    allowed = os.environ.get("REGISTER_CORS_ORIGINS", "").strip() or CORS_ORIGINS_DEFAULT
    allow = {o.strip().rstrip("/") for o in allowed.split(",") if o.strip()}
    return origin if origin.rstrip("/") in allow else ""


def _json(handler, status, payload):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Content-Length", str(len(body)))
    origin = _cors_origin(handler)
    if origin:
        handler.send_header("Access-Control-Allow-Origin", origin)
        handler.send_header("Vary", "Origin")
    handler.end_headers()
    handler.wfile.write(body)


# ─────────────── コースカタログ (server-side single source of truth) ───────────────
# payment/courses.json と同期 (こちらが実課金額の計算元)。価格改定時は両方を同じ値に更新し、
# `python3 scripts/check_course_price_sync.py` で一致を検証すること。
# name = 月謝アプリの名簿の正規名 (payment/app.js が名前で正規化・単価照合するので変えない)。
# label = 入塾申込書 (Netlify) と同じ保護者向け表示名 (2026-09-23)。Stripe の明細・内訳 (breakdown)・確認メールはこちらを使う。
# label が無いコース (申込書に載らないもの) は name を表示する。両ファイルの同期は scripts/check_course_price_sync.py が label も照合する。
COURSES = {
    "kobetsu":       {"name": "個別指導",      "price": 25000},
    "ronin":         {"name": "浪人生",        "price": 30000},
    "kokuritsu":     {"name": "国公立難関大学", "price": 25000, "label": "国公立難関大学コース"},
    "kanri":         {"name": "学習管理",      "price": 22500, "label": "学習管理コース"},
    "kanri-monitor": {"name": "学習管理モニター", "price": 16500},
    "gmarch":        {"name": "GMARCH",     "price": 12500, "label": "GMARCHコース（大学別演習）"},
    "soukei":        {"name": "早慶クラス",     "price": 12500, "label": "早慶クラス（大学別演習）"},
    # 2026-11-17 塾長決定: アーカイブ専用の大学別クラス (塾生専用・英語 毎週2本)。
    # 2026-12-17 塾長決定 (12-19 から早慶・GMARCH を足して6つ): 志望大学・学部別 対策クラス (archive-*) は月21,500円・英語以外の受験科目 (2科目まで) の対策付き・第1期 各5名限定 (CAPACITY_*)。早慶・GMARCH (ライブ) は 12,500円のまま
    # 2026-12-19: 早慶・GMARCH にも同じ形の対策クラス (動画講座・一人ひとりに合わせる) を足す。ライブ/集団の gmarch・soukei (12,500円) とは別
    "archive-soukei":    {"name": "志望大学・学部別 対策クラス【早慶】",               "price": 21500, "group": "taisaku", "addPrice": 6000, "label": "志望大学・学部別 対策クラス【早慶】（動画配信）"},
    "archive-gmarch":    {"name": "志望大学・学部別 対策クラス【GMARCH】",             "price": 21500, "group": "taisaku", "addPrice": 6000, "label": "志望大学・学部別 対策クラス【GMARCH】（動画配信）"},
    "archive-kankan":    {"name": "志望大学・学部別 対策クラス【関関同立】",           "price": 21500, "group": "taisaku", "addPrice": 6000, "label": "志望大学・学部別 対策クラス【関関同立】（動画配信）"},
    "archive-kyutei": {"name": "志望大学・学部別 対策クラス【旧帝大・神戸大】",       "price": 21500, "group": "taisaku", "addPrice": 6000, "label": "志望大学・学部別 対策クラス【旧帝大・神戸大】（動画配信）"},
    "archive-ninki": {"name": "志望大学・学部別 対策クラス【人気国公立】",           "price": 21500, "group": "taisaku", "addPrice": 6000, "label": "志望大学・学部別 対策クラス【人気国公立】（動画配信）"},
    "archive-chuken":    {"name": "志望大学・学部別 対策クラス【日東駒専・産近甲龍】", "price": 21500, "group": "taisaku", "addPrice": 6000, "label": "志望大学・学部別 対策クラス【日東駒専・産近甲龍】（動画配信）"},
    "eiken-jun1":    {"name": "英検準１級",     "price": 8500, "label": "英検準1級対策"},
    "chu2":          {"name": "中学2年",       "price": 7500, "label": "中学2年 英語"},
    "chu1":          {"name": "中学基礎（中1・中2）", "price": 7500, "label": "中学基礎（定期テスト・中1/2）"},
    "chu3-monday":   {"name": "月曜中３英文法",   "price": 7500, "label": "中学応用（受験・中3）"},
    "grammar-1":     {"name": "英文法レベル１",   "price": 7500, "label": "英文法 Lv.1（標準・高1/2）"},
    "grammar-2":     {"name": "英文法レベル２",   "price": 7500, "label": "英文法 Lv.2（難関・高3）"},
    "kaishaku":      {"name": "英文解釈",       "price": 7500},
    "eiken-jun2":    {"name": "英検準２級",     "price": 7500},
    "eiken-2":       {"name": "英検２級",      "price": 7500, "label": "英検2級対策"},
    "long-1":        {"name": "英語長文レベル１", "price": 7500, "label": "長文読解 Lv.1（標準・高1/2）"},
    "long-2":        {"name": "英語長文レベル２", "price": 7500, "label": "長文読解 Lv.2（難関・高3）"},
    "kou2-grammar":  {"name": "高校2年英文法",   "price": 7500, "label": "高2 英文法"},
    "kokugo":        {"name": "高校国語",       "price": 7500, "label": "高校国語（現代文・古文）"},
}
# 受講開始月 (2026-09-23 塾長決定「翌月のみ」): 申込書の「今月から / 翌月から」(startMonth: current | next)。翌月なら初回決済を
# 翌月分として台帳に記録する (webhook が charge:done を翌月に書く → 26 日前後の「翌月分」バッチはその生徒を飛ばし、その次の月から引き落とす)。
# 値は JST の "YYYY-MM"。再来月以降は受け付けない
START_MONTH_CHOICES = ("current", "next")


def _jst_month(offset=0):
    """JST の今月 (+offset か月) を YYYY-MM で"""
    import datetime as _dt
    d = _dt.datetime.now(_dt.timezone(_dt.timedelta(hours=9)))
    y, m = d.year, d.month + offset
    while m > 12:
        y, m = y + 1, m - 12
    return f"{y}-{m:02d}"


def _month_label(ym):
    try:
        return f"{int(ym[5:7])}月"
    except Exception:
        return ym


# 入塾金 (初回のみ)。courses.json には入れない (入れると月額として毎月請求される)。入塾申込書の表示額 10,000 円と一致させること
ENTRY_FEE = 10000
ENTRY_FEE_NAME = "入塾金"
# 申込書 (Netlify) からのブラウザ呼び出しを許可するオリジン (env REGISTER_CORS_ORIGINS でカンマ区切り上書き)
CORS_ORIGINS_DEFAULT = "https://graceful-eclair-56bdac.netlify.app"
APP_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
OPTIONS = {
    "facility-1500": {"name": "設備費 (¥1,500)", "price": 1500},
    "facility-1350": {"name": "設備費 (¥1,350)", "price": 1350},
    # AI学習アプリ (月額・academy.html の料金表 +5,000 円と一致させる)。国公立難関大学コース (kokuritsu) には無料で同梱 → _validate が落とす
    "ai-app-5000":   {"name": "AI学習アプリ", "price": 5000},
    # 数学・理科・社会の動画 = スタディサプリ＋塾の個別カリキュラム (月額 3,000 円・2026-11-16 塾長決定)。academy.html の料金表と一致させる。
    # 国公立難関大学コース (kokuritsu) は受講料 25,000 円にスタディサプリ利用料を含む → _validate が落とす
    # 2026-12-17 塾長決定：月額 3,980 円（一般の全科目パスと同じ値段）に上げ、名前を「全科目の動画（数学・国語・理科・社会）＋スタディサプリ」に。
    # 新しい申込は sapuri-3980。sapuri-3000 は旧料金（設備費 ¥1,500 と同じ扱い）：申込書には出さず、受講中の生徒の名簿・月謝の計算のために残す。
    # 名前には必ず「スタディサプリ」を入れる（api/stripe-webhook.py が内訳の行をこの語で見分ける）。
    "sapuri-3000":   {"name": "数学・理科・社会の動画（スタディサプリ）", "price": 3000},
    "sapuri-3980":   {"name": "全科目の動画（数学・国語・理科・社会）＋スタディサプリ", "price": 3980},
}
AI_APP_OPTION = "ai-app-5000"
AI_APP_INCLUDED_COURSES = {"kokuritsu"}
SAPURI_OPTION = "sapuri-3980"                    # 今の申込書が送る ID
SAPURI_OPTIONS = {"sapuri-3000", "sapuri-3980"}  # 旧料金を含むスタディサプリのオプション全部
SAPURI_INCLUDED_COURSES = {"kokuritsu"}


# ─────────────── 第1期の定員 (2026-12-17 塾長決定) ───────────────
# 志望大学・学部別 対策クラスの4つは第1期 各クラス5名限定 (最大20名)。「限定」と書いたので、満員のあとに申込を受けない (景品表示法の有利誤認を避ける)。
# 数え方: CAPACITY_START 以降に決済が完了した申込 (webhook が cap:{id} に rid を入れる) ＋ 決済画面を開いている途中の申込
# (cap:hold:{id}・決済画面の期限 CAPACITY_HOLD_SEC まで)。退塾で cap:{id} から抜けても枠は戻さない (第1期の枠は増やさない)。
# KV (Upstash) が読めないときは、限定クラスの申込を止める (6人目を通さないため)。いまの受講者 (CAPACITY_START より前) は数えない。
# api/stripe-webhook.py の CAPACITY_COURSES / CAPACITY_START と同じ値にすること。
CAPACITY_COURSES = {"archive-kankan": 5, "archive-kyutei": 5, "archive-ninki": 5, "archive-chuken": 5,
                    "archive-soukei": 5, "archive-gmarch": 5}  # 早慶・GMARCH は 2026-12-19 追加
CAPACITY_START = 1797433200          # 2026-12-17 00:00 JST
CAPACITY_CHECKOUT_SEC = 1800 + 600    # 決済画面の期限 40 分 (Stripe は作成から 30 分以上が必要。顧客の照会で遅れても下回らない余裕)
CAPACITY_HOLD_SEC = CAPACITY_CHECKOUT_SEC + 3600  # 枠を押さえておく時間 (決済画面の期限＋webhook の遅れの余裕 1 時間)


def _kv_result(res):
    return res.get("result") if isinstance(res, dict) else None


def _capacity_taken(course_id, now=None, exclude=()):
    """そのクラスの第1期の使用数 (完了＋決済画面を開いている途中)。KV が読めなければ None。
    exclude: 数えない押さえ (同じ申込者の前の申込。前の決済画面もまだ払えるので、押さえは外さずに残す)"""
    now = int(now or time.time())
    # 押さえを先に読み、完了を後に読む。webhook は「完了に入れる→押さえを外す」の順なので、この順なら間の 1 人を数え落とさない
    _redis_safe("ZREMRANGEBYSCORE", f"cap:hold:{course_id}", "-inf", str(now))
    holds = _kv_result(_redis_safe("ZRANGEBYSCORE", f"cap:hold:{course_id}", str(now), "+inf"))
    if holds is None or not isinstance(holds, list):
        return None
    done = _kv_result(_redis_safe("ZRANGE", f"cap:{course_id}", "0", "-1"))
    if done is None or not isinstance(done, list):
        return None
    return len(set(done) | (set(holds) - set(exclude)))


def _capacity_done(course_id):
    """決済が完了した数だけ (表示用)。KV が読めなければ None"""
    done = _kv_result(_redis_safe("ZRANGE", f"cap:{course_id}", "0", "-1"))
    return len(done) if isinstance(done, list) else None


def _capacity_full_list(now=None):
    """満員のクラスの id の一覧 (読めないクラスは入れない)。申込書・HP の表示用。
    「受付は終了」と出すので、決済が完了した数だけで決める (決済の途中の人は数えない。途中の人で埋まっているときは申込の側で止める)"""
    out = []
    for cid, cap in CAPACITY_COURSES.items():
        n = _capacity_done(cid)
        if n is not None and n >= cap:
            out.append(cid)
    return out


def _capacity_reserve(courses, registration_id, now=None, exclude=()):
    """限定クラスを含む申込なら、決済画面を開く前に枠を押さえる。
    戻り値: (ok, 満員のクラスid の一覧, KV が読めなかったか)。ok=False のときは押さえた分を戻してある"""
    now = int(now or time.time())
    limited = [c for c in courses if c in CAPACITY_COURSES]
    if not limited:
        return True, [], False
    held, full, unknown = [], [], False
    for cid in limited:
        r = _redis_safe("ZADD", f"cap:hold:{cid}", str(now + CAPACITY_HOLD_SEC), registration_id)
        if _kv_result(r) is None:
            unknown = True
            break
        held.append(cid)
        n = _capacity_taken(cid, now, exclude)
        if n is None:
            unknown = True
            break
        if n > CAPACITY_COURSES[cid]:
            full.append(cid)
    if unknown or full:
        _capacity_release(held, registration_id)
        return False, full, unknown
    return True, [], False


def _capacity_applicant_key(clean):
    """同じ申込者 (保護者のメール＋生徒名) を見分ける鍵。送り直したときに前の押さえを外すのに使う"""
    import hashlib
    raw = (str(clean.get("email") or "").strip().lower() + "|" + re.sub(r"\s+", "", str(clean.get("studentName") or ""))).encode("utf-8")
    return "cap:who:" + hashlib.sha256(raw).hexdigest()[:32]


def _capacity_previous(clean, registration_id):
    """同じ申込者 (メール＋生徒名) の前の申込の rid。送り直した人が自分の前の押さえで満員と言われないよう、数えるときだけ除く。
    前の押さえは外さない: 前の決済画面は期限まで払えるので、外すとその間に他の人が入り 6 人目になりうる
    (本人が一時的に 2 枠を押さえる形になるが、多く止める側の誤りなので定員は超えない)"""
    key = _capacity_applicant_key(clean)
    prev = _kv_result(_redis_safe("GET", key))
    return key, ((prev,) if isinstance(prev, str) and prev and prev != registration_id else ())


def _capacity_release(courses, registration_id):
    for cid in courses:
        if cid in CAPACITY_COURSES:
            _redis_safe("ZREM", f"cap:hold:{cid}", registration_id)


# ─────────────── Upstash Redis (オプション、未設定なら skip) ───────────────

def _redis_safe(*args):
    """KV が未設定でも fail しない (登録自体は Stripe 側で記録される)"""
    url = os.environ.get("KV_REST_API_URL", "").strip()
    token = os.environ.get("KV_REST_API_TOKEN", "").strip()
    if not url or not token:
        return None
    try:
        body = json.dumps(list(args)).encode()
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        _log(f"redis error: {e}")
        return None


# ─────────────── Rate Limiting ───────────────

def _client_ip(handler):
    fwd = handler.headers.get("X-Forwarded-For", "")
    if fwd:
        return fwd.split(",")[0].strip()
    return handler.client_address[0] if handler.client_address else "unknown"


def _rl_check(ip, email):
    """IP: 10/5min, email: 3/1hour. KV 未設定時は通過 (fail-open)。"""
    # IP-based
    ip_key = f"rl:reg:ip:{ip}"
    res = _redis_safe("INCR", ip_key)
    if res and isinstance(res, dict):
        n = res.get("result", 0)
        if n == 1:
            _redis_safe("EXPIRE", ip_key, "300")
        if n > 10:
            return False, "登録試行が多すぎます。5分後に再度お試しください。"
    # email-based (lower-case for normalization)
    email_norm = (email or "").strip().lower()
    if email_norm:
        e_key = f"rl:reg:email:{email_norm}"
        res = _redis_safe("INCR", e_key)
        if res and isinstance(res, dict):
            n = res.get("result", 0)
            if n == 1:
                _redis_safe("EXPIRE", e_key, "3600")
            if n > 3:
                return False, "同じメールアドレスでの登録試行が多すぎます。1時間後に再度お試しください。"
    return True, None


# ─────────────── バリデーション ───────────────

EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
GRADE_OPTIONS = {"中学1年", "中学2年", "中学3年", "高校1年", "高校2年", "高校3年", "浪人", "その他"}


def _validate(payload):
    errs = []
    student_name = (payload.get("studentName") or "").strip()
    grade = (payload.get("grade") or "").strip()
    parent_name = (payload.get("parentName") or "").strip()
    email = (payload.get("email") or "").strip()
    phone = (payload.get("phone") or "").strip()
    courses = payload.get("courses") or []
    options = payload.get("options") or []

    if not student_name or len(student_name) > 80:
        errs.append("生徒氏名が不正です")
    if grade not in GRADE_OPTIONS:
        errs.append("学年が不正です")
    if not parent_name or len(parent_name) > 80:
        errs.append("保護者氏名が不正です")
    if not email or not EMAIL_RE.match(email) or len(email) > 200:
        errs.append("メールアドレスが不正です")
    if phone and len(phone) > 30:
        errs.append("電話番号が長すぎます")
    if not isinstance(courses, list) or not courses:
        errs.append("受講コースを1つ以上選択してください")
    invalid_courses = [c for c in courses if c not in COURSES]
    if invalid_courses:
        errs.append(f"不明なコースID: {invalid_courses}")
    if not isinstance(options, list):
        errs.append("オプションが不正です")
    invalid_options = [o for o in options if o not in OPTIONS]
    if invalid_options:
        errs.append(f"不明なオプションID: {invalid_options}")
    # AI学習アプリは国公立難関大学コースに無料で同梱 (academy.html の料金表)。申込書も国公立を選ぶと欄が外れるが、
    # 細工して一緒に送られても 5,000 円を二重には取らない (請求額はサーバ側で決めるので、ここで必ず落とす)
    # 国公立難関大学コースは AI学習アプリを無料で同梱 → 申込書が ai-app-5000 を送っていなくても「含まれている」印を付け (do_POST が内訳に ¥0 行を足し、
    # メールに「含まれています」と出る)、一緒に送られていたら請求から落とす
    ai_app_included = bool(isinstance(courses, list) and AI_APP_INCLUDED_COURSES.intersection(courses))
    if ai_app_included and AI_APP_OPTION in options:
        options = [o for o in options if o != AI_APP_OPTION]
    # 全科目の動画＋スタディサプリも国公立難関大学コースの受講料に含まれる → 一緒に送られても 3,980 円（旧 3,000 円）を二重に取らない
    if isinstance(courses, list) and SAPURI_INCLUDED_COURSES.intersection(courses) and SAPURI_OPTIONS.intersection(options):
        options = [o for o in options if o not in SAPURI_OPTIONS]
    facility_opts = [o for o in options if o.startswith("facility-")]
    if len(facility_opts) > 1:
        errs.append("設備費は1つだけ選択可能です")
    first_charge = payload.get("firstCharge") is True
    start_choice = payload.get("startMonth") or "current"
    if not isinstance(start_choice, str) or start_choice not in START_MONTH_CHOICES:
        errs.append("受講開始月が不正です (今月 / 翌月)")
        start_choice = "current"
    app_id = (str(payload.get("appId") or "")).strip()
    if app_id and not APP_ID_RE.match(app_id):
        errs.append("申込IDが不正です")
    if first_charge and len(facility_opts) != 1:
        # 申込書は必ず設備費を送る (塾長決定: 設備費は初回に含める)。外して安い月額で登録されるのを防ぐ
        errs.append("入塾の初回決済には設備費が必要です")

    return errs, {
        "firstCharge": first_charge,
        "appId": app_id,
        "studentName": student_name,
        "grade": grade,
        "parentName": parent_name,
        "email": email,
        "phone": phone,
        "courses": list(dict.fromkeys(courses)),
        "options": list(dict.fromkeys(options)),
        "aiAppIncluded": ai_app_included,
        "startMonth": start_choice,   # current | next (初回決済のみ意味を持つ)
        "tookTrial": payload.get("tookTrial") is True,   # 申込書の任意欄「体験授業を受けた」(2026-10-01)。入塾後に ¥1,500 を返金する目印
    }


def _course_prices(courses):
    """[(コースid, 情報, 実際の月額, 2つ目以降か)]。group が同じコース (taisaku = 志望大学・学部別 対策クラス) は
    1つ目が price・2つ目からは addPrice (2026-11-19 塾長決定: 1クラス目 12,500・2クラス目から1クラスにつき 6,000)。
    payment/courses.json・register.html・app.js・入塾申込書 (Netlify) も同じ決まりで計算する。"""
    seen = set()
    out = []
    for c in courses:
        info = COURSES.get(c)
        if not info:
            continue
        g = info.get("group")
        extra = bool(g and g in seen and info.get("addPrice") is not None)
        if g:
            seen.add(g)
        out.append((c, info, int(info["addPrice"]) if extra else info["price"], extra))
    return out


def _course_display(info, extra):
    # 2つ目以降は短い名前にする (内訳 fee_breakdown は metadata で 240 字に切られるため。例「対策クラス【関関同立】（2クラス目以降）」)
    name = info.get('label') or info['name']
    if extra:
        name = name.replace("志望大学・学部別 ", "").replace("（動画配信）", "") + "（2クラス目以降）"
    return name


def _calculate_fee(courses, options):
    total = 0
    breakdown = []
    for c, info, price, extra in _course_prices(courses):
        total += price
        breakdown.append(f"{_course_display(info, extra)} ¥{price:,}")   # 保護者に見せる内訳は申込書と同じ表示名
    for o in options:
        info = OPTIONS.get(o)
        if info:
            total += info["price"]
            breakdown.append(f"{info['name']} ¥{info['price']:,}")
    return total, breakdown


# ─────────────── Stripe Checkout Session ───────────────

def _stripe_post(secret_key, path, form, idempotency_key=None):
    """Stripe POST API helper"""
    body = urllib.parse.urlencode(form).encode()
    headers = {
        "Authorization": f"Bearer {secret_key}",
        "Content-Type": "application/x-www-form-urlencoded",
        "Stripe-Version": "2024-06-20",
    }
    if idempotency_key:
        headers["Idempotency-Key"] = idempotency_key
    req = urllib.request.Request(
        f"https://api.stripe.com/v1/{path}",
        data=body,
        headers=headers,
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _stripe_get(secret_key, path, params=None):
    """Stripe GET API helper (read-only)。"""
    url = f"https://api.stripe.com/v1/{path}"
    if params:
        url += "?" + urllib.parse.urlencode(params, doseq=True)
    req = urllib.request.Request(url, headers={
        "Authorization": f"Bearer {secret_key}",
        "Stripe-Version": "2024-06-20",
    })
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _find_reusable_customer(secret_key, payload):
    """🆕 2026-07-06: 同一 email + 同一生徒 で「カード未登録 (=まだ登録完了していない)」の
    juku Customer が既にあれば再利用する。カード入力前に離脱→再登録を繰り返すと毎回新 Customer が
    生まれ、Stripe が no-card 顧客で汚れる (同じ保護者で 4 回・2 回等の重複が実際にあった) 問題への対処。

    ★兄弟 (同 email・別生徒) を1顧客に統合しないよう metadata.student_name 一致を必須にする。
    ★カード有りの顧客は「既に完了済」なので再利用しない (呼び出し前の reg:completed 重複ガードで
      通常は弾かれるが、二重の安全弁として payment_methods でも確認)。
    見つからなければ None。全体 best-effort (失敗時は None を返し従来どおり新規作成に倒す)。"""
    email = (payload.get("email") or "").strip()
    student = (payload.get("studentName") or "").strip()
    if not email or not student:
        return None
    try:
        res = _stripe_get(secret_key, "customers", {"email": email, "limit": 20})
    except Exception as e:
        _log(f"reuse-lookup failed (skip, will create new): {e}")
        return None
    candidates = []
    for c in (res.get("data") or []):
        if c.get("deleted"):
            continue
        md = c.get("metadata", {}) or {}
        if md.get("system", "") != "juku-payment-monthly":
            continue
        if (md.get("student_name", "") or "").strip() != student:
            continue  # 別生徒 (兄弟) は統合しない
        candidates.append(c)
    candidates.sort(key=lambda c: c.get("created", 0), reverse=True)  # 最新から
    for c in candidates:
        cid = c.get("id")
        if not cid:
            continue
        try:
            pms = _stripe_get(secret_key, f"customers/{cid}/payment_methods", {"type": "card", "limit": 1})
            if (pms.get("data") or []):
                continue  # カード有り = 完了済のはず → 統合せずスキップ
        except Exception:
            continue  # 確認できなければ安全側で再利用しない (新規作成に倒す)
        return c
    return None


def _create_or_find_customer(secret_key, payload, registration_id, metadata):
    """🆕 v2 (CRITICAL fix 2026-05-13): Customer を明示的に先行作成。
    mode=setup の Customer 自動作成挙動に依存せず、確実に customer_id を確保する。
    Idempotency-Key に registration_id を含めるので 1 registration につき 1 Customer のみ作成される。

    🆕 2026-07-06: 同一 email+生徒 の「カード未登録」Customer があれば再利用し重複量産を防ぐ
    (_find_reusable_customer)。再利用時は最新の申込内容でメタデータ/説明を更新して返す。
    """
    student = payload["studentName"]
    parent = payload["parentName"]
    name = f"{parent} (生徒: {student})"[:240]
    desc = f"通塾月謝 — 保護者: {parent} / 生徒: {student} ({payload.get('grade', '')})"[:240]

    # カード未入力で放置中の同一生徒 Customer を再利用 (重複 Customer 抑制)
    reuse = _find_reusable_customer(secret_key, payload)
    if reuse and reuse.get("id"):
        cid = reuse["id"]
        form = [("name", name), ("description", desc), ("phone", payload.get("phone", "") or "")]
        for k, v in metadata.items():
            if v is None: continue
            form.append((f"metadata[{k}]", str(v)))
        try:
            updated = _stripe_post(secret_key, f"customers/{cid}", form)
            _log(f"register: reusing existing no-card customer {cid} for {payload.get('email')} / {student}")
            return updated
        except Exception as e:
            _log(f"reuse-update failed for {cid}, falling back to new customer: {e}")
            # fall through to create new

    form = [
        ("email", payload["email"]),
        ("name", name),
        ("phone", payload.get("phone", "") or ""),
        ("description", desc),
    ]
    for k, v in metadata.items():
        if v is None: continue
        form.append((f"metadata[{k}]", str(v)))
    # 同じ registration_id で再叩きされても 1 customer のみ作成
    idempotency = f"juku-customer-{registration_id}"
    return _stripe_post(secret_key, "customers", form, idempotency_key=idempotency)


def _create_checkout_session(secret_key, payload, fee, breakdown, registration_id, base_url, expires_at=None):
    """🆕 v2 (2026-05-13 CRITICAL fix): mode=setup でカード保存のみ (即課金なし)。

    変更点:
      - Customer を明示的に先行作成 (mode=setup の自動作成に頼らない・全件 skip 事故防止)
      - SetupIntent で card を保存 → 自動的に customer に attach
      - 月末バッチで一斉引き落とし
    """
    student = payload["studentName"]
    desc_detail = " / ".join(breakdown)[:240]

    # Stripe metadata は各 value 500 字制限。安全側で 240 でtruncate
    def _cap(s, n=240):
        return (str(s) or "")[:n]
    # 🆕 AIコーチングとの完全分離: system=juku-payment-monthly を必ず付与
    metadata = {
        "registration_id": _cap(registration_id, 60),
        "student_name": _cap(student, 80),
        "grade": _cap(payload["grade"], 20),
        "parent_name": _cap(payload["parentName"], 80),
        "email": _cap(payload["email"], 200),
        "phone": _cap(payload.get("phone", ""), 30),
        "courses": _cap(",".join(payload["courses"])),
        "options": _cap(",".join(payload["options"])),
        "fee_breakdown": _cap(desc_detail),
        "monthly_fee": str(fee),  # 月額 (yen) を metadata に保存 → 月末バッチで参照
        "source": "self-register-v2-setup",
        "system": "juku-payment-monthly",  # ai-juku webhook と区別する識別子
    }

    # 🚨 Step 1: Customer を先行作成 (CRITICAL fix・Stripe mode=setup の自動作成挙動に依存しない)
    # Stripe doc 公式: mode=setup でも customer or customer_email + customer_creation の組合せ
    # 明示的に customer 作成 → session に customer=cus_xxx を渡す方が安全 (全件 skip 事故防止)
    customer = _create_or_find_customer(secret_key, payload, registration_id, metadata)
    customer_id = customer.get("id", "")
    if not customer_id:
        raise RuntimeError("Customer 作成に失敗しました (customer.id 取得不能)")

    # Step 2: Checkout Session (mode=setup) で customer=cus_xxx を明示
    # 🚨 2026-05-13 緊急 fix: Round 5 で誤って追加した setup_intent_data[usage] は
    # Stripe Checkout Session API で「parameter_unknown」エラー (400) を返す無効パラメータだった。
    # Setup Mode では SetupIntent.usage は自動的に "off_session" になるため明示指定は不要。
    # ※ /v1/setup_intents 直接 API では usage は有効だが、Checkout Session の setup_intent_data 下では拒否される
    form = [
        ("mode", "setup"),
        ("payment_method_types[]", "card"),
        ("customer", customer_id),  # 🆕 明示的に customer を渡す
        ("locale", "ja"),
        ("success_url", f"{base_url}/payment/register-complete.html?session_id={{CHECKOUT_SESSION_ID}}"),
        ("cancel_url", f"{base_url}/payment/register.html?canceled=1"),
    ]
    if expires_at:
        form.append(("expires_at", str(int(expires_at))))   # 第1期の定員のクラス: 枠を押さえる時間と決済画面の期限をそろえる
    for k, v in metadata.items():
        if v is None:
            continue
        form.append((f"metadata[{k}]", str(v)))
        # setup_intent_data にも同じ metadata を載せる → SetupIntent + PaymentMethod に伝播
        form.append((f"setup_intent_data[metadata][{k}]", str(v)))

    session = _stripe_post(secret_key, "checkout/sessions", form)
    # KV pending に customer_id も保存 (webhook 失敗時の復元用)
    session["_juku_customer_id"] = customer_id
    return session


def _create_first_charge_session(secret_key, payload, fee, breakdown, registration_id, base_url, return_base, expires_at=None):
    """🆕 2026-09-17 入塾申込書からの初回決済: mode=payment で
    入塾金 (ENTRY_FEE) + 設備費 + 各コースの初月受講料 (満額) をその場で決済し、同じカードを保存する
    (payment_intent_data[setup_future_usage]=off_session → 月末バッチが同じ PaymentMethod で翌月以降を引き落とす)。

    metadata は setup モードと同じ (registration_id / monthly_fee=月額のみ) + first_charge=1 / entry_fee / first_total / app_id。
    PaymentIntent の metadata には month を付けない: stripe-webhook.py の payment_intent.succeeded は rid+month が揃うと
    月次 reconcile を試みるが、初回決済の台帳 (charge:done / charge:history) は checkout.session.completed 側が書く。
    return_base: 決済後に戻す申込書サイト (Netlify) のベース URL。"""
    student = payload["studentName"]
    desc_detail = " / ".join(breakdown)[:240]
    first_total = ENTRY_FEE + fee
    # 受講開始月: 今月 or 翌月 (JST)。初回決済はこの月の分として扱う
    start_choice = payload.get("startMonth") if payload.get("startMonth") in START_MONTH_CHOICES else "current"
    start_month = _jst_month(1 if start_choice == "next" else 0)
    start_label = _month_label(start_month)
    after_label = _month_label(_jst_month(2 if start_choice == "next" else 1))

    def _cap(s, n=240):
        return (str(s) or "")[:n]
    metadata = {
        "registration_id": _cap(registration_id, 60),
        "student_name": _cap(student, 80),
        "grade": _cap(payload["grade"], 20),
        "parent_name": _cap(payload["parentName"], 80),
        "email": _cap(payload["email"], 200),
        "phone": _cap(payload.get("phone", ""), 30),
        "courses": _cap(",".join(payload["courses"])),
        "options": _cap(",".join(payload["options"])),
        "fee_breakdown": _cap(desc_detail),
        "monthly_fee": str(fee),          # 月額 (翌月以降の引き落とし額)。入塾金は含めない
        "first_charge": "1",
        "entry_fee": str(ENTRY_FEE),
        "first_total": str(first_total),
        "app_id": _cap(payload.get("appId", ""), 40),
        "start_month": start_month,          # 台帳の月 (webhook が charge:done をこの月に書く)。翌月開始なら翌月
        "start_choice": start_choice,        # current | next (塾長通知の表示用)
        "took_trial": "1" if payload.get("tookTrial") else "0",   # 体験授業を受けた (申込書の申告) → webhook が塾長通知に ★返金 を出す
        "source": "enrollment-form-v1-payment",
        "system": "juku-payment-monthly",
    }
    customer = _create_or_find_customer(secret_key, payload, registration_id, metadata)
    customer_id = customer.get("id", "")
    if not customer_id:
        raise RuntimeError("Customer 作成に失敗しました (customer.id 取得不能)")

    # AI学習アプリ (月額オプション) を選んだときは決済画面の内訳文言にも出す (金額 first_total / fee には既に含まれている)
    ai_comp = "＋AI学習アプリ" if AI_APP_OPTION in payload["options"] else ""
    ai_desc = "+AI学習アプリ" if ai_comp else ""
    # スタディサプリ (数学・理科・社会・月額オプション 2026-11-16) も同じく文言に出す
    if SAPURI_OPTIONS.intersection(payload["options"]):
        ai_comp += "＋スタディサプリ"
        ai_desc += "+スタディサプリ"
    form = [
        ("mode", "payment"),
        ("payment_method_types[]", "card"),
        ("customer", customer_id),
        ("locale", "ja"),
        ("submit_type", "pay"),
        ("payment_intent_data[setup_future_usage]", "off_session"),
        ("payment_intent_data[description]", _cap(f"入塾 初回分 ({start_label}分: 入塾金+設備費+受講料{ai_desc}) — 生徒: {student}", 200)),
        ("custom_text[submit][message]", _cap(
            f"本日は初回分（入塾金＋{start_label}分の設備費・受講料{ai_comp}・日割りなし）合計 {first_total:,} 円を決済し、このカードを登録します。"
            f"{after_label}分以降の月額 {fee:,} 円（設備費＋受講料{ai_comp}）は、毎月 26 日前後に翌月分を同じカードから自動で引き落とします。", 500)),
        ("success_url", f"{return_base}/enroll-thanks.html?session_id={{CHECKOUT_SESSION_ID}}"),
        ("cancel_url", f"{return_base}/enroll-thanks.html?canceled=1"),
    ]
    if expires_at:
        form.append(("expires_at", str(int(expires_at))))   # 第1期の定員のクラス: 枠を押さえる時間と決済画面の期限をそろえる
    # 明細: 入塾金 → 各コース (初月) → 設備費。金額はすべてサーバ側カタログ (クライアントの金額は使わない)
    items = [(ENTRY_FEE_NAME + "（初回のみ）", ENTRY_FEE)]
    for c, info, price, extra in _course_prices(payload["courses"]):
        items.append((f"{_course_display(info, extra)} 受講料（{start_label}分）", price))   # 明細も申込書と同じ表示名・開始月の分
    for o in payload["options"]:
        info = OPTIONS.get(o)
        if info:
            items.append((f"設備費（{start_label}分）" if o.startswith("facility-") else f"{info['name']}（{start_label}分）", info["price"]))
    for i, (name, price) in enumerate(items):
        form.append((f"line_items[{i}][price_data][currency]", "jpy"))
        form.append((f"line_items[{i}][price_data][unit_amount]", str(price)))
        form.append((f"line_items[{i}][price_data][product_data][name]", _cap(name, 120)))
        form.append((f"line_items[{i}][quantity]", "1"))
    for k, v in metadata.items():
        if v is None:
            continue
        form.append((f"metadata[{k}]", str(v)))
        if k != "fee_breakdown":   # PaymentIntent 側は month を付けない (上記 docstring)。fee_breakdown は長いので省く
            form.append((f"payment_intent_data[metadata][{k}]", str(v)))

    session = _stripe_post(secret_key, "checkout/sessions", form, idempotency_key=f"juku-first-charge-{registration_id}")
    session["_juku_customer_id"] = customer_id
    session["_juku_first_total"] = first_total
    session["_juku_start_month"] = start_month
    session["_juku_start_choice"] = start_choice
    return session


# ─────────────── ハンドラ ───────────────

class handler(BaseHTTPRequestHandler):
    def do_POST(self):
        cap_reserved = False
        try:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length > 0 else b""
            try:
                payload = json.loads(raw.decode("utf-8"))
            except Exception:
                _json(self, 400, {"error": "INVALID_JSON", "message": "JSONとして解釈できませんでした"})
                return

            errs, clean = _validate(payload)
            if errs:
                _json(self, 400, {"error": "VALIDATION_FAILED", "message": "入力内容にエラーがあります", "details": errs})
                return

            # Rate limiting (best-effort、KV 未設定なら通過)
            ip = _client_ip(self)
            ok, rl_msg = _rl_check(ip, clean["email"])
            if not ok:
                _log(f"rate-limit: ip={ip} email={clean['email']}")
                _json(self, 429, {"error": "RATE_LIMITED", "message": rl_msg})
                return

            secret_key = os.environ.get("STRIPE_SECRET_KEY", "").strip()
            if not secret_key:
                _json(self, 503, {
                    "error": "STRIPE_SECRET_KEY_NOT_SET",
                    "message": "決済システムの準備が整っていません。塾長にご連絡ください。",
                })
                return

            fee, breakdown = _calculate_fee(clean["courses"], clean["options"])
            if clean.get("aiAppIncluded"):
                # 国公立難関大学コース同梱の AI学習アプリ: 請求 0 円のまま、名簿の内訳と確認メールに「含まれている」と残す (Stripe の明細には出さない)
                breakdown.append(f"{OPTIONS[AI_APP_OPTION]['name']}（国公立難関大学コースに同梱） ¥0")
            if fee <= 0:
                _json(self, 400, {"error": "INVALID_FEE", "message": "月額が 0 円になっています"})
                return

            # 🚨 2026-05-13 H1 fix: 同じ email で既に completed 登録があれば重複登録を拒否
            # (= Stripe に同じ保護者の Customer が複数作られて二重課金されるリスク回避)
            # 既存 reg を上書きしたい場合は塾長が先に「🗑 退塾処理」してから再登録するフロー
            try:
                email_norm = (clean.get("email") or "").strip().lower()
                if email_norm:
                    # reg:completed:index を辿って同じ email の record があるかチェック
                    zr = _redis_safe("ZRANGE", "reg:completed:index", "0", "-1", "REV")
                    if zr and isinstance(zr, dict):
                        rids = zr.get("result") or []
                        if isinstance(rids, list):
                            for rid_existing in rids[:200]:  # 最新 200 件のみチェック (性能配慮)
                                got = _redis_safe("GET", f"reg:completed:{rid_existing}")
                                if got and isinstance(got, dict):
                                    s = got.get("result")
                                    if s:
                                        try:
                                            r = json.loads(s)
                                            existing_email = (r.get("email") or "").strip().lower()
                                            # 入塾申込 (firstCharge) は「同じメール + 同じ生徒名」だけ重複扱い。兄弟 (同じ保護者メール・別の生徒) は
                                            # 別 Customer で通す (_find_reusable_customer も生徒名一致が条件)。従来の setup 登録はメールのみで従来どおり
                                            _same_student = True
                                            if clean.get("firstCharge"):
                                                _same_student = (r.get("studentName") or r.get("student_name") or "").strip() == (clean.get("studentName") or "").strip()
                                            if existing_email == email_norm and _same_student:
                                                _log(f"register: duplicate email blocked - {email_norm} existing rid={rid_existing}")
                                                _json(self, 409, {
                                                    "error": "ALREADY_REGISTERED",
                                                    "message": f"このメールアドレス ({clean['email']}) は既に登録されています。カード情報の変更や月額の更新は塾長 LINE までご連絡ください。",
                                                    "existingRegistrationId": rid_existing,
                                                })
                                                return
                                        except Exception:
                                            pass
            except Exception as _e:
                # 重複チェック失敗は best-effort (KV 通信失敗時は通過させる・登録停止しない)
                _log(f"duplicate-email check failed (best-effort skip): {_e}")


            registration_id = "reg_" + secrets.token_urlsafe(12)

            # 🚨 2026-05-13: 塾長指示の apex primary 運用 (memory: feedback_vercel_apex_primary.md) に整合
            # success_url / cancel_url の host が apex/www mismatch すると Stripe Checkout から complete page への
            # 遷移時に session_id query が失われる致命傷を防ぐため、apex (trillion-ai-juku.com) を明示 fallback
            base_url = os.environ.get("PUBLIC_BASE_URL", "").strip().rstrip("/")
            if not base_url:
                host = self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or "trillion-ai-juku.com"
                # www. prefix が来た場合は apex に正規化
                if host.startswith("www."):
                    host = host[4:]
                proto = self.headers.get("X-Forwarded-Proto") or "https"
                base_url = f"{proto}://{host}"

            # 第1期の定員 (2026-12-17): 限定クラスを含む申込は、決済画面を開く前に枠を押さえる。満員なら決済に進ませない
            cap_limited = any(c in CAPACITY_COURSES for c in clean["courses"])
            cap_key, cap_prev = _capacity_previous(clean, registration_id) if cap_limited else (None, ())
            cap_ok, cap_full, cap_unknown = _capacity_reserve(clean["courses"], registration_id, exclude=cap_prev)
            if cap_ok and cap_limited:
                cap_reserved = True
                _redis_safe("SET", cap_key, registration_id, "EX", str(CAPACITY_HOLD_SEC))
            if not cap_ok:
                if cap_unknown:
                    _log(f"capacity: KV unavailable reg={registration_id} courses={clean['courses']}")
                    _json(self, 503, {"error": "CAPACITY_UNKNOWN",
                                      "message": "ただいま定員の確認ができません。少し時間をおいてお試しいただくか、公式 LINE にご連絡ください。"})
                    return
                names = "・".join(COURSES[c].get("label") or COURSES[c]["name"] for c in cap_full)
                _log(f"capacity: full reg={registration_id} full={cap_full}")
                _json(self, 409, {"error": "CLASS_FULL", "fullCourses": cap_full,
                                  "message": f"{names} は第1期の定員（5名）に達しているため、いまはお申し込みいただけません（お支払いの途中の方の分が空くと、また選べるようになることがあります）。"})
                return
            cap_expires = int(time.time()) + CAPACITY_CHECKOUT_SEC if cap_limited else None

            first_charge = bool(clean.get("firstCharge"))
            # 申込書 (Netlify) に戻す URL: 許可済み Origin があればそこへ、無ければ env ENROLL_RETURN_BASE、それも無ければ既定の申込書サイト
            return_base = _cors_origin(self) or os.environ.get("ENROLL_RETURN_BASE", "").strip().rstrip("/") \
                or CORS_ORIGINS_DEFAULT.split(",")[0].strip()
            try:
                try:
                    if first_charge:
                        session = _create_first_charge_session(secret_key, clean, fee, breakdown, registration_id, base_url, return_base,
                                                               expires_at=cap_expires)
                    else:
                        session = _create_checkout_session(secret_key, clean, fee, breakdown, registration_id, base_url, expires_at=cap_expires)
                except BaseException:
                    _capacity_release(clean["courses"], registration_id)   # 決済画面を作れなかったときは押さえた枠を戻す
                    raise
            except urllib.error.HTTPError as e:
                detail = ""
                stripe_error_code = ""
                stripe_error_message = ""
                try:
                    detail = e.read().decode("utf-8", errors="replace")
                    err_obj = json.loads(detail).get("error", {})
                    stripe_error_code = err_obj.get("code", "") or err_obj.get("type", "")
                    stripe_error_message = err_obj.get("message", "")
                except Exception:
                    pass
                _log(f"stripe HTTPError {e.code} reg={registration_id}: {detail[:1000]}")
                # 🚨 2026-05-13: 塾長からの「決済エラーありえない」緊急対応で、Stripe error detail を response に含めて即座に診断可能化
                _json(self, 502, {
                    "error": "STRIPE_API_ERROR",
                    "message": "決済セッションの作成に失敗しました。しばらくしてから再度お試しください。",
                    "registrationId": registration_id,
                    "stripeErrorCode": stripe_error_code,
                    "stripeErrorMessage": stripe_error_message[:500],
                    "stripeHttpCode": e.code,
                })
                return
            except urllib.error.URLError as e:
                _log(f"stripe URLError reg={registration_id}: {e}")
                _json(self, 502, {"error": "NETWORK_ERROR", "message": "決済システムへの接続に失敗しました。", "detail": str(e)[:200]})
                return
            except RuntimeError as e:
                # _create_or_find_customer の Customer 作成失敗
                _log(f"customer creation failed reg={registration_id}: {e}")
                _json(self, 502, {"error": "CUSTOMER_CREATION_FAILED", "message": str(e)[:200], "registrationId": registration_id})
                return
            except Exception as e:
                _log(f"register-subscribe unexpected error reg={registration_id}: {type(e).__name__}: {e}")
                _json(self, 500, {"error": "UNEXPECTED_ERROR", "message": f"{type(e).__name__}: {str(e)[:200]}", "registrationId": registration_id})
                return

            checkout_url = session.get("url")
            session_id = session.get("id")
            if not checkout_url:
                _capacity_release(clean["courses"], registration_id)
                _json(self, 502, {"error": "NO_CHECKOUT_URL", "message": "Stripe からURLが返却されませんでした"})
                return

            # 登録待ちレコードを KV に保存 (best-effort)
            # 🆕 v2: customer_id を pending 時点で保存 (webhook 失敗時のフォールバック復元用)
            now_ts = int(time.time())
            preset_customer_id = session.get("_juku_customer_id", "") or session.get("customer", "")
            record = {
                "registration_id": registration_id,
                "session_id": session_id,
                "status": "pending",
                "created_at": now_ts,
                "fee": fee,
                "monthly_fee": fee,  # 月末バッチ参照用
                "breakdown": breakdown,
                "fee_breakdown": " / ".join(breakdown)[:240],
                "stripe_customer_id": preset_customer_id,  # 🆕 先行作成済 customer_id
                "checkout_mode": "payment" if first_charge else "setup",  # pending のみ。完了時 webhook が setup 相当に揃える
                "system": "juku-payment-monthly",
                **clean,
            }
            if first_charge:
                record["first_charge"] = True
                record["entry_fee"] = ENTRY_FEE
                record["first_total"] = int(session.get("_juku_first_total") or (ENTRY_FEE + fee))
                record["app_id"] = clean.get("appId", "")
                record["start_month"] = session.get("_juku_start_month") or _jst_month(0)      # 台帳の月 (翌月開始なら翌月)
                record["start_choice"] = session.get("_juku_start_choice") or "current"
            _redis_safe("SET", f"reg:pending:{registration_id}", json.dumps(record, ensure_ascii=False), "EX", "604800")  # 7 days TTL
            _redis_safe("ZADD", "reg:index", str(now_ts), registration_id)

            resp = {
                "checkoutUrl": checkout_url,
                "amount": fee,
                "registrationId": registration_id,
                "breakdown": breakdown,
            }
            if first_charge:
                resp["firstTotal"] = record["first_total"]
                resp["entryFee"] = ENTRY_FEE
                resp["startMonth"] = record["start_month"]   # "YYYY-MM"。申込書が完了画面に「◯月分」と出す
            if cap_expires:
                resp["expiresAt"] = cap_expires   # 第1期の定員のクラス: 決済画面の期限 (40 分)。申込書の使い回し・「再開」ボタンをこの時刻で止める
            _json(self, 200, resp)
        except Exception as e:
            _log(f"register-subscribe internal error: {e!r}")
            if cap_reserved:   # 決済画面の URL を返せなかった → 押さえた枠を戻す
                try:
                    _capacity_release(clean["courses"], registration_id)
                except Exception:
                    pass
            _json(self, 500, {"error": "INTERNAL_ERROR", "message": "システムエラーが発生しました。塾長にご連絡ください。"})

    def do_GET(self):
        """第1期の定員の表示用 (2026-12-17): GET ?capacity=1 → {"full": [満員のクラスid]}。残りの数は出さない (塾長の決定)。
        申込書 (Netlify) と HP が、満員のクラスを選べなくする・「満員」と出すのに使う。止める本体は do_POST の _capacity_reserve"""
        try:
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            if q.get("capacity", [""])[0] != "1":
                _json(self, 404, {"error": "NOT_FOUND"})
                return
            _json(self, 200, {"ok": True, "full": _capacity_full_list(), "limited": sorted(CAPACITY_COURSES)})
        except Exception as e:
            _log(f"capacity GET error: {e!r}")
            _json(self, 200, {"ok": False, "full": [], "limited": sorted(CAPACITY_COURSES)})

    def do_OPTIONS(self):
        # CORS preflight: 申込書 (Netlify・別オリジン) からの fetch 用。許可リスト外の Origin にはヘッダを付けない
        self.send_response(204)
        origin = _cors_origin(self)
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()
