"""CLI entry point for the Yelp -> Google Maps Local Review Hub."""

from __future__ import annotations

import argparse
from pathlib import Path

from .app import create_server


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Run the Yelp -> Google Maps Review Cross-Poster Local Hub"
    )
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765)")
    parser.add_argument(
        "--db",
        default=str(Path(__file__).resolve().parent.parent / "data" / "reviews.db"),
        help="Path to SQLite database",
    )
    args = parser.parse_args()

    server = create_server(host=args.host, port=args.port, db_path=args.db)
    print(f"Yelp -> Google Maps Review Hub running at http://{args.host}:{args.port}")
    print(f"Database: {args.db}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
