"""Xem nhanh dữ liệu Firestore bằng cấu hình của project (không cần pytest).

    python -m scripts.check_firebase                 # mọi collection: số document + 2 document mẫu
    python -m scripts.check_firebase orders --limit 5
"""

import argparse
import json

from config.settings import get_settings
from connectors.firebase.client import FirestoreClient
from connectors.firebase.transformer import to_jsonable


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("collection", nargs="?", help="Tên collection, bỏ trống = tất cả")
    p.add_argument("--limit", type=int, default=2, help="Số document mẫu in ra")
    args = p.parse_args()

    s = get_settings()
    print("Key      :", s.firebase_credentials_path)
    print("Database :", s.firebase_database_id)
    client = FirestoreClient(s.firebase_project_id, s.firebase_credentials_path, database=s.firebase_database_id)
    print("Project  :", client.project_id)
    print("Kết nối Firestore thành công")

    names = [args.collection] if args.collection else client.list_collections()
    for name in names:
        print(f"\n===== {name}: {client.count(name)} documents =====")
        for page in client.iter_documents(name, None, batch_size=args.limit):
            for doc in page:
                print(f"--- {doc.id}")
                print(json.dumps(to_jsonable(doc.data), ensure_ascii=False, indent=2)[:2000])
            break  # chỉ trang đầu


if __name__ == "__main__":
    main()