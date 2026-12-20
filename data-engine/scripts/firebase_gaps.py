"""Phân tích các collection Firestore đã kéo về: còn thiếu gì, field nào chưa được map.

Đọc từ kho (stg_firebase_documents, PII đã được hash) nên không gọi Firebase và không in dữ liệu cá nhân.

    python -m scripts.firebase_gaps              # bảng tổng hợp mọi collection
    python -m scripts.firebase_gaps --fields     # thêm danh sách field + tỉ lệ có giá trị
    python -m scripts.firebase_gaps --live       # so thêm với danh sách collection thật trên Firestore
    python -m scripts.firebase_gaps --json

Mỗi dòng cho biết:
  documents   số document đang còn (chưa bị đánh dấu xoá)
  typed       có bảng staging có kiểu (stg_firebase_orders, ...) hay chỉ nằm dạng JSON
  created     tỉ lệ document có created_field (cần để kéo theo start_date/end_date)
  unmapped    field có trong dữ liệu nhưng chưa map sang cột của bảng typed
"""

from __future__ import annotations

import argparse
import json
from collections import Counter

from sqlalchemy import text

from config.settings import get_settings
from connectors.firebase import transformer as T
from storage.database import get_engine

SAMPLE = 500  # newest documents per collection used for the field profile


def _keys(data, prefix=""):
    """Top-level keys, plus one level down for maps (shippingAddress.city ...). Arrays count as one key."""
    out = []
    for k, v in (data or {}).items():
        path = f"{prefix}{k}"
        out.append(path)
        if isinstance(v, dict) and not prefix:
            out += _keys(v, f"{path}.")
    return out


def profile(conn, tenant: str, collection: str) -> tuple[int, Counter, int]:
    n = conn.execute(
        text("SELECT COUNT(*) FROM stg_firebase_documents WHERE tenant_id=:t AND collection=:c AND is_deleted=0"),
        {"t": tenant, "c": collection},
    ).scalar_one()
    rows = conn.execute(
        text(
            """SELECT data FROM stg_firebase_documents
                WHERE tenant_id=:t AND collection=:c AND is_deleted=0
                ORDER BY source_created_at DESC LIMIT :n"""
        ),
        {"t": tenant, "c": collection, "n": SAMPLE},
    ).scalars()
    counter: Counter = Counter()
    sampled = 0
    for raw in rows:
        data = json.loads(raw) if isinstance(raw, (str, bytes)) else raw
        sampled += 1
        counter.update(k for k in set(_keys(data)) if T.get_path(data, k) not in (None, "", [], {}))
    return n, counter, sampled


def analyse(live: bool = False) -> dict:
    s = get_settings()
    entities = T.load_entities(s.firebase_entities_file)
    report = {"tenant": s.tenant_id, "collections": [], "not_configured": [], "configured_missing_live": []}
    with get_engine().connect() as conn:
        seen = {
            r[0]
            for r in conn.execute(
                text("SELECT DISTINCT collection FROM stg_firebase_documents WHERE tenant_id=:t"), {"t": s.tenant_id}
            )
        }
        for e in entities.values():
            n, counter, sampled = profile(conn, s.tenant_id, e.collection)
            mapped = {p.split(".")[0] for p in e.staging_columns.values() if p != "__id__" and not p.startswith("=")}
            mapped |= {c.array for c in e.children}
            fields = {k: round(100 * v / sampled, 1) for k, v in counter.most_common()} if sampled else {}
            top = {k.split(".")[0] for k in fields}
            created_pct = fields.get(e.created_field, 0.0) if e.created_field else None
            gaps = []
            if n == 0:
                gaps.append("chưa có document nào trong kho: chạy connector cho collection này")
            if not e.staging_table:
                gaps.append("chỉ có JSON trong stg_firebase_documents (chưa có bảng typed)")
            if e.created_field and sampled and (created_pct or 0) < 95:
                gaps.append(f"{e.created_field} chỉ có ở {created_pct}% document: kéo theo ngày sẽ bỏ sót")
            if not e.created_field:
                gaps.append("không có created_field: không kéo được theo start_date/end_date")
            report["collections"].append(
                {
                    "entity": e.name,
                    "collection": e.collection,
                    "documents": n,
                    "typed_table": e.staging_table,
                    "created_field": e.created_field,
                    "created_pct": created_pct,
                    "pii_fields": e.pii_fields,
                    "unmapped": sorted(top - mapped - {e.created_field} - set(e.pii_fields)) if e.staging_table else [],
                    "fields": fields,
                    "gaps": gaps,
                }
            )
        report["not_configured"] = sorted(seen - {e.collection for e in entities.values()})
    if live:
        from connectors.firebase.client import FirestoreClient

        client = FirestoreClient(s.firebase_project_id, s.firebase_credentials_path, database=s.firebase_database_id)
        real = set(client.list_collections())
        report["not_configured"] = sorted(set(report["not_configured"]) | (real - {e.collection for e in entities.values()}))
        report["configured_missing_live"] = sorted({e.collection for e in entities.values()} - real)
    return report


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--fields", action="store_true", help="in danh sách field và tỉ lệ có giá trị")
    p.add_argument("--live", action="store_true", help="so với danh sách collection thật trên Firestore")
    p.add_argument("--json", action="store_true")
    args = p.parse_args()
    r = analyse(args.live)
    if args.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
        return
    print(f"Tenant {r['tenant']}\n")
    print(f"{'collection':<20}{'docs':>8}  {'typed table':<26}{'created':>9}  ghi chú")
    for c in r["collections"]:
        created = "-" if c["created_pct"] is None else f"{c['created_pct']}%"
        print(f"{c['collection']:<20}{c['documents']:>8}  {(c['typed_table'] or '(JSON)'):<26}{created:>9}  {'; '.join(c['gaps']) or 'OK'}")
        if c["unmapped"]:
            print(f"{'':<20}  field chưa map: {', '.join(c['unmapped'])}")
        if args.fields and c["fields"]:
            for k, pct in c["fields"].items():
                tag = " (PII, đã hash)" if k in c["pii_fields"] else ""
                print(f"{'':<24}- {k}: {pct}%{tag}")
    if r["not_configured"]:
        print("\nCollection có dữ liệu nhưng chưa khai báo trong firebase_entities.yaml:", ", ".join(r["not_configured"]))
    if r["configured_missing_live"]:
        print("Khai báo trong YAML nhưng không còn trên Firestore:", ", ".join(r["configured_missing_live"]))


if __name__ == "__main__":
    main()
