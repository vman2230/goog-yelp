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
                "source_platform": "yelp",
                "yelp_posted": True,
                "yelp_url": "https://www.yelp.com/biz/tartine-bakery-san-francisco?osq=bakery",
            }
        )
        self.assertTrue(created)
        self.assertEqual(first["yelp_status"], "posted")
        self.assertEqual(first["google_status"], "pending")
        self.assertEqual(first["status"], "pending")

        second, created_again = self.db.upsert_review(
            {
                "place_name": "Tartine Bakery",
                "place_address": "600 Guerrero St, San Francisco, CA",
                "rating": 4,
                "review_text": "Updated review text.",
                "source_platform": "yelp",
                "yelp_url": "https://www.yelp.com/biz/tartine-bakery-san-francisco/",
            }
        )
        self.assertFalse(created_again)
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(second["rating"], 4)
        self.assertEqual(second["review_text"], "Updated review text.")

    def test_bidirectional_capture_and_edit_marks_needs_update(self) -> None:
        # Capture from Google Maps first
        google_rev, created = self.db.upsert_review(
            {
                "place_name": "Ferry Building",
                "place_address": "1 Ferry Building, San Francisco, CA",
                "rating": 5,
                "review_text": "Great weekend farmers market.",
                "source_platform": "google",
                "google_posted": True,
            }
        )
        self.assertTrue(created)
        self.assertEqual(google_rev["google_status"], "posted")
        self.assertEqual(google_rev["yelp_status"], "pending")

        # Mark synced on Yelp too
        both = self.db.update_review(google_rev["id"], {"yelp_status": "posted"})
        self.assertIsNotNone(both)
        self.assertEqual(both["status"], "posted")
        self.assertEqual(self.db.get_stats()["synced_both"], 1)

        # Edit review in Hub -> both posted platforms flip to needs_update
        edited = self.db.update_review(
            google_rev["id"], {"rating": 4, "review_text": "Very crowded on Saturdays."}
        )
        self.assertIsNotNone(edited)
        self.assertEqual(edited["yelp_status"], "needs_update")
        self.assertEqual(edited["google_status"], "needs_update")
        self.assertEqual(self.db.get_stats()["needs_update"], 1)

        # Updating directly from Yelp capture clears Yelp's needs_update while keeping Google's
        from_yelp, created_again = self.db.upsert_review(
            {
                "place_name": "Ferry Building",
                "place_address": "1 Ferry Building, San Francisco, CA",
                "rating": 4,
                "review_text": "Very crowded on Saturdays.",
                "source_platform": "yelp",
                "yelp_posted": True,
            }
        )
        self.assertFalse(created_again)
        self.assertEqual(from_yelp["id"], google_rev["id"])
        self.assertEqual(from_yelp["yelp_status"], "posted")
        self.assertEqual(from_yelp["google_status"], "needs_update")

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
