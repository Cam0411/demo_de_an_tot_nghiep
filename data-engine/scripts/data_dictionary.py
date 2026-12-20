"""Field documentation for the DA team (step 7): one section per table copied to BigQuery.

    python -m scripts.data_dictionary                 # writes ../docs/data_dictionary.md
    python -m scripts.data_dictionary --out file.md

Generated from MySQL information_schema + the sync settings (partition, cluster, mode), so it always
matches the real tables. Column meanings come from MySQL column comments: add a COMMENT in a migration
and re-run this script to document a field.
"""

from __future__ import annotations

import argparse
import sys
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import text

from storage.bigquery_sync import DEFAULT_TABLES, RAW_TABLES, mysql_to_bq_type

DEFAULT_OUT = Path(__file__).resolve().parents[2] / "docs" / "data_dictionary.md"

GRAIN = {
    "stg_ga4_traffic": "1 ngày × nguồn/phương tiện/chiến dịch/thiết bị/quốc gia (GA4)",
    "stg_ga4_events": "1 ngày × sự kiện × nguồn/phương tiện (GA4)",
    "stg_ga4_ecommerce": "1 ngày × sự kiện thương mại điện tử × nguồn/phương tiện (GA4)",
    "stg_firebase_orders": "1 đơn hàng (Firestore orders)",
    "stg_firebase_order_items": "1 sản phẩm trong 1 đơn (mảng items của đơn)",
    "stg_firebase_products": "1 sản phẩm",
    "stg_firebase_transactions": "1 giao dịch thanh toán của đơn (Firestore transactions)",
    "stg_firebase_documents": "1 document Firestore bất kỳ (JSON đầy đủ)",
    "stg_sepay_transactions": "1 giao dịch ngân hàng (gộp webhook + API theo dedupe_key)",
    "fact_orders": "1 đơn hàng đã chuẩn hoá (is_revenue = tính doanh thu)",
    "fact_payments": "1 giao dịch ngân hàng đã ghép với đơn (match_status)",
    "fact_ga4_traffic_daily": "1 ngày × chiều traffic GA4",
    "mart_daily_business": "1 ngày kinh doanh (giờ Việt Nam) × tenant",
    "mart_marketing_channel_daily": "1 ngày × nguồn/phương tiện",
    "mart_payment_daily": "1 ngày × tài khoản × chiều tiền × trạng thái ghép đơn",
    "ops_pipeline_runs": "1 lần chạy của 1 log_type",
    "ops_data_quality_results": "1 lần kiểm tra của 1 quy tắc chất lượng",
    "ops_reconciliation_results": "1 lần đối soát × ngày",
}


def build(engine) -> str:
    specs = list(DEFAULT_TABLES) + list(RAW_TABLES)
    with engine.connect() as conn:
        cols = (
            conn.execute(
                text(
                    """SELECT c.table_name tbl, c.column_name col, c.column_type ctype, c.data_type dtype,
                          c.is_nullable nullable, c.numeric_precision prec, c.numeric_scale scale,
                          c.column_comment cmt, (k.column_name IS NOT NULL) is_pk
                     FROM information_schema.columns c
                     LEFT JOIN information_schema.key_column_usage k
                       ON k.table_schema = c.table_schema AND k.table_name = c.table_name
                      AND k.column_name = c.column_name AND k.constraint_name = 'PRIMARY'
                    WHERE c.table_schema = DATABASE()
                    ORDER BY c.table_name, c.ordinal_position"""
                )
            )
            .mappings()
            .all()
        )
    by_table: dict[str, list] = {}
    for r in cols:
        by_table.setdefault(r["tbl"], []).append(r)
    out = [
        "# Tài liệu trường dữ liệu (BigQuery dataset `data_flow`)",
        "",
        f"_Sinh tự động bởi `python -m scripts.data_dictionary` lúc {datetime.now(UTC):%Y-%m-%d %H:%M} UTC — "
        "đừng sửa tay; thêm COMMENT cho cột trong migration rồi chạy lại._",
        "",
        "- Mọi thời điểm (TIMESTAMP) là **UTC**; ngày kinh doanh (`business_date`, `order_date`, `payment_date`) "
        "theo giờ **Việt Nam**.",
        "- Tiền là **NUMERIC/INT64 VND**, không dùng số thực.",
        "- Mỗi dòng có thêm `_synced_at`: lúc dòng được chép từ MySQL sang BigQuery.",
        "- Cách chép: `upsert` = chỉ gửi dòng mới/sửa theo mốc rồi thay theo khoá chính; `window` = thay lại "
        "các ngày gần nhất; `full` = thay cả bảng.",
        "",
    ]
    for spec in specs:
        rows = by_table.get(spec.name)
        if not rows:
            continue
        keys = [r["col"] for r in rows if r["is_pk"]]
        mode = "upsert" if spec.watermark else ("window" if spec.date_column else "full")
        part = spec.partition or spec.date_column
        out += [
            f"## `{spec.name}`",
            "",
            f"- **Một dòng là:** {GRAIN.get(spec.name, '—')}",
            f"- **Khoá duy nhất:** {', '.join(f'`{k}`' for k in keys) or '—'}",
            f"- **Partition:** {f'`{part}` (theo ngày)' if part else '—'} · **Cluster:** "
            f"{', '.join(f'`{c}`' for c in spec.cluster if c in {r['col'] for r in rows}) or '—'}",
            f"- **Cách chép sang BigQuery:** {mode}"
            + (f" (mốc `{spec.watermark}`)" if spec.watermark else "")
            + (f" (cửa sổ theo `{spec.date_column}`)" if mode == "window" else ""),
            "",
            "| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |",
            "|---|---|---|---|---|",
        ]
        for r in rows:
            bq = mysql_to_bq_type(r["dtype"], r["ctype"], r["prec"], r["scale"])
            req = "khoá" if r["is_pk"] else ("có" if r["nullable"] == "NO" else "")
            note = (r["cmt"] or "").replace("|", "/")
            out.append(f"| `{r['col']}` | {bq} | {r['ctype']} | {req} | {note} |")
        out.append("")
    return "\n".join(out)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = p.parse_args(argv)
    from storage.database import get_engine

    args.out.write_text(build(get_engine()), encoding="utf-8")
    print(f"wrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
