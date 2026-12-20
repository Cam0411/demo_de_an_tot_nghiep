"""Guided Firebase / Firestore setup — same idea as the Colab snippet, plus the named database.

    # copy the downloaded key to data-engine/config/firebase-service-account.json, save settings in .env, test
    python -m scripts.setup_firebase --credentials ~/Downloads/key.json --copy \
        --database-id ai-studio-anynboutiquedeco-a4d37ef0-295c-4a41-ae22-85b48221072c --write-env

    # key already at data-engine/config/firebase-service-account.json
    python -m scripts.setup_firebase --database-id <id> --write-env

    # optional safety check, like the Colab assert
    python -m scripts.setup_firebase --expected-project gen-lang-client-0342402612

Steps:
  1. Check the JSON is a service-account key; print its project and email (never the private key).
  2. List the Firestore databases of that project (AI Studio apps use a named database, not "(default)").
  3. Optionally copy the key into config/ (chmod 600) and write FIREBASE_* lines into .env.
  4. Connect: list collections, count documents, compare a sample document with firebase_entities.yaml.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from scripts.setup_ga4 import PROJECT_ROOT, SetupError, permission_warning, update_env_file, validate_key_file

CONFIG_KEY = PROJECT_ROOT / "data-engine" / "config" / "firebase-service-account.json"


def list_databases(key_path: Path, project: str) -> list[str] | None:
    """Best effort: needs datastore.databases.list (included in roles/datastore.viewer)."""
    try:
        from google.cloud.firestore_admin_v1 import FirestoreAdminClient
        from google.oauth2 import service_account

        creds = service_account.Credentials.from_service_account_file(
            str(key_path), scopes=["https://www.googleapis.com/auth/datastore"]
        )
        admin = FirestoreAdminClient(credentials=creds)
        resp = admin.list_databases(parent=f"projects/{project}", timeout=30)
        return [d.name.rsplit("/", 1)[-1] for d in resp.databases]
    except Exception:  # noqa: BLE001
        return None


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument(
        "--credentials",
        default=str(CONFIG_KEY),
        help="Service-account JSON (default: config/firebase-service-account.json)",
    )
    p.add_argument(
        "--database-id",
        help="Firestore database id (top of the Firestore console). Default: FIREBASE_DATABASE_ID or (default)",
    )
    p.add_argument("--expected-project", help="Fail if the key belongs to another project")
    p.add_argument(
        "--copy",
        action="store_true",
        help="Copy the key to data-engine/config/firebase-service-account.json (chmod 600)",
    )
    p.add_argument(
        "--write-env", action="store_true", help="Write FIREBASE_CREDENTIALS / FIREBASE_DATABASE_ID into .env"
    )
    p.add_argument("--env-file", default=str(PROJECT_ROOT / ".env"))
    p.add_argument("--skip-api-test", action="store_true")
    args = p.parse_args(argv)

    try:
        key_path = Path(args.credentials).expanduser().resolve()
        data = validate_key_file(key_path)
        project = data["project_id"]
        print("[1/4] Key file OK")
        print(f"      project: {project}")
        print(f"      service account: {data['client_email']}")
        if args.expected_project and project != args.expected_project:
            raise SetupError(f"Wrong project: the key is for {project}, expected {args.expected_project}")

        from config.settings import get_settings

        database = args.database_id or get_settings().firebase_database_id
        databases = list_databases(key_path, project)
        if databases is None:
            print("[2/4] Could not list databases (permission datastore.databases.list missing) - continuing")
        else:
            print(f"[2/4] Firestore databases in {project}: {', '.join(databases) or '(none)'}")
            if database not in databases:
                hint = next((d for d in databases if d.startswith("ai-studio")), None)
                raise SetupError(
                    f"Database '{database}' does not exist in {project}."
                    + (f" Use --database-id {hint}" if hint else " Use --database-id <one of the above>")
                )
        print(f"      using database: {database}")

        if args.copy:
            from scripts.setup_ga4 import secure_copy

            key_path = secure_copy(key_path, CONFIG_KEY)
            print(f"[3/4] Key copied to {key_path} (chmod 600)")
        if warning := permission_warning(key_path):
            print(f"      WARNING: {warning}")
        if args.write_env:
            update_env_file(
                Path(args.env_file),
                {"FIREBASE_CREDENTIALS": str(key_path), "FIREBASE_DATABASE_ID": database},
            )
            print(f"[3/4] Saved FIREBASE_CREDENTIALS and FIREBASE_DATABASE_ID to {args.env_file}")
        elif not args.copy:
            print("[3/4] Add to .env (or rerun with --write-env):")
            print(f"      FIREBASE_CREDENTIALS={key_path}\n      FIREBASE_DATABASE_ID={database}")

        if args.skip_api_test:
            print("[4/4] API test skipped")
            return 0
        print("[4/4] Connecting to Firestore ...")
        from connectors.firebase.client import FirestoreClient
        from connectors.firebase.connector import FirebaseConnector

        client = FirestoreClient(None, str(key_path), database=database)
        check = FirebaseConnector(client=client).test_connection()
    except SetupError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    except Exception as exc:  # noqa: BLE001
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1

    print(f"      {'OK' if check.ok else 'PROBLEM'}: {check.detail}")
    for name, info in (check.extra.get("entities") or {}).items():
        missing = info.get("fields_missing_in_sample") or []
        state = "fields OK" if not missing else f"fields not in sample doc: {missing}"
        print(f"      {name:<20} {str(info.get('documents', '?')):>6} docs   {state}")
    if check.extra.get("collections_not_configured"):
        print(f"      Not configured (not ingested): {check.extra['collections_not_configured']}")
    if not check.ok and "collections" in check.detail and database == "(default)":
        print("      Hint: AI Studio apps use a named database: pass --database-id ai-studio-...")
    print("\nNext: python -m connectors.firebase.connector --all --dry-run --log-format text")
    print(json.dumps({"ok": check.ok}, ensure_ascii=False))
    return 0 if check.ok else 1


if __name__ == "__main__":
    sys.exit(main())
