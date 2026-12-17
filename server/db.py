"""SQLite storage for reviews, cross-post logs, and settings."""

from __future__ import annotations

import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

DEFAULT_SETTINGS: dict[str, Any] = {
    "submission_mode": "prefill",  # "prefill" | "auto"
    "auto_submit_threshold": 0.85,
    "google_places_api_key": "",
    "append_yelp_attribution": False,
    "attribution_text": "",
}

VALID_STATUSES = {"pending", "in_progress", "posted", "skipped", "failed"}
VALID_MODES = {"prefill", "auto"}


def utc_now_iso() -> str:
    """Return the current UTC timestamp in ISO-8601 format."""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


class ReviewDatabase:
    """Thread-safe wrapper around SQLite for review queue and settings."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        if str(self.db_path) != ":memory:":
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS reviews (
                    id TEXT PRIMARY KEY,
                    dedupe_key TEXT UNIQUE,
                    place_name TEXT NOT NULL,
                    place_address TEXT NOT NULL DEFAULT '',
                    category TEXT NOT NULL DEFAULT '',
                    rating INTEGER NOT NULL,
                    review_text TEXT NOT NULL,
                    photos_json TEXT NOT NULL DEFAULT '[]',
                    yelp_url TEXT NOT NULL DEFAULT '',
                    yelp_review_id TEXT NOT NULL DEFAULT '',
                    yelp_date TEXT NOT NULL DEFAULT '',
                    google_place_id TEXT NOT NULL DEFAULT '',
                    google_maps_url TEXT NOT NULL DEFAULT '',
                    google_write_review_url TEXT NOT NULL DEFAULT '',
                    match_confidence REAL NOT NULL DEFAULT 0.0,
                    status TEXT NOT NULL DEFAULT 'pending',
                    last_error TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    posted_at TEXT NOT NULL DEFAULT ''
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL
                )
                """
            )
            for key, value in DEFAULT_SETTINGS.items():
                conn.execute(
                    "INSERT OR IGNORE INTO settings (key, value_json) VALUES (?, ?)",
                    (key, json.dumps(value)),
                )

    @staticmethod
    def compute_dedupe_key(
        place_name: str, place_address: str, yelp_review_id: str, yelp_url: str
    ) -> str:
        """Build a stable deduplication key for an imported Yelp review."""
        if yelp_review_id.strip():
            return f"yelp_rid:{yelp_review_id.strip()}"
        if yelp_url.strip():
            clean_url = yelp_url.strip().split("?")[0].rstrip("/").lower()
            return f"yelp_url:{clean_url}"
        norm_name = " ".join(place_name.lower().split())
        norm_addr = " ".join(place_address.lower().split())
        return f"place:{norm_name}|{norm_addr}"

    @staticmethod
    def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        item = dict(row)
        try:
            item["photos"] = json.loads(item.pop("photos_json", "[]"))
        except json.JSONDecodeError:
            item["photos"] = []
        return item

    def list_reviews(
        self, status: str | None = None, query: str | None = None
    ) -> list[dict[str, Any]]:
        """Return reviews ordered by most recently updated first."""
        sql = "SELECT * FROM reviews WHERE 1=1"
        params: list[Any] = []
        if status and status != "all":
            sql += " AND status = ?"
            params.append(status)
        if query and query.strip():
            like = f"%{query.strip()}%"
            sql += " AND (place_name LIKE ? OR place_address LIKE ? OR review_text LIKE ? OR category LIKE ?)"
            params.extend([like, like, like, like])
        sql += " ORDER BY updated_at DESC, created_at DESC"
        with self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
        return [self._row_to_dict(row) for row in rows]

    def get_review(self, review_id: str) -> dict[str, Any] | None:
        """Fetch a single review by ID."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM reviews WHERE id = ?", (review_id,)
            ).fetchone()
        return self._row_to_dict(row) if row else None

    def upsert_review(self, payload: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        """Insert a review or update an existing one matching dedupe_key.

        Returns (review_dict, created_bool).
        """
        place_name = str(payload.get("place_name", "")).strip()
        if not place_name:
            raise ValueError("place_name is required")

        try:
            rating = int(payload.get("rating", 0))
        except (TypeError, ValueError) as exc:
            raise ValueError("rating must be an integer between 1 and 5") from exc
        if rating < 1 or rating > 5:
            raise ValueError("rating must be between 1 and 5")

        review_text = str(payload.get("review_text", "")).strip()
        place_address = str(payload.get("place_address", "")).strip()
        category = str(payload.get("category", "")).strip()
        yelp_url = str(payload.get("yelp_url", "")).strip()
        yelp_review_id = str(payload.get("yelp_review_id", "")).strip()
        yelp_date = str(payload.get("yelp_date", "")).strip()
        google_place_id = str(payload.get("google_place_id", "")).strip()
        google_maps_url = str(payload.get("google_maps_url", "")).strip()
        google_write_review_url = str(payload.get("google_write_review_url", "")).strip()
        photos = payload.get("photos") or []
        if not isinstance(photos, list):
            photos = []
        photos_json = json.dumps([str(p) for p in photos if p])

        status = str(payload.get("status", "pending")).strip() or "pending"
        if status not in VALID_STATUSES:
            raise ValueError(f"Invalid status: {status}")

        dedupe_key = self.compute_dedupe_key(
            place_name, place_address, yelp_review_id, yelp_url
        )
        now = utc_now_iso()

        with self._connect() as conn:
            existing = conn.execute(
                "SELECT * FROM reviews WHERE dedupe_key = ?", (dedupe_key,)
            ).fetchone()
            if existing:
                conn.execute(
                    """
                    UPDATE reviews
                    SET place_name = ?,
                        place_address = COALESCE(NULLIF(?, ''), place_address),
                        category = COALESCE(NULLIF(?, ''), category),
                        rating = ?,
                        review_text = ?,
                        photos_json = CASE WHEN ? != '[]' THEN ? ELSE photos_json END,
                        yelp_url = COALESCE(NULLIF(?, ''), yelp_url),
                        yelp_date = COALESCE(NULLIF(?, ''), yelp_date),
                        google_place_id = COALESCE(NULLIF(?, ''), google_place_id),
                        google_maps_url = COALESCE(NULLIF(?, ''), google_maps_url),
                        google_write_review_url = COALESCE(NULLIF(?, ''), google_write_review_url),
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        place_name,
                        place_address,
                        category,
                        rating,
                        review_text,
                        photos_json,
                        photos_json,
                        yelp_url,
                        yelp_date,
                        google_place_id,
                        google_maps_url,
                        google_write_review_url,
                        now,
                        existing["id"],
                    ),
                )
                row = conn.execute(
                    "SELECT * FROM reviews WHERE id = ?", (existing["id"],)
                ).fetchone()
                return self._row_to_dict(row), False

            review_id = str(payload.get("id") or uuid.uuid4())
            posted_at = now if status == "posted" else ""
            conn.execute(
                """
                INSERT INTO reviews (
                    id, dedupe_key, place_name, place_address, category,
                    rating, review_text, photos_json, yelp_url, yelp_review_id,
                    yelp_date, google_place_id, google_maps_url,
                    google_write_review_url, match_confidence, status,
                    last_error, created_at, updated_at, posted_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    review_id,
                    dedupe_key,
                    place_name,
                    place_address,
                    category,
                    rating,
                    review_text,
                    photos_json,
                    yelp_url,
                    yelp_review_id,
                    yelp_date,
                    google_place_id,
                    google_maps_url,
                    google_write_review_url,
                    float(payload.get("match_confidence", 0.0) or 0.0),
                    status,
                    str(payload.get("last_error", "")),
                    now,
                    now,
                    posted_at,
                ),
            )
            row = conn.execute(
                "SELECT * FROM reviews WHERE id = ?", (review_id,)
            ).fetchone()
            return self._row_to_dict(row), True

    def update_review(
        self, review_id: str, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        """Apply partial updates to an existing review."""
        existing = self.get_review(review_id)
        if not existing:
            return None

        allowed_fields = {
            "place_name",
            "place_address",
            "category",
            "rating",
            "review_text",
            "yelp_url",
            "yelp_date",
            "google_place_id",
            "google_maps_url",
            "google_write_review_url",
            "match_confidence",
            "status",
            "last_error",
        }
        set_clauses: list[str] = []
        params: list[Any] = []

        for field, value in updates.items():
            if field == "photos" and isinstance(value, list):
                set_clauses.append("photos_json = ?")
                params.append(json.dumps([str(p) for p in value if p]))
                continue
            if field not in allowed_fields:
                continue
            if field == "rating":
                rating = int(value)
                if rating < 1 or rating > 5:
                    raise ValueError("rating must be between 1 and 5")
                value = rating
            elif field == "status":
                if value not in VALID_STATUSES:
                    raise ValueError(f"Invalid status: {value}")
                if value == "posted" and not existing.get("posted_at"):
                    set_clauses.append("posted_at = ?")
                    params.append(utc_now_iso())
            set_clauses.append(f"{field} = ?")
            params.append(value)

        if not set_clauses:
            return existing

        set_clauses.append("updated_at = ?")
        params.append(utc_now_iso())
        params.append(review_id)

        with self._connect() as conn:
            conn.execute(
                f"UPDATE reviews SET {', '.join(set_clauses)} WHERE id = ?", params
            )
        return self.get_review(review_id)

    def delete_review(self, review_id: str) -> bool:
        """Delete a review by ID. Returns True if a row was removed."""
        with self._connect() as conn:
            cursor = conn.execute("DELETE FROM reviews WHERE id = ?", (review_id,))
            return cursor.rowcount > 0

    def get_stats(self) -> dict[str, int]:
        """Return counts grouped by status."""
        counts = {s: 0 for s in VALID_STATUSES}
        counts["total"] = 0
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT status, COUNT(*) AS cnt FROM reviews GROUP BY status"
            ).fetchall()
        for row in rows:
            counts[row["status"]] = row["cnt"]
            counts["total"] += row["cnt"]
        return counts

    def get_settings(self) -> dict[str, Any]:
        """Return all application settings merged with defaults."""
        result = dict(DEFAULT_SETTINGS)
        with self._connect() as conn:
            rows = conn.execute("SELECT key, value_json FROM settings").fetchall()
        for row in rows:
            try:
                result[row["key"]] = json.loads(row["value_json"])
            except json.JSONDecodeError:
                pass
        return result

    def update_settings(self, updates: dict[str, Any]) -> dict[str, Any]:
        """Validate and persist settings updates."""
        current = self.get_settings()
        with self._connect() as conn:
            for key, value in updates.items():
                if key not in DEFAULT_SETTINGS:
                    continue
                if key == "submission_mode" and value not in VALID_MODES:
                    raise ValueError(f"submission_mode must be one of {VALID_MODES}")
                if key == "auto_submit_threshold":
                    value = max(0.5, min(1.0, float(value)))
                if key == "append_yelp_attribution":
                    value = bool(value)
                conn.execute(
                    """
                    INSERT INTO settings (key, value_json) VALUES (?, ?)
                    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
                    """,
                    (key, json.dumps(value)),
                )
                current[key] = value
        return current
