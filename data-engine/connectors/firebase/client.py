"""Cloud Firestore access with cursor pagination.

Equivalent to the Colab snippet::

    cred = credentials.Certificate(key_path); firebase_admin.initialize_app(cred); db = firestore.client()

but it also selects a NAMED database. Google AI Studio apps store data in a database such as
``ai-studio-<app>-<uuid>``, not in ``(default)``; ``firestore.client()`` alone would read ``(default)``.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential

from connectors.base.exceptions import ConfigurationError, ConnectorAuthError, SourceUnavailableError


@dataclass
class FirestoreDoc:
    id: str
    path: str
    data: dict[str, Any]
    update_time: datetime | None
    create_time: datetime | None


class _Transient(Exception):
    pass


def read_key_project(credentials_path: str) -> str:
    p = Path(credentials_path)
    if not p.exists():
        raise ConfigurationError(
            f"Firebase key not found: {p}. Put the service-account JSON at data-engine/config/firebase-service-account.json "
            "or set FIREBASE_CREDENTIALS"
        )
    data = json.loads(p.read_text(encoding="utf-8"))
    if data.get("type") != "service_account":
        raise ConfigurationError(f"{p.name} is not a service-account key")
    return data["project_id"]


class FirestoreClient:
    def __init__(
        self,
        project_id: str | None,
        credentials_path: str | None,
        database: str = "(default)",
        timeout: int = 60,
    ):
        from google.cloud import firestore

        if credentials_path:
            from google.oauth2 import service_account

            key_project = read_key_project(credentials_path)
            creds = service_account.Credentials.from_service_account_file(
                credentials_path, scopes=["https://www.googleapis.com/auth/datastore"]
            )
            self.project_id = project_id or key_project
            self.service_account_email = creds.service_account_email
            self._db = firestore.Client(project=self.project_id, credentials=creds, database=database)
        else:
            if not project_id:
                raise ConfigurationError(
                    "Missing Firebase key: put it at data-engine/config/firebase-service-account.json "
                    "or set FIREBASE_CREDENTIALS / FIREBASE_PROJECT_ID"
                )
            self.project_id = project_id
            self.service_account_email = None
            self._db = firestore.Client(project=project_id, database=database)
        self.database = database
        self.timeout = timeout

    def list_collections(self, limit: int = 100) -> list[str]:
        return [c.id for c in self._guard(lambda: list(self._db.collections(retry=None, timeout=self.timeout)))][:limit]

    def sample(self, collection: str) -> FirestoreDoc | None:
        docs = self._guard(lambda: list(self._db.collection(collection).limit(1).stream(timeout=self.timeout)))
        return self._wrap(docs[0]) if docs else None

    def count(self, collection: str) -> int:
        result = self._guard(lambda: self._db.collection(collection).count().get(timeout=self.timeout))
        return int(result[0][0].value)

    def iter_documents(
        self,
        collection: str,
        timestamp_field: str | None,
        lower: Any = None,
        upper: Any = None,
        batch_size: int = 500,
    ) -> Iterator[list[FirestoreDoc]]:
        """Yield pages ordered by ``timestamp_field`` (incremental) or by document id (full scan).

        ``start_after(snapshot)`` uses the order-by value plus the implicit ``__name__`` tie-breaker,
        so documents sharing a timestamp are never skipped or repeated.
        """
        from google.cloud.firestore_v1.base_query import FieldFilter

        base = self._db.collection(collection)
        if timestamp_field:
            if lower is not None:
                base = base.where(filter=FieldFilter(timestamp_field, ">=", lower))
            if upper is not None:
                base = base.where(filter=FieldFilter(timestamp_field, "<", upper))
            base = base.order_by(timestamp_field)
        else:
            base = base.order_by("__name__")
        last = None
        while True:
            query = base.limit(batch_size)
            if last is not None:
                query = query.start_after(last)
            snapshots = self._fetch(query)
            if not snapshots:
                return
            yield [self._wrap(s) for s in snapshots]
            if len(snapshots) < batch_size:
                return
            last = snapshots[-1]

    # ---- internals -----------------------------------------------------------------
    @staticmethod
    def _wrap(snap) -> FirestoreDoc:
        return FirestoreDoc(
            id=snap.id,
            path=snap.reference.path,
            data=snap.to_dict() or {},
            update_time=snap.update_time,
            create_time=snap.create_time,
        )

    @retry(
        retry=retry_if_exception_type(_Transient),
        stop=stop_after_attempt(5),
        wait=wait_exponential(multiplier=2, min=2, max=60),
        reraise=True,
    )
    def _fetch_retry(self, query):
        return self._guard(lambda: list(query.stream(timeout=self.timeout)), transient=True)

    def _fetch(self, query):
        try:
            return self._fetch_retry(query)
        except _Transient as exc:
            raise SourceUnavailableError(f"Firestore unavailable after retries: {exc}") from exc

    def _key_rejected(self, exc: Exception) -> ConnectorAuthError:
        return ConnectorAuthError(
            f"Google rejected the service-account key {self.service_account_email or ''} (key deleted/disabled, "
            f"or wrong clock on this machine). Create a new JSON key in IAM > Service Accounts > Keys. ({exc})"
        )

    def _guard(self, fn, transient: bool = False):
        from google.api_core import exceptions as gexc
        from google.auth.exceptions import RefreshError

        try:
            return fn()
        except RefreshError as exc:
            raise self._key_rejected(exc) from exc
        except gexc.RetryError as exc:
            if "invalid_grant" in str(exc):
                raise self._key_rejected(exc) from exc
            raise SourceUnavailableError(str(exc)) from exc
        except gexc.NotFound as exc:
            raise ConfigurationError(
                f"Firestore database '{self.database}' not found in project {self.project_id}. "
                "Copy the database id shown at the top of the Firestore console into FIREBASE_DATABASE_ID. "
                f"({exc.message})"
            ) from exc
        except (gexc.Unauthenticated, gexc.PermissionDenied) as exc:
            raise ConnectorAuthError(
                f"Firestore denied access for {self.service_account_email or 'these credentials'} "
                f"(project {self.project_id}, database {self.database}). Give the service account the role "
                f"'Cloud Datastore Viewer' in IAM, and check the key belongs to this project. ({exc.message})"
            ) from exc
        except gexc.FailedPrecondition as exc:
            # Usually a missing composite index; the message contains the console link to create it.
            raise ConfigurationError(f"Firestore query needs an index or setting: {exc.message}") from exc
        except (
            gexc.ServiceUnavailable,
            gexc.DeadlineExceeded,
            gexc.InternalServerError,
            gexc.ResourceExhausted,
        ) as exc:
            if "invalid_grant" in str(exc):  # auth failure surfaced as 503 by the gRPC metadata plugin
                raise self._key_rejected(exc) from exc
            if transient:
                raise _Transient(str(exc)) from exc
            raise SourceUnavailableError(str(exc)) from exc
