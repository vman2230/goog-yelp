"""Place normalization, confidence scoring, and optional Google Places API lookup."""

from __future__ import annotations

import json
import re
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

STREET_SUFFIXES = {
    "st": "street",
    "str": "street",
    "ave": "avenue",
    "av": "avenue",
    "blvd": "boulevard",
    "rd": "road",
    "dr": "drive",
    "ln": "lane",
    "ct": "court",
    "pl": "place",
    "pkwy": "parkway",
    "hwy": "highway",
    "sq": "square",
    "n": "north",
    "s": "south",
    "e": "east",
    "w": "west",
}


def normalize_text(value: str) -> str:
    """Lowercase, strip accents and punctuation, and normalize whitespace."""
    if not value:
        return ""
    decomposed = unicodedata.normalize("NFKD", value)
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    cleaned = re.sub(r"[^a-z0-9\s]", " ", ascii_only.lower())
    return " ".join(cleaned.split())


def tokenize_address(address: str) -> set[str]:
    """Tokenize an address while normalizing common street abbreviations."""
    tokens = normalize_text(address).split()
    return {STREET_SUFFIXES.get(tok, tok) for tok in tokens if tok}


def token_jaccard(a: set[str], b: set[str]) -> float:
    """Compute Jaccard similarity between two token sets."""
    if not a or not b:
        return 0.0
    intersection = len(a & b)
    union = len(a | b)
    return intersection / union if union else 0.0


def score_place_match(
    source_name: str,
    source_address: str,
    candidate_name: str,
    candidate_address: str,
) -> float:
    """Score how likely two place descriptions refer to the same location (0.0 - 1.0)."""
    norm_src_name = normalize_text(source_name)
    norm_cand_name = normalize_text(candidate_name)
    if not norm_src_name or not norm_cand_name:
        return 0.0

    if norm_src_name == norm_cand_name:
        name_score = 1.0
    elif norm_src_name in norm_cand_name or norm_cand_name in norm_src_name:
        shorter = min(len(norm_src_name), len(norm_cand_name))
        longer = max(len(norm_src_name), len(norm_cand_name))
        name_score = 0.78 + 0.17 * (shorter / longer)
    else:
        name_score = token_jaccard(set(norm_src_name.split()), set(norm_cand_name.split()))

    src_addr_tokens = tokenize_address(source_address)
    cand_addr_tokens = tokenize_address(candidate_address)

    if not src_addr_tokens or not cand_addr_tokens:
        # Without both addresses, name alone cannot exceed 0.75 confidence.
        return round(min(0.75, name_score * 0.75), 3)

    addr_score = token_jaccard(src_addr_tokens, cand_addr_tokens)
    # Street number match is a strong signal when both addresses start with numbers.
    src_nums = {t for t in src_addr_tokens if t.isdigit()}
    cand_nums = {t for t in cand_addr_tokens if t.isdigit()}
    if src_nums and cand_nums and not (src_nums & cand_nums):
        addr_score *= 0.4

    combined = 0.6 * name_score + 0.4 * addr_score
    return round(max(0.0, min(1.0, combined)), 3)


def build_google_maps_search_url(place_name: str, place_address: str = "") -> str:
    """Construct a Google Maps search URL for a place name and optional address."""
    query = " ".join(part.strip() for part in (place_name, place_address) if part and part.strip())
    encoded = urllib.parse.urlencode({"api": "1", "query": query})
    return f"https://www.google.com/maps/search/?{encoded}"


def build_yelp_search_url(place_name: str, place_address: str = "") -> str:
    """Construct a Yelp search URL for a place name and optional address."""
    params: dict[str, str] = {"find_desc": place_name.strip()}
    if place_address and place_address.strip():
        params["find_loc"] = place_address.strip()
    return f"https://www.yelp.com/search?{urllib.parse.urlencode(params)}"


def lookup_google_place(
    place_name: str, place_address: str, api_key: str
) -> dict[str, Any]:
    """Use Google Places API (New) Text Search to resolve writeAReviewUri and placeId."""
    if not api_key.strip():
        return {
            "matched": False,
            "reason": "no_api_key",
            "search_url": build_google_maps_search_url(place_name, place_address),
        }

    text_query = " ".join(
        part.strip() for part in (place_name, place_address) if part and part.strip()
    )
    url = "https://places.googleapis.com/v1/places:searchText"
    body = json.dumps({"textQuery": text_query, "maxResultCount": 3}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Goog-Api-Key": api_key.strip(),
            "X-Goog-FieldMask": (
                "places.id,places.displayName,places.formattedAddress,"
                "places.googleMapsUri,places.googleMapsLinks.writeAReviewUri"
            ),
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        return {
            "matched": False,
            "reason": f"places_api_http_{exc.code}",
            "error": detail[:400],
            "search_url": build_google_maps_search_url(place_name, place_address),
        }
    except urllib.error.URLError as exc:
        return {
            "matched": False,
            "reason": "places_api_network_error",
            "error": str(exc.reason),
            "search_url": build_google_maps_search_url(place_name, place_address),
        }

    candidates = data.get("places") or []
    best_candidate: dict[str, Any] | None = None
    best_score = -1.0

    for cand in candidates:
        cand_name = (cand.get("displayName") or {}).get("text", "")
        cand_addr = cand.get("formattedAddress", "")
        score = score_place_match(place_name, place_address, cand_name, cand_addr)
        if score > best_score:
            best_score = score
            links = cand.get("googleMapsLinks") or {}
            best_candidate = {
                "google_place_id": cand.get("id", ""),
                "matched_name": cand_name,
                "matched_address": cand_addr,
                "google_maps_url": cand.get("googleMapsUri", ""),
                "google_write_review_url": links.get("writeAReviewUri", ""),
                "confidence": score,
            }

    if not best_candidate:
        return {
            "matched": False,
            "reason": "no_results",
            "search_url": build_google_maps_search_url(place_name, place_address),
        }

    return {
        "matched": True,
        **best_candidate,
        "search_url": build_google_maps_search_url(place_name, place_address),
    }
