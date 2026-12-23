"""HTTP server exposing the Local Review Hub UI and REST API."""

from __future__ import annotations

import base64
import json
import mimetypes
import tempfile
import urllib.parse
import uuid
from functools import partial
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from .db import ReviewDatabase
from .matcher import (
    build_google_maps_search_url,
    build_yelp_search_url,
    lookup_google_place,
)
from .qrcode import detect_lan_ip, qr_png, qr_svg

STATIC_DIR = Path(__file__).resolve().parent / "static"
MAX_JSON_BYTES = 2_000_000
MAX_UPLOAD_BYTES = 15_000_000
ALLOWED_IMAGE_TYPES = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/heic": ".heic",
    "image/heif": ".heif",
}
ALLOWED_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".heic", ".heif"}


class ReviewHubHandler(BaseHTTPRequestHandler):
    """Serves static dashboard assets and JSON API endpoints."""

    server_version = "GoogYelpHub/1.0"

    def __init__(
        self,
        *args: Any,
        db: ReviewDatabase,
        uploads_dir: Path,
        **kwargs: Any,
    ) -> None:
        self.db = db
        self.uploads_dir = uploads_dir
        super().__init__(*args, **kwargs)

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Keep terminal logs clean and readable.
        print(f"[hub] {self.address_string()} - {format % args}")

    def _send_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header(
            "Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS"
        )
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self, max_bytes: int = MAX_JSON_BYTES) -> dict[str, Any]:
        length_raw = self.headers.get("Content-Length", "0")
        try:
            length = int(length_raw)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length") from exc
        if length <= 0:
            return {}
        if length > max_bytes:
            raise ValueError("Payload too large")
        raw = self.rfile.read(length).decode("utf-8")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError("Invalid JSON body") from exc
        if not isinstance(parsed, dict):
            raise ValueError("JSON body must be an object")
        return parsed

    def _safe_upload_path(self, filename: str) -> Path | None:
        clean = urllib.parse.unquote(filename).strip()
        if (
            not clean
            or "/" in clean
            or "\\" in clean
            or ".." in clean
            or clean.startswith(".")
        ):
            return None
        base = self.uploads_dir.resolve()
        candidate = (base / clean).resolve()
        if candidate.parent != base:
            return None
        return candidate

    def _decode_photo_upload(self) -> tuple[bytes, str]:
        content_type = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if content_type.startswith("image/"):
            ext = ALLOWED_IMAGE_TYPES.get(content_type)
            if not ext:
                raise ValueError(f"Unsupported image type: {content_type}")
            length_raw = self.headers.get("Content-Length", "0")
            try:
                length = int(length_raw)
            except ValueError as exc:
                raise ValueError("Invalid Content-Length") from exc
            if length <= 0:
                raise ValueError("Empty image payload")
            if length > MAX_UPLOAD_BYTES:
                raise ValueError("Photo exceeds 15 MB limit")
            return self.rfile.read(length), ext

        body = self._read_json_body(max_bytes=MAX_UPLOAD_BYTES + 5_000_000)
        data_url = str(body.get("data_url") or "").strip()
        orig_name = str(body.get("filename") or "").strip()
        if not data_url:
            raise ValueError("data_url is required")

        ext = ""
        b64_payload = data_url
        if data_url.startswith("data:"):
            if "," not in data_url:
                raise ValueError("Invalid data_url format")
            header, b64_payload = data_url.split(",", 1)
            mime = header[5:].split(";")[0].strip().lower()
            if mime and mime != "application/octet-stream":
                ext = ALLOWED_IMAGE_TYPES.get(mime, "")
                if not ext:
                    raise ValueError(f"Unsupported image type: {mime}")

        if not ext and orig_name:
            suffix = Path(orig_name).suffix.lower()
            if suffix in ALLOWED_IMAGE_EXTS:
                ext = ".jpg" if suffix == ".jpeg" else suffix
        if not ext:
            ext = ".jpg"

        try:
            raw_bytes = base64.b64decode(b64_payload, validate=True)
        except Exception as exc:  # noqa: BLE001
            raise ValueError("Invalid base64 image data") from exc
        if not raw_bytes:
            raise ValueError("Uploaded image is empty")
        if len(raw_bytes) > MAX_UPLOAD_BYTES:
            raise ValueError("Photo exceeds 15 MB limit")
        return raw_bytes, ext

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(HTTPStatus.NO_CONTENT)
        self._send_cors_headers()
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/api/health":
            host_header = self.headers.get("Host", "")
            port = self.server.server_address[1]
            lan_ip = detect_lan_ip()
            lan_url = f"http://{lan_ip}:{port}" if lan_ip else ""
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "service": "goog-yelp-hub",
                    "stats": self.db.get_stats(),
                    "request_host": host_header,
                    "lan_ip": lan_ip or "",
                    "lan_url": lan_url,
                },
            )
            return

        if path in ("/api/qr.svg", "/api/qr.png"):
            port = self.server.server_address[1]
            lan_ip = detect_lan_ip()
            default_url = f"http://{lan_ip}:{port}" if lan_ip else f"http://127.0.0.1:{port}"
            target_url = ((query.get("url") or [default_url])[0]).strip() or default_url
            try:
                if path.endswith(".svg"):
                    body = qr_svg(target_url).encode("utf-8")
                    ctype = "image/svg+xml; charset=utf-8"
                else:
                    body = qr_png(target_url)
                    ctype = "image/png"
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            self.send_response(HTTPStatus.OK)
            self._send_cors_headers()
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return

        if path == "/api/reviews":
            status_filter = (query.get("status") or ["all"])[0]
            platform_filter = (query.get("platform") or [""])[0]
            q_filter = (query.get("q") or [""])[0]
            reviews = self.db.list_reviews(
                status=status_filter, query=q_filter, platform_filter=platform_filter
            )
            self._send_json(
                HTTPStatus.OK,
                {"reviews": reviews, "stats": self.db.get_stats()},
            )
            return

        if path.startswith("/api/reviews/"):
            review_id = path[len("/api/reviews/") :].strip("/")
            review = self.db.get_review(review_id)
            if not review:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Review not found"})
                return
            self._send_json(HTTPStatus.OK, {"review": review})
            return

        if path == "/api/settings":
            settings = self.db.get_settings()
            # Mask API key slightly only? Return actual flag + masked preview + raw?
            # Local-only server: return settings directly so the user can edit them in UI.
            self._send_json(HTTPStatus.OK, {"settings": settings})
            return

        if path == "/api/export":
            reviews = self.db.list_reviews()
            self._send_json(HTTPStatus.OK, {"reviews": reviews})
            return

        if path.startswith("/api/photos/"):
            filename = path[len("/api/photos/") :]
            candidate = self._safe_upload_path(filename)
            if not candidate or not candidate.is_file():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Photo not found"})
                return
            content_type, _ = mimetypes.guess_type(str(candidate))
            data = candidate.read_bytes()
            self.send_response(HTTPStatus.OK)
            self._send_cors_headers()
            self.send_header("Content-Type", content_type or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
            self.end_headers()
            self.wfile.write(data)
            return

        self._serve_static(path)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/photos":
            try:
                raw_bytes, ext = self._decode_photo_upload()
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            self.uploads_dir.mkdir(parents=True, exist_ok=True)
            saved_name = f"{uuid.uuid4().hex}{ext}"
            (self.uploads_dir / saved_name).write_bytes(raw_bytes)
            self._send_json(
                HTTPStatus.CREATED,
                {
                    "photo": {
                        "url": f"/api/photos/{saved_name}",
                        "filename": saved_name,
                        "size": len(raw_bytes),
                    }
                },
            )
            return

        try:
            body = self._read_json_body()
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if path == "/api/reviews":
            try:
                review, created = self.db.upsert_review(body)
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            if not review.get("google_maps_url"):
                search_url = build_google_maps_search_url(
                    review["place_name"], review["place_address"]
                )
                review = (
                    self.db.update_review(review["id"], {"google_maps_url": search_url})
                    or review
                )
            if not review.get("yelp_url"):
                yelp_search_url = build_yelp_search_url(
                    review["place_name"], review["place_address"]
                )
                review = (
                    self.db.update_review(review["id"], {"yelp_url": yelp_search_url})
                    or review
                )
            code = HTTPStatus.CREATED if created else HTTPStatus.OK
            self._send_json(code, {"review": review, "created": created})
            return

        if path == "/api/reviews/bulk":
            items = body.get("reviews")
            if not isinstance(items, list):
                self._send_json(
                    HTTPStatus.BAD_REQUEST, {"error": "reviews array is required"}
                )
                return
            results: list[dict[str, Any]] = []
            created_count = 0
            for item in items:
                if not isinstance(item, dict):
                    continue
                try:
                    review, created = self.db.upsert_review(item)
                    if created:
                        created_count += 1
                    results.append(review)
                except ValueError:
                    continue
            self._send_json(
                HTTPStatus.OK,
                {
                    "reviews": results,
                    "created_count": created_count,
                    "total_processed": len(results),
                },
            )
            return

        if path.startswith("/api/reviews/") and path.endswith("/resolve"):
            review_id = path[len("/api/reviews/") : -len("/resolve")].strip("/")
            review = self.db.get_review(review_id)
            if not review:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Review not found"})
                return
            settings = self.db.get_settings()
            result = lookup_google_place(
                review["place_name"],
                review["place_address"],
                str(settings.get("google_places_api_key", "")),
            )
            if result.get("matched"):
                review = (
                    self.db.update_review(
                        review_id,
                        {
                            "google_place_id": result.get("google_place_id", ""),
                            "google_maps_url": result.get("google_maps_url", "")
                            or result.get("search_url", ""),
                            "google_write_review_url": result.get(
                                "google_write_review_url", ""
                            ),
                            "match_confidence": result.get("confidence", 0.0),
                        },
                    )
                    or review
                )
            else:
                review = (
                    self.db.update_review(
                        review_id,
                        {"google_maps_url": result.get("search_url", "")},
                    )
                    or review
                )
            self._send_json(HTTPStatus.OK, {"review": review, "lookup": result})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint"})

    def do_PATCH(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            body = self._read_json_body()
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if path == "/api/settings":
            try:
                settings = self.db.update_settings(body)
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            self._send_json(HTTPStatus.OK, {"settings": settings})
            return

        if path.startswith("/api/reviews/"):
            review_id = path[len("/api/reviews/") :].strip("/")
            try:
                updated = self.db.update_review(review_id, body)
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            if not updated:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Review not found"})
                return
            self._send_json(HTTPStatus.OK, {"review": updated})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint"})

    def do_DELETE(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path.startswith("/api/reviews/"):
            review_id = path[len("/api/reviews/") :].strip("/")
            existing = self.db.get_review(review_id)
            deleted = self.db.delete_review(review_id)
            if not deleted:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Review not found"})
                return
            if existing:
                for photo_url in existing.get("photos") or []:
                    if isinstance(photo_url, str) and photo_url.startswith("/api/photos/"):
                        candidate = self._safe_upload_path(
                            photo_url[len("/api/photos/") :]
                        )
                        if candidate and candidate.is_file():
                            candidate.unlink(missing_ok=True)
            self._send_json(HTTPStatus.OK, {"deleted": True, "id": review_id})
            return

        if path.startswith("/api/photos/"):
            filename = path[len("/api/photos/") :]
            candidate = self._safe_upload_path(filename)
            if not candidate or not candidate.is_file():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Photo not found"})
                return
            candidate.unlink()
            self._send_json(HTTPStatus.OK, {"deleted": True, "filename": candidate.name})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint"})

    def _serve_static(self, url_path: str) -> None:
        rel_path = "index.html" if url_path in ("", "/") else url_path.lstrip("/")
        candidate = (STATIC_DIR / rel_path).resolve()
        if not str(candidate).startswith(str(STATIC_DIR.resolve())) or not candidate.is_file():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return
        content_type, _ = mimetypes.guess_type(str(candidate))
        data = candidate.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def create_server(
    host: str = "127.0.0.1",
    port: int = 8765,
    db_path: str | Path = "data/reviews.db",
) -> ThreadingHTTPServer:
    """Create a configured ThreadingHTTPServer instance."""
    db = ReviewDatabase(db_path)
    if str(db_path) == ":memory:":
        uploads_dir = Path(tempfile.mkdtemp(prefix="goog-yelp-uploads-"))
    else:
        uploads_dir = Path(db_path).resolve().parent / "uploads"
    uploads_dir.mkdir(parents=True, exist_ok=True)
    handler_cls = partial(ReviewHubHandler, db=db, uploads_dir=uploads_dir)
    return ThreadingHTTPServer((host, port), handler_cls)
