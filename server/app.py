"""HTTP server exposing the Local Review Hub UI and REST API."""

from __future__ import annotations

import json
import mimetypes
import urllib.parse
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


class ReviewHubHandler(BaseHTTPRequestHandler):
    """Serves static dashboard assets and JSON API endpoints."""

    server_version = "GoogYelpHub/1.0"

    def __init__(self, *args: Any, db: ReviewDatabase, **kwargs: Any) -> None:
        self.db = db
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

    def _read_json_body(self) -> dict[str, Any]:
        length_raw = self.headers.get("Content-Length", "0")
        try:
            length = int(length_raw)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length") from exc
        if length <= 0:
            return {}
        if length > 2_000_000:
            raise ValueError("Payload too large")
        raw = self.rfile.read(length).decode("utf-8")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError("Invalid JSON body") from exc
        if not isinstance(parsed, dict):
            raise ValueError("JSON body must be an object")
        return parsed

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

        self._serve_static(path)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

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
            deleted = self.db.delete_review(review_id)
            if not deleted:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Review not found"})
                return
            self._send_json(HTTPStatus.OK, {"deleted": True, "id": review_id})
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
    handler_cls = partial(ReviewHubHandler, db=db)
    return ThreadingHTTPServer((host, port), handler_cls)
