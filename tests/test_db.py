import tempfile
import unittest
from pathlib import Path

from server.db import ReviewDatabase


class TestReviewDatabase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = ReviewDatabase(Path(self.tmp.name) / "test.db")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_upsert_creates_and_deduplicates_by_yelp_url(self) -> None:
        first, created = self.db.upsert_review(
            {
                "place_name": "Tartine Bakery",
                "place_address": "600 Guerrero St, San Francisco, CA",
                "rating": 5,
                "review_text": "Amazing morning buns.",
                "yelp_url": "https://www.yelp.com/biz/tartine-bakery-san-francisco?osq=bakery",
            }
        )
        self.assertTrue(created)
        self.assertEqual(first["status"], "pending")

        second, created_again = self.db.upsert_review(
            {
                "place_name": "Tartine Bakery",
                "place_address": "600 Guerrero St, San Francisco, CA",
                "rating": 4,
                "review_text": "Updated review text.",
                "yelp_url": "https://www.yelp.com/biz/tartine-bakery-san-francisco/",
            }
        )
        self.assertFalse(created_again)
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(second["rating"], 4)
        self.assertEqual(second["review_text"], "Updated review text.")

    def test_update_status_sets_posted_at(self) -> None:
        review, _ = self.db.upsert_review(
            {
                "place_name": "Golden Gate Bridge",
                "rating": 5,
                "review_text": "Iconic views at sunset.",
            }
        )
        updated = self.db.update_review(review["id"], {"status": "posted"})
        self.assertIsNotNone(updated)
        self.assertEqual(updated["status"], "posted")
        self.assertTrue(updated["posted_at"])

    def test_validation_rejects_invalid_rating(self) -> None:
        with self.assertRaises(ValueError):
            self.db.upsert_review(
                {"place_name": "Cafe", "rating": 7, "review_text": "Oops"}
            )

    def test_settings_update_and_threshold_clamping(self) -> None:
        updated = self.db.update_settings(
            {"submission_mode": "auto", "auto_submit_threshold": 1.4}
        )
        self.assertEqual(updated["submission_mode"], "auto")
        self.assertEqual(updated["auto_submit_threshold"], 1.0)


if __name__ == "__main__":
    unittest.main()
