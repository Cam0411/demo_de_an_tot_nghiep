"""Firestore connector.

    python -m connectors.firebase.connector --test-connection     # key, database, collections, field check
    python -m connectors.firebase.connector --all                 # every collection in firebase_entities.yaml
    python -m connectors.firebase.connector --collection orders
    python -m connectors.firebase.connector --collection orders --dry-run
    python -m connectors.firebase.connector --all --start-date 2026-11-01 --end-date 2026-11-23

Entities with ``sync: full`` (all of this shop's collections: none has an updatedAt field) are read
completely on every run; documents that disappeared are marked is_deleted. With --start-date/--end-date
they are read only for documents whose created_field falls in the window (no delete marking). Entities with
``sync: incremental`` read only documents whose timestamp_field is newer than the checkpoint.
"""

from __future__ import annotations

import sys
from collections.abc import Iterator
from datetime import UTC, datetime, time, timedelta
from zoneinfo import ZoneInfo

from connectors.base.base_connector import BaseConnector, Batch, ConnectionCheck, RunContext, TransformedBatch
from connectors.base.cli import base_context, build_parser, run_cli
from connectors.base.exceptions import ConfigurationError
from connectors.firebase import transformer as T


class FirebaseConnector(BaseConnector):
    source_name = "firebase"

    def __init__(self, settings=None, repository=None, tracker=None, client=None, entities=None):
        super().__init__(settings, repository, tracker)
        self._client = client
        self.entities: dict[str, T.EntityConfig] = (
            entities if entities is not None else T.load_entities(self.settings.firebase_entities_file)
        )

    @property
    def client(self):
        if self._client is None:
            from connectors.firebase.client import FirestoreClient

            self._client = FirestoreClient(
                self.settings.firebase_project_id,
                self.settings.firebase_credentials_path,
                database=self.settings.firebase_database_id,
            )
        return self._client

    @property
    def project_id(self) -> str:
        return getattr(self.client, "project_id", None) or self.settings.firebase_project_id or "unknown"

    def resolve_entity(self, name: str, timestamp_field: str | None = None, timestamp_type: str | None = None):
        if name in self.entities:
            return self.entities[name]
        for e in self.entities.values():
            if e.collection == name:
                return e
        # Ad-hoc collection: raw + generic staging only; full scan unless a timestamp field is given.
        return T.EntityConfig(
            name=name,
            collection=name,
            sync="incremental" if timestamp_field else "full",
            timestamp_field=timestamp_field,
            timestamp_type=timestamp_type or "timestamp",
        )

    def _detect_type(self, entity: T.EntityConfig) -> str:
        """A range filter only matches values of the same type, so look at how created_field is stored."""
        try:
            doc = self.client.sample(entity.collection)
            value = T.get_path(doc.data, entity.created_field) if doc else None
        except Exception:  # noqa: BLE001 - fall back to the configured type
            value = None
        kind = T.detect_timestamp_type(value) if value is not None else entity.timestamp_type
        self.log.info("created_field type", extra={"collection": entity.collection, "type": kind})
        return kind

    def validate_config(self) -> None:
        _ = self.client  # builds the API client; raises ConfigurationError when credentials are missing

    # ---- connection --------------------------------------------------------------------
    def test_connection(self) -> ConnectionCheck:
        try:
            collections = self.client.list_collections()
            missing = [e.collection for e in self.entities.values() if e.collection not in collections]
            checks = {}
            for e in self.entities.values():
                if e.collection not in collections:
                    continue
                info: dict = {}
                try:
                    info["documents"] = self.client.count(e.collection)
                except Exception:  # noqa: BLE001 - count is informative only
                    info["documents"] = None
                doc = self.client.sample(e.collection)
                if doc:
                    fields = [e.timestamp_field, e.created_field, *e.staging_columns.values()]
                    absent = [
                        f
                        for f in fields
                        if f and f != "__id__" and not f.startswith("=") and T.get_path(doc.data, f) is None
                    ]
                    absent += [c.array for c in e.children if T.get_path(doc.data, c.array) is None]
                    info.update(sample_doc=doc.id, fields_missing_in_sample=sorted(set(absent)))
                checks[e.name] = info
            unconfigured = sorted(set(collections) - {e.collection for e in self.entities.values()})
            return ConnectionCheck(
                source="firebase",
                ok=not missing,
                detail=f"Project {self.project_id}, database {getattr(self.client, 'database', '(default)')}: "
                f"{len(collections)} collections" + (f"; configured but missing: {missing}" if missing else ""),
                extra={"entities": checks, "collections_not_configured": unconfigured},
            )
        except Exception as exc:  # noqa: BLE001
            return ConnectionCheck(source="firebase", ok=False, detail=f"{type(exc).__name__}: {exc}")

    # ---- lifecycle -----------------------------------------------------------------------
    def prepare(self, ctx: RunContext) -> RunContext:
        entity = self.resolve_entity(ctx.entity, ctx.options.get("timestamp_field"), ctx.options.get("timestamp_type"))
        ctx.options["entity_config"] = entity
        ctx.entity = entity.name
        # Only windows derived from the watermark (or a full scan) may advance it; explicit date
        # windows (backfills, reprocessing) re-read old data and must leave it untouched.
        ctx.options["advance_checkpoint"] = False
        ctx.options["filter_field"] = entity.timestamp_field
        ctx.options["filter_type"] = entity.timestamp_type
        if entity.sync == "full" and ctx.mode != "full_refresh":
            if ctx.start_date and ctx.end_date and entity.created_field:
                # Date window on a sync=full collection: read only documents CREATED in the window
                # (filter on created_field). This is a partial read, so finalize() must NOT mark
                # the documents outside the window as deleted, and the checkpoint stays untouched.
                ctx.mode = "backfill"
                ctx.options["filter_field"] = entity.created_field
                ctx.options["filter_type"] = entity.created_type or self._detect_type(entity)
                self.log.info(
                    "sync=full collection read for a date window on created_field",
                    extra={"collection": entity.collection, "field": entity.created_field},
                )
            else:
                if ctx.start_date:
                    self.log.info(
                        "collection has no created_field: reading all documents, date window ignored",
                        extra={"collection": entity.collection},
                    )
                ctx.mode = "full_refresh"
                ctx.start_date = ctx.end_date = None
        if ctx.mode == "full_refresh":
            ctx.options.update(lower=None, upper=None, advance_checkpoint=True)
            return ctx
        if not ctx.options["filter_field"]:
            raise ConfigurationError(
                f"Collection '{entity.collection}' has no timestamp_field; use --timestamp-field or --full-refresh"
            )
        tz = ZoneInfo(self.settings.business_timezone)
        now = datetime.now(UTC)
        if ctx.start_date and ctx.end_date:
            lower = datetime.combine(ctx.start_date, time.min, tzinfo=tz)
            upper = datetime.combine(ctx.end_date + timedelta(days=1), time.min, tzinfo=tz)
        else:
            watermark = self.safe_tracker(ctx).get_checkpoint("firebase", entity.name, ctx.tenant_id)
            if watermark:
                lower = datetime.fromisoformat(watermark) - timedelta(minutes=self.settings.firebase_overlap_minutes)
            else:
                lower = now - timedelta(days=self.settings.firebase_initial_lookback_days)
            upper = now
            ctx.options["advance_checkpoint"] = True
            ctx.start_date, ctx.end_date = lower.astimezone(tz).date(), upper.astimezone(tz).date()
        ctx.options.update(lower=lower, upper=upper)
        return ctx

    def extract(self, ctx: RunContext) -> Iterator[Batch]:
        e: T.EntityConfig = ctx.options["entity_config"]
        lower, upper = ctx.options["lower"], ctx.options["upper"]
        pages = self.client.iter_documents(
            e.collection,
            ctx.options.get("filter_field") if ctx.mode != "full_refresh" else None,
            T.to_firestore_bound(lower, ctx.options.get("filter_type", e.timestamp_type)) if lower else None,
            T.to_firestore_bound(upper, ctx.options.get("filter_type", e.timestamp_type)) if upper else None,
            ctx.batch_size,
        )
        for i, docs in enumerate(pages):
            yield Batch(entity=e.name, records=[d.__dict__ for d in docs], partition=f"{e.collection}:page{i}")

    def transform(self, batch: Batch, ctx: RunContext) -> TransformedBatch:
        e: T.EntityConfig = ctx.options["entity_config"]
        salt = self.settings.pii_hash_salt.get_secret_value() if self.settings.pii_hash_salt else None
        raw_rows, doc_rows, typed_rows = [], [], []
        child_rows: dict[str, list[dict]] = {c.table: [] for c in e.children}
        watermark = None
        for doc in batch.records:
            data = T.mask_pii(T.to_jsonable(doc["data"]), e.pii_fields, salt)
            updated = (
                T.parse_timestamp(T.get_path(data, e.timestamp_field), e.timestamp_type) if e.timestamp_field else None
            )
            created = (
                T.parse_timestamp(T.get_path(data, e.created_field), e.timestamp_type) if e.created_field else None
            )
            updated = updated or doc.get("update_time")
            if updated and (watermark is None or updated > watermark):
                watermark = updated
            raw_rows.append(
                {
                    "batch_id": ctx.batch_id,
                    "tenant_id": ctx.tenant_id,
                    "project_id": self.project_id,
                    "collection": e.collection,
                    "document_id": doc["id"],
                    "document_path": doc["path"],
                    "data": data,
                    "update_time": doc.get("update_time"),
                }
            )
            doc_rows.append(
                {
                    "tenant_id": ctx.tenant_id,
                    "collection": e.collection,
                    "document_id": doc["id"],
                    "data": data,
                    "source_created_at": created or doc.get("create_time"),
                    "source_updated_at": updated,
                    "is_deleted": False,
                    "last_seen_batch_id": ctx.batch_id,
                }
            )
            if e.staging_table:
                typed = T.map_staging_row(doc["id"], data, e)
                typed.update(tenant_id=ctx.tenant_id, is_deleted=False, last_seen_batch_id=ctx.batch_id)
                typed_rows.append(typed)
            for child in e.children:
                for row in T.map_child_rows(doc["id"], data, child, e.timestamp_type):
                    row.update(tenant_id=ctx.tenant_id, last_seen_batch_id=ctx.batch_id)
                    child_rows[child.table].append(row)
        return TransformedBatch(
            entity=e.name,
            raw_rows=raw_rows,
            staging_rows=doc_rows,
            partition=batch.partition,
            meta={"typed_rows": typed_rows, "child_rows": child_rows, "doc_ids": [d["id"] for d in batch.records]},
            checkpoint=watermark.isoformat() if watermark else None,
        )

    def load(self, batch: TransformedBatch, ctx: RunContext) -> int:
        e: T.EntityConfig = ctx.options["entity_config"]
        repo = self.repository
        with repo.transaction() as conn:
            repo.insert(conn, "raw_firebase_documents", batch.raw_rows)
            loaded = repo.upsert(
                conn,
                "stg_firebase_documents",
                batch.staging_rows,
                ["tenant_id", "collection", "document_id"],
                merge={"loaded_at": "now"},
            )
            if e.staging_table and batch.meta["typed_rows"]:
                repo.upsert(
                    conn,
                    e.staging_table,
                    batch.meta["typed_rows"],
                    ["tenant_id", e.staging_key],
                    merge={"loaded_at": "now"},
                )
            for child in e.children:
                # Replace the children of every parent in this batch (items can be added/removed).
                if batch.meta["doc_ids"]:
                    tbl = repo.table(child.table)
                    conn.execute(
                        tbl.delete().where(
                            (tbl.c.tenant_id == ctx.tenant_id) & (tbl.c[child.parent_key].in_(batch.meta["doc_ids"]))
                        )
                    )
                repo.insert(conn, child.table, batch.meta["child_rows"][child.table])
            if batch.checkpoint and ctx.options.get("advance_checkpoint"):
                self.tracker.set_checkpoint("firebase", e.name, ctx.tenant_id, batch.checkpoint, conn=conn)
        return loaded

    def finalize(self, ctx: RunContext, result) -> None:
        """After a full refresh, rows not seen in this run were deleted in Firestore."""
        if ctx.mode != "full_refresh":
            return
        e: T.EntityConfig = ctx.options["entity_config"]
        repo = self.repository
        params = {"t": ctx.tenant_id, "c": e.collection, "b": ctx.batch_id}
        with repo.transaction() as conn:
            res = repo.execute(
                conn,
                """UPDATE stg_firebase_documents SET is_deleted = 1, loaded_at = UTC_TIMESTAMP(6)
                    WHERE tenant_id = :t AND collection = :c AND last_seen_batch_id <> :b AND is_deleted = 0""",
                params,
            )
            result.details["documents_marked_deleted"] = res.rowcount
            if e.staging_table:
                repo.execute(
                    conn,
                    f"""UPDATE {e.staging_table} SET is_deleted = 1, loaded_at = UTC_TIMESTAMP(6)
                         WHERE tenant_id = :t AND last_seen_batch_id <> :b AND is_deleted = 0""",
                    params,
                )
            for child in e.children:  # children of deleted parents
                res = repo.execute(
                    conn,
                    f"DELETE FROM {child.table} WHERE tenant_id = :t AND last_seen_batch_id <> :b",
                    {"t": ctx.tenant_id, "b": ctx.batch_id},
                )
                result.details[f"{child.table}_removed"] = res.rowcount


def main(argv: list[str] | None = None) -> int:
    parser = build_parser("Extract Firestore collections into the warehouse")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--collection", help="Entity name from firebase_entities.yaml or a raw collection name")
    group.add_argument("--all", action="store_true", help="Run every configured entity")
    parser.add_argument("--timestamp-field", help="Incremental field for collections not in the YAML")
    parser.add_argument("--timestamp-type", choices=sorted(T.TIMESTAMP_TYPES))
    holder: dict = {}

    def factory(_args):
        holder["c"] = FirebaseConnector()
        return holder["c"]

    def contexts(args):
        names = list(holder["c"].entities) if args.all else [args.collection]
        out = []
        for name in names:
            ctx = base_context(args, "firebase", name)
            ctx.options.update(timestamp_field=args.timestamp_field, timestamp_type=args.timestamp_type)
            out.append(ctx)
        return out

    return run_cli(parser, factory, contexts, argv)


if __name__ == "__main__":
    sys.exit(main())
