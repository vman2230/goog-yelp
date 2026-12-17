import unittest

from server.matcher import (
    build_google_maps_search_url,
    build_yelp_search_url,
    normalize_text,
    score_place_match,
)


class TestMatcher(unittest.TestCase):
    def test_normalize_text_strips_accents_and_punctuation(self) -> None:
        self.assertEqual(normalize_text("Café Réveillé!"), "cafe reveille")

    def test_score_place_match_exact_and_abbreviated_street(self) -> None:
        score = score_place_match(
            "Tartine Bakery",
            "600 Guerrero St, San Francisco, CA",
            "Tartine Bakery",
            "600 Guerrero Street, San Francisco, CA 94110",
        )
        self.assertGreaterEqual(score, 0.85)

    def test_score_place_match_penalizes_wrong_street_number(self) -> None:
        score = score_place_match(
            "Blue Bottle Coffee",
            "66 Mint St, San Francisco, CA",
            "Blue Bottle Coffee",
            "300 Webster St, Oakland, CA",
        )
        self.assertLess(score, 0.8)

    def test_score_place_match_caps_when_address_missing(self) -> None:
        score = score_place_match("Golden Gate Bridge", "", "Golden Gate Bridge", "")
        self.assertLessEqual(score, 0.75)

    def test_build_google_maps_search_url(self) -> None:
        url = build_google_maps_search_url("Tartine Bakery", "600 Guerrero St")
        self.assertIn("https://www.google.com/maps/search/?", url)
        self.assertIn("Tartine+Bakery", url)

    def test_build_yelp_search_url(self) -> None:
        url = build_yelp_search_url("Tartine Bakery", "San Francisco, CA")
        self.assertIn("https://www.yelp.com/search?", url)
        self.assertIn("find_desc=Tartine+Bakery", url)
        self.assertIn("find_loc=San+Francisco", url)


if __name__ == "__main__":
    unittest.main()
