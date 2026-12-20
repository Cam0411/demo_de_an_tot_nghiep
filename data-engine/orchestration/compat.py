"""Airflow 3 (airflow.sdk) imports with a fallback for Airflow 2.x deployments."""

from __future__ import annotations

try:  # Airflow 3.x
    from airflow.sdk import Asset, Param, dag, get_current_context, task
except ImportError:  # pragma: no cover - Airflow 2.x
    from airflow.datasets import Dataset as Asset  # type: ignore[no-redef]
    from airflow.decorators import dag, task  # type: ignore[no-redef]
    from airflow.models.param import Param  # type: ignore[no-redef]
    from airflow.operators.python import get_current_context  # type: ignore[no-redef]

__all__ = ["Asset", "Param", "dag", "task", "get_current_context"]
