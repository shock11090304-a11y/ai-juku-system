#!/usr/bin/env python3
"""志望大学・学部別 対策クラスの料金 (2026-11-19 塾長決定):
1クラス目 12,500円・2クラス目から1クラスにつき 6,000円。
2026-12-17 塾長決定: 1クラス目は 21,500円 (2クラス目からは 6,000円のまま)。サーバ (api/register-subscribe.py) と courses.json の両方を確かめる。"""
import importlib.util, json, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("rs", ROOT / "api/register-subscribe.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
ARC = ["archive-kankan", "archive-kyutei", "archive-ninki", "archive-chuken", "archive-soukei", "archive-gmarch"]
ng = 0
def check(label, got, want):
    global ng
    ok = got == want
    print(("✅" if ok else "❌"), label, got, "" if ok else f"(期待 {want})")
    ng += 0 if ok else 1
for n, want in [(1, 21500), (2, 27500), (3, 33500), (4, 39500), (5, 45500), (6, 51500)]:
    check(f"対策クラス {n} つ", m._calculate_fee(ARC[:n], [])[0], want)
check("並べ方が逆でも同じ", m._calculate_fee(list(reversed(ARC[:2])), [])[0], 27500)
check("【早慶】＋【GMARCH】は2クラス目6,000円 (2026-12-19)", m._calculate_fee(["archive-soukei", "archive-gmarch"], [])[0], 27500)
check("集団の早慶クラス＋対策クラス【早慶】は割り引かない", m._calculate_fee(["soukei", "archive-soukei"], [])[0], 34000)
check("ほかのコースは割り引かない", m._calculate_fee(["gmarch", "soukei", "archive-chuken"], [])[0], 46500)
check("設備費は1回だけ", m._calculate_fee(ARC[:2], ["facility-1350"])[0], 28850)
cj = json.loads((ROOT / "payment/courses.json").read_text(encoding="utf-8"))
for c in cj["courses"]:
    if c["id"] in ARC:
        check(f"courses.json {c['id']} group/addPrice", (c.get("group"), c.get("addPrice")), ("taisaku", 6000))
        check(f"サーバ {c['id']} group/addPrice", (m.COURSES[c["id"]].get("group"), m.COURSES[c["id"]].get("addPrice")), ("taisaku", 6000))
print("✅ ALL PASS" if not ng else f"❌ {ng} 件 NG")
sys.exit(1 if ng else 0)
