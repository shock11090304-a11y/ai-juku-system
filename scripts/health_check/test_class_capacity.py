#!/usr/bin/env python3
"""志望大学・学部別 対策クラス4つの第1期の定員 (2026-12-17 塾長決定・各クラス5名・満員のあとは受けない) を確かめる。
api/register-subscribe.py の枠の押さえ方 (_capacity_reserve) と、api/stripe-webhook.py の数え方 (_capacity_record) を、
Upstash の代わりのメモリ上の KV で動かす。KV やネットワークには触れない。"""
import importlib.util, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


rs = load("rs", "api/register-subscribe.py")
wh = load("wh", "api/stripe-webhook.py")


class FakeKV:
    """ZADD [NX] / ZREM / ZRANGE / ZRANGEBYSCORE / ZREMRANGEBYSCORE だけの KV"""
    def __init__(self):
        self.z = {}
        self.kv = {}
        self.down = False

    def __call__(self, *args):
        if self.down:
            return None
        cmd, key, rest = args[0], args[1], list(args[2:])
        if cmd == "GET":
            return {"result": self.kv.get(key)}
        if cmd == "SET":
            self.kv[key] = rest[0]
            return {"result": "OK"}
        zs = self.z.setdefault(key, {})
        if cmd == "ZCARD":
            return {"result": len(zs)}
        if cmd == "ZADD":
            nx = False
            if rest and rest[0] == "NX":
                nx, rest = True, rest[1:]
            score, member = float(rest[0]), rest[1]
            if nx and member in zs:
                return {"result": 0}
            new = member not in zs
            zs[member] = score
            return {"result": 1 if new else 0}
        if cmd == "ZREM":
            return {"result": 1 if zs.pop(rest[0], None) is not None else 0}
        if cmd == "ZRANGE":
            return {"result": [m for m, _ in sorted(zs.items(), key=lambda x: x[1])]}

        def num(v, lo):
            return float("-inf") if v == "-inf" else float("inf") if v == "+inf" else float(v)
        if cmd == "ZRANGEBYSCORE":
            lo, hi = num(rest[0], 1), num(rest[1], 0)
            return {"result": [m for m, s in zs.items() if lo <= s <= hi]}
        if cmd == "ZREMRANGEBYSCORE":
            lo, hi = num(rest[0], 1), num(rest[1], 0)
            gone = [m for m, s in zs.items() if lo <= s <= hi]
            for m in gone:
                zs.pop(m)
            return {"result": len(gone)}
        raise AssertionError(f"想定外のコマンド {args}")


ng = 0


def check(label, got, want):
    global ng
    ok = got == want
    print(("✅" if ok else "❌"), label, got, "" if ok else f"(期待 {want})")
    ng += 0 if ok else 1


kv = FakeKV()
rs._redis_safe = kv
wh._redis_safe = kv
T0 = rs.CAPACITY_START + 3600

check("2つのファイルで対象のクラスが同じ", rs.CAPACITY_COURSES, wh.CAPACITY_COURSES)
check("2つのファイルで数え始めが同じ", rs.CAPACITY_START, wh.CAPACITY_START)
check("対象は対策クラスの6つ・各5名", rs.CAPACITY_COURSES,
      {c: 5 for c in ["archive-kankan", "archive-kyutei", "archive-ninki", "archive-chuken", "archive-soukei", "archive-gmarch"]})
check("対策クラス【早慶】【GMARCH】は21,500円・対策クラスのまとまり", [(rs.COURSES[c]["price"], rs.COURSES[c]["group"], rs.COURSES[c]["addPrice"]) for c in ("archive-soukei", "archive-gmarch")], [(21500, "taisaku", 6000)] * 2)
check("対策クラス【早慶】の申込は定員の枠を押さえて通る", rs._capacity_reserve(["archive-soukei"], "s-first", T0)[0], True)
check("早慶・GMARCH（ライブ）は定員の対象外", rs._capacity_reserve(["gmarch", "soukei"], "r00", T0), (True, [], False))
check("早慶・GMARCH（ライブ）は12,500円のまま", (rs.COURSES["gmarch"]["price"], rs.COURSES["soukei"]["price"]), (12500, 12500))
check("限定でないクラスは枠を見ない", rs._capacity_reserve(["grammar-1"], "r0", T0), (True, [], False))

# 5人が決済まで済ませる → 6人目は止まる
for i in range(5):
    ok = rs._capacity_reserve(["archive-ninki"], f"g{i}", T0)
    check(f"人気国公立 {i + 1}人目は通る", ok, (True, [], False))
    wh._capacity_record(f"g{i}", ["archive-ninki"], T0 + 10)
check("決済の完了で印が外れる", kv.z.get("cap:hold:archive-ninki"), {})
check("満員の一覧に 人気国公立", rs._capacity_full_list(T0), ["archive-ninki"])
check("人気国公立 6人目は止まる", rs._capacity_reserve(["archive-ninki"], "g5", T0), (False, ["archive-ninki"], False))
check("止めた6人目の印は残さない", "g5" in kv.z.get("cap:hold:archive-ninki", {}), False)
check("満員のクラスとほかのクラスを一緒に選んでも止まる", rs._capacity_reserve(["archive-kyutei", "archive-ninki"], "g6", T0)[0], False)
check("止まったとき、ほかのクラスの印も戻す", kv.z.get("cap:hold:archive-kyutei"), {})

# 退塾で名簿から消えても枠は戻さない (cap:{id} はそのまま)
check("退塾しても満員のまま", rs._capacity_full_list(T0 + 86400 * 30), ["archive-ninki"])

# 決済画面を開いている途中も数える・期限が過ぎたら戻る
for i in range(4):
    check(f"旧帝大 途中 {i + 1}人目", rs._capacity_reserve(["archive-kyutei"], f"s{i}", T0)[0], True)
check("旧帝大 5人目（途中4人＋本人）は通る", rs._capacity_reserve(["archive-kyutei"], "s4", T0)[0], True)
check("旧帝大 6人目は途中の5人で止まる", rs._capacity_reserve(["archive-kyutei"], "s5", T0), (False, ["archive-kyutei"], False))
check("途中の人だけで埋まっているときは、表示は「満員」にしない", "archive-kyutei" in rs._capacity_full_list(T0), False)
later = T0 + rs.CAPACITY_HOLD_SEC + 5
check("決済しないまま期限が過ぎたら、また申し込める", rs._capacity_reserve(["archive-kyutei"], "s6", later)[0], True)
rs._capacity_release(["archive-kyutei"], "s6")
check("決済画面を作れなかったときに戻す", "s6" in kv.z.get("cap:hold:archive-kyutei", {}), False)

# 同じ申込者が送り直したら、前の押さえは数えない (自分の押さえで満員と言われない)。前の押さえは残す (前の決済画面もまだ払える)
clean_a = {"email": "Parent@Example.com ", "studentName": "Student A", "courses": ["archive-chuken"]}
clean_b = {"email": "parent@example.com", "studentName": "StudentA", "courses": ["archive-chuken"]}
for i in range(4):
    wh._capacity_record(f"c{i}", ["archive-chuken"], T0)
k, prev = rs._capacity_previous(clean_a, "c-a1")
check("1回目は通る", (prev, rs._capacity_reserve(["archive-chuken"], "c-a1", T0, prev)[0]), ((), True))
kv.kv[k] = "c-a1"
k2, prev2 = rs._capacity_previous(clean_b, "c-a2")
check("同じ人と見分ける（大文字・空白の違い）", (k2 == k, prev2), (True, ("c-a1",)))
check("同じ人の2回目は通る", rs._capacity_reserve(["archive-chuken"], "c-a2", T0, prev2)[0], True)
check("前の押さえは残す", "c-a1" in kv.z["cap:hold:archive-chuken"], True)
check("別の人は止まる", rs._capacity_reserve(["archive-chuken"], "c-x", T0)[0], False)
wh._capacity_record("c-a1", ["archive-chuken"], T0 + 5)   # 本人が前の決済画面で払った
check("本人が前の画面で払っても5人を超えない", len(kv.z["cap:archive-chuken"]), 5)

# webhook が KV に書けなければ再送を頼む
kv.down = True
try:
    wh._capacity_record("w1", ["archive-kankan"], T0)
    check("KV に書けないとき webhook は再送を頼む", "例外なし", "_RetryLater")
except wh._RetryLater:
    check("KV に書けないとき webhook は再送を頼む", "_RetryLater", "_RetryLater")
kv.down = False

# 読む順：押さえを先に読む (完了への移しかえの間の 1 人を数え落とさない)
order = []
orig = rs._redis_safe
def spy(*a):
    order.append(a[0])
    return orig(*a)
rs._redis_safe = spy
rs._capacity_taken("archive-kankan", T0)
rs._redis_safe = orig
check("押さえ (ZRANGEBYSCORE) を完了 (ZRANGE) より先に読む", order.index("ZRANGEBYSCORE") < order.index("ZRANGE"), True)
check("決済画面の期限は Stripe の最短 30 分より 5 分以上長い", rs.CAPACITY_CHECKOUT_SEC >= 1800 + 300, True)

# 数え始めより前の受講者は数えない
wh._capacity_record("old1", ["archive-kankan"], rs.CAPACITY_START - 10)
check("12-17 より前の申込は定員に入れない", kv.z.get("cap:archive-kankan", {}), {})
# 同じ申込の再送は1人のまま
wh._capacity_record("k1", ["archive-kankan"], T0)
wh._capacity_record("k1", ["archive-kankan"], T0 + 99)
check("同じ申込の再送は1人", len(kv.z["cap:archive-kankan"]), 1)

# KV が読めないときは限定クラスを止める・限定でないクラスは通す
kv.down = True
check("KV が読めないとき 限定クラスは止める", rs._capacity_reserve(["archive-kankan"], "n1", T0), (False, [], True))
check("KV が読めないとき 限定でないクラスは通す", rs._capacity_reserve(["long-1"], "n2", T0), (True, [], False))
check("KV が読めないとき 満員の一覧は空（表示だけ・止めるのは申込の側）", rs._capacity_full_list(T0), [])
kv.down = False

# 値段 (2026-12-17 塾長決定)
for cid in rs.CAPACITY_COURSES:
    check(f"{cid} は月21,500円", rs.COURSES[cid]["price"], 21500)

print("✅ ALL PASS" if not ng else f"❌ {ng} 件 NG")
sys.exit(1 if ng else 0)
