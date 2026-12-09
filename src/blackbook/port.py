"""Port of the local web server: setting, validation and binding.

The port comes from --port, else from "port" in settings.json, else 8765. blackbook never moves to
another port by itself, so other software that talks to blackbook keeps finding it.
"""

from __future__ import annotations

import socket

from . import settings

DEFAULT_PORT = 8765
MIN_PORT = 1024
MAX_PORT = 65535
HOST = "127.0.0.1"


class PortError(Exception):
    """The port cannot be used; the message is meant for the user."""


def valid(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and MIN_PORT <= value <= MAX_PORT


def resolve(cli_port: int | None) -> int:
    """The port to use: --port first, then the setting, then the default."""
    if cli_port is not None:
        if not valid(cli_port):
            raise PortError(f"--port must be a number from {MIN_PORT} to {MAX_PORT}, got {cli_port}.")
        return cli_port
    stored = settings.get("port")
    if stored is None:
        return DEFAULT_PORT
    if not valid(stored):
        raise PortError(
            f'The port in {settings.SETTINGS_PATH} must be a number from {MIN_PORT} to {MAX_PORT}, '
            f'got {stored!r}. Example: "port": {DEFAULT_PORT}'
        )
    return stored


def store_default() -> None:
    """Write the default port into settings.json once, so the setting is easy to find and change."""
    if "port" not in settings.load():
        settings.set_value("port", DEFAULT_PORT)


def in_use_message(port: int) -> str:
    other = port + 1 if port < MAX_PORT else port - 1
    return (
        f"Port {port} is already in use, by another program or by a blackbook that is already running.\n"
        f"If blackbook is already running, open http://{HOST}:{port}/ in your browser.\n"
        f'Otherwise choose another port: open {settings.SETTINGS_PATH}, set "port": {other} '
        f"(any free number from {MIN_PORT} to {MAX_PORT}) and start blackbook again."
    )


def listening(port: int) -> bool:
    """True if a program accepts connections on the port."""
    try:
        with socket.create_connection((HOST, port), timeout=0.5):
            return True
    except OSError:
        return False


def bind(port: int) -> socket.socket:
    """A bound socket for the server, or PortError with a message for the user."""
    if listening(port):
        raise PortError(in_use_message(port))
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    # Same option as uvicorn: a restart must not wait for old connections to time out
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        sock.bind((HOST, port))
    except OSError as exc:
        sock.close()
        raise PortError(in_use_message(port)) from exc
    return sock
