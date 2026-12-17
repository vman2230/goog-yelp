"""CLI entry point for the Yelp -> Google Maps Local Review Hub."""

from __future__ import annotations

import argparse
import socket
from pathlib import Path

from .app import create_server


def detect_lan_ip() -> str | None:
    """Best-effort detection of the Mac's LAN IPv4 address."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        ip = sock.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    finally:
        sock.close()
    try:
        ip = socket.gethostbyname(socket.gethostname())
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    return None


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Run the Yelp -> Google Maps Review Cross-Poster Local Hub"
    )
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument(
        "--lan",
        action="store_true",
        help="Bind to 0.0.0.0 and print your LAN URL for iPhone/mobile access",
    )
    parser.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765)")
    parser.add_argument(
        "--db",
        default=str(Path(__file__).resolve().parent.parent / "data" / "reviews.db"),
        help="Path to SQLite database",
    )
    args = parser.parse_args()

    host = "0.0.0.0" if args.lan else args.host
    server = create_server(host=host, port=args.port, db_path=args.db)
    print(f"Yelp -> Google Maps Review Hub running at http://127.0.0.1:{args.port}")
    if host == "0.0.0.0":
        lan_ip = detect_lan_ip()
        if lan_ip:
            print(f"iPhone / LAN URL: http://{lan_ip}:{args.port}")
        else:
            print(f"LAN access enabled on all interfaces (port {args.port})")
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
