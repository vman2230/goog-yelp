"""SQLite storage for bi-directional Yelp <-> Google Maps reviews and settings."""

from __future__ import annotations

import hashlib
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
VALID_PLATFORM_STATUSES = {
    "none",
    "pending",
    "in_progress",
    "posted",
    "needs_update",
    "skipped",
    "failed",
}
VALID_PLATFORMS = {"yelp", "google", "hub"}
VALID_MODES = {"prefill", "auto"}


def utc_now_iso() -> str:
    """Return the current UTC timestamp in ISO-8601 format."""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def compute_content_hash(rating: int, review_text: str) -> str:
    """Return a short hash of rating + normalized review text to detect edits."""
    payload = f"{int(rating)}::{' '.join((review_text or '').split())}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


class ReviewDatabase:
    """Thread-safe wrapper around SQLite for bi-directional review sync and settings."""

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
                    source_platform TEXT NOT NULL DEFAULT 'yelp',
                    yelp_url TEXT NOT NULL DEFAULT '',
                    yelp_review_id TEXT NOT NULL DEFAULT '',
                    yelp_date TEXT NOT NULL DEFAULT '',
                    yelp_status TEXT NOT NULL DEFAULT 'pending',
                    yelp_synced_hash TEXT NOT NULL DEFAULT '',
                    yelp_posted_at TEXT NOT NULL DEFAULT '',
                    google_place_id TEXT NOT NULL DEFAULT '',
                    google_maps_url TEXT NOT NULL DEFAULT '',
                    google_write_review_url TEXT NOT NULL DEFAULT '',
                    google_review_id TEXT NOT NULL DEFAULT '',
                    google_date TEXT NOT NULL DEFAULT '',
                    google_status TEXT NOT NULL DEFAULT 'pending',
                    google_synced_hash TEXT NOT NULL DEFAULT '',
                    match_confidence REAL NOT NULL DEFAULT 0.0,
                    status TEXT NOT NULL DEFAULT 'pending',
                    last_error TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    posted_at TEXT NOT NULL DEFAULT ''
                )
                """
            )
            self._migrate_columns(conn)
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

    def _migrate_columns(self, conn: sqlite3.Connection) -> None:
        existing_cols = {
            row["name"] for row in conn.execute("PRAGMA table_info(reviews)").fetchall()
        }
        migrations = {
            "source_platform": "TEXT NOT NULL DEFAULT 'yelp'",
            "yelp_status": "TEXT NOT NULL DEFAULT 'pending'",
            "yelp_synced_hash": "TEXT NOT NULL DEFAULT ''",
            "yelp_posted_at": "TEXT NOT NULL DEFAULT ''",
            "google_review_id": "TEXT NOT NULL DEFAULT ''",
            "google_date": "TEXT NOT NULL DEFAULT ''",
            "google_status": "TEXT NOT NULL DEFAULT 'pending'",
            "google_synced_hash": "TEXT NOT NULL DEFAULT ''",
        }
        for col, ddl in migrations.items():
            if col not in existing_cols:
                conn.execute(f"ALTER TABLE reviews ADD COLUMN {col} {ddl}")

        # Backfill legacy rows cleanly.
        rows = conn.execute("SELECT * FROM reviews").fetchall()
        for row in rows:
            updates: dict[str, Any] = {}
            c_hash = compute_content_hash(row["rating"], row["review_text"])
            if row["status"] == "posted" and row["google_status"] == "pending":
                updates["google_status"] = "posted"
                updates["google_synced_hash"] = c_hash
            if row["yelp_url"] and row["yelp_status"] == "pending" and row["source_platform"] == "yelp":
                # Legacy captures from Yelp were already posted or drafted on Yelp.
                if row["status"] == "posted":
                    updates["yelp_status"] = "posted"
                    updates["yelp_synced_hash"] = c_hash
            if updates:
                clauses = ", ".join(f"{k} = ?" for k in updates)
                conn.execute(
                    f"UPDATE reviews SET {clauses} WHERE id = ?",
                    [*updates.values(), row["id"]],
                )

    @staticmethod
    def compute_dedupe_key(
        place_name: str,
        place_address: str,
        yelp_review_id: str = "",
        yelp_url: str = "",
        google_review_id: str = "",
        google_place_id: str = "",
    ) -> str:
        """Build a stable deduplication key across Yelp and Google Maps."""
        if yelp_review_id.strip():
            return f"yelp_rid:{yelp_review_id.strip()}"
        if google_review_id.strip():
            return f"google_rid:{google_review_id.strip()}"
        if yelp_url.strip() and "/biz/" in yelp_url:
            clean_url = yelp_url.strip().split("?")[0].rstrip("/").lower()
            return f"yelp_url:{clean_url}"
        if google_place_id.strip():
            return f"google_pid:{google_place_id.strip()}"
        norm_name = " ".join(place_name.lower().split())
        norm_addr = " ".join(place_address.lower().split())
        return f"place:{norm_name}|{norm_addr}"

    @staticmethod
    def _derive_overall_status(yelp_status: str, google_status: str) -> str:
        if yelp_status == "posted" and google_status == "posted":
            return "posted"
        if "in_progress" in (yelp_status, google_status):
            return "in_progress"
        if "failed" in (yelp_status, google_status):
            return "failed"
        if yelp_status == "skipped" and google_status == "skipped":
            return "skipped"
        return "pending"

    @staticmethod
    def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        item = dict(row)
        try:
            item["photos"] = json.loads(item.pop("photos_json", "[]"))
        except json.JSONDecodeError:
            item["photos"] = []
        return item

    def list_reviews(
        self,
        status: str | None = None,
        query: str | None = None,
        platform_filter: str | None = None,
    ) -> list[dict[str, Any]]:
        """Return reviews ordered by most recently updated first."""
        sql = "SELECT * FROM reviews WHERE 1=1"
        params: list[Any] = []
        if status and status != "all":
            if status == "needs_update":
                sql += " AND (yelp_status = 'needs_update' OR google_status = 'needs_update')"
            else:
                sql += " AND status = ?"
                params.append(status)
        if platform_filter == "needs_google":
            sql += " AND google_status IN ('pending', 'needs_update', 'in_progress', 'failed')"
        elif platform_filter == "needs_yelp":
            sql += " AND yelp_status IN ('pending', 'needs_update', 'in_progress', 'failed')"
        elif platform_filter == "synced_both":
            sql += " AND yelp_status = 'posted' AND google_status = 'posted'"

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

    def _find_matching_row(
        self, conn: sqlite3.Connection, payload: dict[str, Any], dedupe_key: str
    ) -> sqlite3.Row | None:
        row = conn.execute(
            "SELECT * FROM reviews WHERE dedupe_key = ?", (dedupe_key,)
        ).fetchone()
        if row:
            return row
        # Also match by normalized place_name (+ address if present) so capturing from
        # Google Maps merges cleanly with an existing Yelp entry (and vice versa).
        norm_name = " ".join(str(payload.get("place_name", "")).lower().split())
        norm_addr = " ".join(str(payload.get("place_address", "")).lower().split())
        if not norm_name:
            return None
        candidates = conn.execute(
            "SELECT * FROM reviews WHERE LOWER(TRIM(place_name)) = ?", (norm_name,)
        ).fetchall()
        for cand in candidates:
            cand_addr = " ".join((cand["place_address"] or "").lower().split())
            if not norm_addr or not cand_addr or norm_addr == cand_addr:
                return cand
        return None

    def upsert_review(self, payload: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        """Insert or update a review from Yelp, Google Maps, or Hub.

        Automatically detects edits relative to synced platform hashes and marks
        the peer platform as 'needs_update' when content changes.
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
        source_platform = str(payload.get("source_platform", "yelp")).strip().lower() or "yelp"
        if source_platform not in VALID_PLATFORMS:
            raise ValueError(f"Invalid source_platform: {source_platform}")

        yelp_url = str(payload.get("yelp_url", "")).strip()
        yelp_review_id = str(payload.get("yelp_review_id", "")).strip()
        yelp_date = str(payload.get("yelp_date", "")).strip()
        google_place_id = str(payload.get("google_place_id", "")).strip()
        google_maps_url = str(payload.get("google_maps_url", "")).strip()
        google_write_review_url = str(payload.get("google_write_review_url", "")).strip()
        google_review_id = str(payload.get("google_review_id", "")).strip()
        google_date = str(payload.get("google_date", "")).strip()
        photos = payload.get("photos") or []
        if not isinstance(photos, list):
            photos = []
        photos_json = json.dumps([str(p) for p in photos if p])

        c_hash = compute_content_hash(rating, review_text)
        now = utc_now_iso()
        dedupe_key = self.compute_dedupe_key(
            place_name,
            place_address,
            yelp_review_id=yelp_review_id,
            yelp_url=yelp_url,
            google_review_id=google_review_id,
            google_place_id=google_place_id,
        )

        with self._connect() as conn:
            existing = self._find_matching_row(conn, payload, dedupe_key)
            if existing:
                yelp_status = payload.get("yelp_status") or existing["yelp_status"]
                google_status = payload.get("google_status") or existing["google_status"]
                yelp_synced_hash = existing["yelp_synced_hash"]
                google_synced_hash = existing["google_synced_hash"]
                yelp_posted_at = existing["yelp_posted_at"]
                posted_at = existing["posted_at"]

                # If source is explicitly Yelp or Google (captured live), mark that side synced.
                if source_platform == "yelp" and payload.get("yelp_posted", True):
                    yelp_status = payload.get("yelp_status") or "posted"
                    yelp_synced_hash = c_hash
                    if not yelp_posted_at:
                        yelp_posted_at = now
                    if google_status == "posted" and google_synced_hash and google_synced_hash != c_hash:
                        google_status = "needs_update"
                elif source_platform == "google" and payload.get("google_posted", True):
                    google_status = payload.get("google_status") or "posted"
                    google_synced_hash = c_hash
                    if not posted_at:
                        posted_at = now
                    if yelp_status == "posted" and yelp_synced_hash and yelp_synced_hash != c_hash:
                        yelp_status = "needs_update"
                else:
                    if yelp_status == "posted" and yelp_synced_hash and yelp_synced_hash != c_hash:
                        yelp_status = "needs_update"
                    if google_status == "posted" and google_synced_hash and google_synced_hash != c_hash:
                        google_status = "needs_update"

                overall_status = payload.get("status") or self._derive_overall_status(
                    yelp_status, google_status
                )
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
                        yelp_review_id = COALESCE(NULLIF(?, ''), yelp_review_id),
                        yelp_date = COALESCE(NULLIF(?, ''), yelp_date),
                        yelp_status = ?,
                        yelp_synced_hash = ?,
                        yelp_posted_at = ?,
                        google_place_id = COALESCE(NULLIF(?, ''), google_place_id),
                        google_maps_url = COALESCE(NULLIF(?, ''), google_maps_url),
                        google_write_review_url = COALESCE(NULLIF(?, ''), google_write_review_url),
                        google_review_id = COALESCE(NULLIF(?, ''), google_review_id),
                        google_date = COALESCE(NULLIF(?, ''), google_date),
                        google_status = ?,
                        google_synced_hash = ?,
                        status = ?,
                        posted_at = ?,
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
                        yelp_review_id,
                        yelp_date,
                        yelp_status,
                        yelp_synced_hash,
                        yelp_posted_at,
                        google_place_id,
                        google_maps_url,
                        google_write_review_url,
                        google_review_id,
                        google_date,
                        google_status,
                        google_synced_hash,
                        overall_status,
                        posted_at,
                        now,
                        existing["id"],
                    ),
                )
                row = conn.execute(
                    "SELECT * FROM reviews WHERE id = ?", (existing["id"],)
                ).fetchone()
                return self._row_to_dict(row), False

            # New record
            yelp_status = str(payload.get("yelp_status") or "").strip()
            google_status = str(payload.get("google_status") or "").strip()
            yelp_synced_hash = ""
            google_synced_hash = ""
            yelp_posted_at = ""
            posted_at = ""

            if source_platform == "yelp":
                if not yelp_status:
                    yelp_status = "posted" if payload.get("yelp_posted") else "pending"
                if not google_status:
                    google_status = "pending"
                if yelp_status == "posted":
                    yelp_synced_hash = c_hash
                    yelp_posted_at = now
            elif source_platform == "google":
                if not google_status:
                    google_status = "posted" if payload.get("google_posted", True) else "pending"
                if not yelp_status:
                    yelp_status = "pending"
                if google_status == "posted":
                    google_synced_hash = c_hash
                    posted_at = now
            else:  # "hub" draft
                yelp_status = yelp_status or "pending"
                google_status = google_status or "pending"

            for ps in (yelp_status, google_status):
                if ps not in VALID_PLATFORM_STATUSES:
                    raise ValueError(f"Invalid platform status: {ps}")

            overall_status = str(payload.get("status") or "").strip() or self._derive_overall_status(
                yelp_status, google_status
            )
            if overall_status not in VALID_STATUSES:
                raise ValueError(f"Invalid status: {overall_status}")

            review_id = str(payload.get("id") or uuid.uuid4())
            conn.execute(
                """
                INSERT INTO reviews (
                    id, dedupe_key, place_name, place_address, category,
                    rating, review_text, photos_json, source_platform,
                    yelp_url, yelp_review_id, yelp_date, yelp_status, yelp_synced_hash, yelp_posted_at,
                    google_place_id, google_maps_url, google_write_review_url,
                    google_review_id, google_date, google_status, google_synced_hash,
                    match_confidence, status, last_error, created_at, updated_at, posted_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                    source_platform,
                    yelp_url,
                    yelp_review_id,
                    yelp_date,
                    yelp_status,
                    yelp_synced_hash,
                    yelp_posted_at,
                    google_place_id,
                    google_maps_url,
                    google_write_review_url,
                    google_review_id,
                    google_date,
                    google_status,
                    google_synced_hash,
                    float(payload.get("match_confidence", 0.0) or 0.0),
                    overall_status,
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
        """Apply partial updates, automatically marking already-posted platforms as needs_update on edit."""
        existing = self.get_review(review_id)
        if not existing:
            return None

        allowed_fields = {
            "place_name",
            "place_address",
            "category",
            "rating",
            "review_text",
            "source_platform",
            "yelp_url",
            "yelp_review_id",
            "yelp_date",
            "yelp_status",
            "google_place_id",
            "google_maps_url",
            "google_write_review_url",
            "google_review_id",
            "google_date",
            "google_status",
            "match_confidence",
            "status",
            "last_error",
        }

        next_rating = int(updates.get("rating", existing["rating"]))
        if next_rating < 1 or next_rating > 5:
            raise ValueError("rating must be between 1 and 5")
        next_text = str(updates.get("review_text", existing["review_text"])).strip()
        new_hash = compute_content_hash(next_rating, next_text)
        content_changed = ("rating" in updates or "review_text" in updates) and (
            new_hash
            != compute_content_hash(existing["rating"], existing["review_text"])
        )

        yelp_status = str(updates.get("yelp_status", existing["yelp_status"]))
        google_status = str(updates.get("google_status", existing["google_status"]))
        if yelp_status not in VALID_PLATFORM_STATUSES:
            raise ValueError(f"Invalid yelp_status: {yelp_status}")
        if google_status not in VALID_PLATFORM_STATUSES:
            raise ValueError(f"Invalid google_status: {google_status}")

        yelp_synced_hash = existing.get("yelp_synced_hash", "")
        google_synced_hash = existing.get("google_synced_hash", "")
        yelp_posted_at = existing.get("yelp_posted_at", "")
        posted_at = existing.get("posted_at", "")
        now = utc_now_iso()

        # Legacy status='posted' maps to google_status='posted' when google_status wasn't passed.
        legacy_posted = updates.get("status") == "posted" and "google_status" not in updates
        if legacy_posted:
            google_status = "posted"

        if "yelp_status" in updates and yelp_status == "posted":
            yelp_synced_hash = new_hash
            yelp_posted_at = now
        elif content_changed and existing["yelp_status"] == "posted" and "yelp_status" not in updates:
            if yelp_synced_hash != new_hash:
                yelp_status = "needs_update"

        if (legacy_posted or "google_status" in updates) and google_status == "posted":
            google_synced_hash = new_hash
            posted_at = now
        elif content_changed and existing["google_status"] == "posted" and "google_status" not in updates:
            if google_synced_hash != new_hash:
                google_status = "needs_update"

        derived_status = updates.get("status")
        if derived_status is not None and derived_status not in VALID_STATUSES:
            raise ValueError(f"Invalid status: {derived_status}")
        if not derived_status or "yelp_status" in updates or "google_status" in updates or content_changed:
            derived_status = self._derive_overall_status(yelp_status, google_status)

        set_clauses: list[str] = []
        params: list[Any] = []
        for field, value in updates.items():
            if field == "photos" and isinstance(value, list):
                set_clauses.append("photos_json = ?")
                params.append(json.dumps([str(p) for p in value if p]))
                continue
            if field not in allowed_fields or field in {
                "status",
                "yelp_status",
                "google_status",
            }:
                continue
            if field == "rating":
                value = next_rating
            set_clauses.append(f"{field} = ?")
            params.append(value)

        set_clauses.extend(
            [
                "yelp_status = ?",
                "yelp_synced_hash = ?",
                "yelp_posted_at = ?",
                "google_status = ?",
                "google_synced_hash = ?",
                "posted_at = ?",
                "status = ?",
                "updated_at = ?",
            ]
        )
        params.extend(
            [
                yelp_status,
                yelp_synced_hash,
                yelp_posted_at,
                google_status,
                google_synced_hash,
                posted_at,
                derived_status,
                now,
                review_id,
            ]
        )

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
        """Return counts across overall status and per-platform sync needs."""
        counts: dict[str, int] = {s: 0 for s in VALID_STATUSES}
        counts["total"] = 0
        counts["needs_google"] = 0
        counts["needs_yelp"] = 0
        counts["needs_update"] = 0
        counts["synced_both"] = 0
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT status, yelp_status, google_status FROM reviews"
            ).fetchall()
        for row in rows:
            counts["total"] += 1
            if row["status"] in counts:
                counts[row["status"]] += 1
            if row["google_status"] in ("pending", "needs_update", "in_progress", "failed"):
                counts["needs_google"] += 1
            if row["yelp_status"] in ("pending", "needs_update", "in_progress", "failed"):
                counts["needs_yelp"] += 1
            if "needs_update" in (row["yelp_status"], row["google_status"]):
                counts["needs_update"] += 1
            if row["yelp_status"] == "posted" and row["google_status"] == "posted":
                counts["synced_both"] += 1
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
