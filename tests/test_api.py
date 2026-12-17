from __future__ import annotations

import json
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

from server.app import create_server


class TestHubApi(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        db_path = Path(self.tmp.name) / "api_test.db"
        self.server = create_server(host="127.0.0.1", port=0, db_path=db_path)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.tmp.cleanup()

    def _request(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=data,
            method=method,
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_health_and_review_lifecycle(self) -> None:
        status, health = self._request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(health["ok"])

        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/", timeout=5) as page:
            self.assertEqual(page.status, 200)
            self.assertIn("Goog-Yelp Review Hub", page.read().decode("utf-8"))

        with urllib.request.urlopen(
            f"http://127.0.0.1:{self.port}/api/qr.svg?url=http%3A%2F%2F192.168.0.167%3A8765",
            timeout=5,
        ) as qr_resp:
            self.assertEqual(qr_resp.status, 200)
            self.assertIn("<svg", qr_resp.read().decode("utf-8"))

        status, created = self._request(
            "POST",
            "/api/reviews",
            {
                "place_name": "Coit Tower",
                "place_address": "1 Telegraph Hill Blvd, San Francisco, CA",
                "category": "Landmark",
                "rating": 5,
                "review_text": "360-degree views over the bay!",
            },
        )
        self.assertEqual(status, 201)
        review_id = created["review"]["id"]
        self.assertIn("google.com/maps/search", created["review"]["google_maps_url"])
        self.assertIn("yelp.com/search", created["review"]["yelp_url"])

        status, listing = self._request("GET", "/api/reviews?platform=needs_google")
        self.assertEqual(status, 200)
        self.assertEqual(len(listing["reviews"]), 1)

        status, patched = self._request(
            "PATCH",
            f"/api/reviews/{review_id}",
            {"yelp_status": "posted", "google_status": "posted"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(patched["review"]["status"], "posted")

        status, synced_list = self._request("GET", "/api/reviews?platform=synced_both")
        self.assertEqual(status, 200)
        self.assertEqual(len(synced_list["reviews"]), 1)

        status, deleted = self._request("DELETE", f"/api/reviews/{review_id}")
        self.assertEqual(status, 200)
        self.assertTrue(deleted["deleted"])


if __name__ == "__main__":
    unittest.main()
