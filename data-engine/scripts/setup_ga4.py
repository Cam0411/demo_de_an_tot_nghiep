"""Guided GA4 setup: validate the downloaded service-account JSON, save the config, test access.

    # copy the downloaded key to data-engine/config/ga4-service-account.json and save GA4_* in .env
    python -m scripts.setup_ga4 --credentials ~/Downloads/my-project-1a2b3c.json --property-id 412345678 --copy --write-env

    # key already at data-engine/config/ga4-service-account.json
    python -m scripts.setup_ga4 --property-id 412345678 --write-env

Steps:
  1. Check the JSON is a Google service-account key (never prints the private key).
  2. Print the service-account email you must add as Viewer in GA4.
  3. Optionally copy the key to data-engine/config/ga4-service-account.json (chmod 600, git-ignored)
     and write GA4_PROPERTY_ID / GOOGLE_APPLICATION_CREDENTIALS into .env.
  4. Call the GA4 Data API: metadata, compatibility, a 7-day report, e-commerce events present.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import stat
import sys
from datetime import date, timedelta
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
CONFIG_KEY = PROJECT_ROOT / "data-engine" / "config" / "ga4-service-account.json"
REQUIRED_KEYS = ("type", "project_id", "private_key_id", "private_key", "client_email", "token_uri")


class SetupError(Exception):
    pass


def validate_key_file(path: Path) -> dict:
    if not path.exists():
        raise SetupError(f"File not found: {path}")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise SetupError(f"{path.name} is not valid JSON") from exc
    if data.get("type") != "service_account":
        hint = ""
        if "installed" in data or "web" in data:
            hint = " This looks like an OAuth client file. Create a *service account key* instead (IAM > Service Accounts > Keys > Add key > JSON)."
        raise SetupError(f"Not a service-account key (type={data.get('type')!r}).{hint}")
    missing = [k for k in REQUIRED_KEYS if not data.get(k)]
    if missing:
        raise SetupError(f"Key file is missing fields: {missing}")
    if "PASTE-FROM-DOWNLOADED-FILE" in data["private_key"]:
        raise SetupError("This is the template file. Replace it with the JSON key downloaded from Google Cloud.")
    if "BEGIN PRIVATE KEY" not in data["private_key"]:
        raise SetupError("private_key field is malformed")
    return data


def normalize_property_id(value: str) -> str:
    v = value.strip()
    if v.upper().startswith("G-"):
        raise SetupError(
            f"'{v}' is a Measurement ID. Use the numeric Property ID: GA4 > Admin > Property settings > Property ID."
        )
    v = v.removeprefix("properties/")
    if not re.fullmatch(r"\d{5,15}", v):
        raise SetupError(f"Property ID must be numeric (e.g. 412345678), got '{value}'")
    return v


def update_env_file(env_path: Path, values: dict[str, str]) -> None:
    """Set KEY=value lines in .env, keeping every other line (creates from .env.example if missing)."""
    if not env_path.exists():
        example = env_path.parent / ".env.example"
        env_path.write_text(example.read_text(encoding="utf-8") if example.exists() else "", encoding="utf-8")
    lines = env_path.read_text(encoding="utf-8").splitlines()
    remaining = dict(values)
    out = []
    for line in lines:
        m = re.match(r"^\s*([A-Z0-9_]+)\s*=", line)
        if m and m.group(1) in remaining:
            out.append(f"{m.group(1)}={remaining.pop(m.group(1))}")
        else:
            out.append(line)
    out.extend(f"{k}={v}" for k, v in remaining.items())
    env_path.write_text("\n".join(out) + "\n", encoding="utf-8")
    if os.name != "nt":
        env_path.chmod(stat.S_IRUSR | stat.S_IWUSR)


def secure_copy(src: Path, dest: Path = CONFIG_KEY) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if src.resolve() != dest.resolve():
        shutil.copyfile(src, dest)
    if os.name != "nt":
        dest.chmod(stat.S_IRUSR | stat.S_IWUSR)
    return dest


def permission_warning(path: Path) -> str | None:
    if os.name == "nt":
        return None
    mode = path.stat().st_mode
    if mode & (stat.S_IRGRP | stat.S_IROTH):
        return f"{path} is readable by other users. Run: chmod 600 '{path}'"
    return None


def test_access(property_id: str, credentials: Path) -> dict:
    from connectors.ga4.client import GA4Client
    from connectors.ga4.reports import ECOMMERCE_EVENTS, REPORTS

    client = GA4Client(property_id, str(credentials), timeout=60)
    dims, metrics = client.get_available_fields()
    report_status = {}
    for name, spec in REPORTS.items():
        missing = [m for m in spec.metrics if m not in metrics] + [d for d in spec.dimensions if d not in dims]
        ok_metrics = [m for m in spec.metrics if m in metrics]
        _, bad = client.check_compatibility(list(spec.dimensions), ok_metrics)
        required_bad = [m for m in spec.required_metrics if m in missing or m in bad]
        report_status[name] = {
            "ok": not required_bad,
            "unavailable": missing,
            "incompatible": sorted(bad),
        }
    end = date.today() - timedelta(days=1)
    traffic = client.run_report(["date"], ["sessions", "totalUsers"], end - timedelta(days=6), end, limit=10)
    sessions = sum(int(m[0]) for _, m in traffic.rows)
    events = client.run_report(["eventName"], ["eventCount"], end - timedelta(days=27), end, limit=10_000)
    event_names = {d[0] for d, _ in events.rows}
    return {
        "dimensions": len(dims),
        "metrics": len(metrics),
        "reports": report_status,
        "sessions_last_7_days": sessions,
        "property_time_zone": traffic.metadata.get("time_zone"),
        "currency": traffic.metadata.get("currency_code"),
        "ecommerce_events_found": [e for e in ECOMMERCE_EVENTS if e in event_names],
        "ecommerce_events_missing": [e for e in ECOMMERCE_EVENTS if e not in event_names],
    }


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument(
        "--credentials",
        default=str(CONFIG_KEY),
        help="Path to the downloaded service-account JSON (default: data-engine/config/ga4-service-account.json)",
    )
    p.add_argument("--property-id", required=True, help="Numeric GA4 Property ID (not G-XXXX)")
    p.add_argument(
        "--copy", action="store_true", help="Copy the key to data-engine/config/ga4-service-account.json (chmod 600)"
    )
    p.add_argument(
        "--write-env", action="store_true", help="Write GA4_PROPERTY_ID / GOOGLE_APPLICATION_CREDENTIALS into .env"
    )
    p.add_argument("--env-file", default=str(PROJECT_ROOT / ".env"))
    p.add_argument("--skip-api-test", action="store_true")
    args = p.parse_args(argv)

    try:
        key_path = Path(args.credentials).expanduser().resolve()
        data = validate_key_file(key_path)
        property_id = normalize_property_id(args.property_id)
        print("[1/4] Key file OK")
        print(f"      project: {data['project_id']}   key id: {data['private_key_id'][:8]}…")
        print("[2/4] Add this email in GA4 > Admin > Property access management > + > Viewer:")
        print(f"\n      {data['client_email']}\n")

        if args.copy:
            key_path = secure_copy(key_path)
            print(f"[3/4] Key copied to {key_path} (chmod 600)")
        if warning := permission_warning(key_path):
            print(f"      WARNING: {warning}")
        if args.write_env:
            update_env_file(
                Path(args.env_file),
                {"GA4_PROPERTY_ID": property_id, "GOOGLE_APPLICATION_CREDENTIALS": str(key_path)},
            )
            print(f"[3/4] Saved GA4_PROPERTY_ID and GOOGLE_APPLICATION_CREDENTIALS to {args.env_file}")
        elif not args.copy:
            print("[3/4] Add to .env (or rerun with --write-env):")
            print(f"      GA4_PROPERTY_ID={property_id}\n      GOOGLE_APPLICATION_CREDENTIALS={key_path}")

        if args.skip_api_test:
            print("[4/4] API test skipped")
            return 0
        print("[4/4] Testing the GA4 Data API ...")
        result = test_access(property_id, key_path)
    except SetupError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    except Exception as exc:  # noqa: BLE001 - show the actionable message from the client
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1

    print(f"      Access OK: {result['dimensions']} dimensions, {result['metrics']} metrics available")
    print(
        f"      Sessions last 7 days: {result['sessions_last_7_days']}   "
        f"(property time zone {result['property_time_zone']}, currency {result['currency']})"
    )
    for name, st in result["reports"].items():
        state = "OK" if st["ok"] else "CANNOT RUN"
        extra = []
        if st["unavailable"]:
            extra.append(f"unavailable: {st['unavailable']}")
        if st["incompatible"]:
            extra.append(f"incompatible: {st['incompatible']}")
        print(f"      report {name:<10} {state}  {'; '.join(extra)}")
    if result["ecommerce_events_missing"]:
        print(
            f"      E-commerce events not seen in 28 days: {result['ecommerce_events_missing']} "
            "(those funnel steps will be 0 until the site sends them)"
        )
    print("\nNext: python -m connectors.ga4.connector --dry-run --log-format text")
    return 0 if all(st["ok"] for st in result["reports"].values()) else 1


if __name__ == "__main__":
    sys.exit(main())
