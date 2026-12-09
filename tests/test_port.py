import socket

import pytest

from blackbook import port, settings


def free_port() -> int:
    with socket.socket() as s:
        s.bind((port.HOST, 0))
        return s.getsockname()[1]


def test_default_without_setting():
    assert port.resolve(None) == port.DEFAULT_PORT


def test_setting_is_used():
    settings.set_value("port", 9123)
    assert port.resolve(None) == 9123


def test_cli_wins_over_setting():
    settings.set_value("port", 9123)
    assert port.resolve(9200) == 9200


@pytest.mark.parametrize("value", ["9000", 80, 70000, True, 1.5])
def test_invalid_setting(value):
    settings.set_value("port", value)
    with pytest.raises(port.PortError, match="settings.json"):
        port.resolve(None)


def test_invalid_cli():
    with pytest.raises(port.PortError, match="--port"):
        port.resolve(80)


def test_store_default_keeps_existing_value():
    port.store_default()
    assert settings.get("port") == port.DEFAULT_PORT
    settings.set_value("port", 9123)
    port.store_default()
    assert settings.get("port") == 9123


def test_bind_free_port():
    number = free_port()
    sock = port.bind(number)
    try:
        assert sock.getsockname() == (port.HOST, number)
    finally:
        sock.close()


def test_bind_port_in_use():
    with socket.socket() as other:
        other.bind((port.HOST, 0))
        other.listen()
        number = other.getsockname()[1]
        with pytest.raises(port.PortError) as info:
            port.bind(number)
    message = str(info.value)
    assert f"Port {number} is already in use" in message
    assert f'"port": {number + 1}' in message
    assert str(settings.SETTINGS_PATH) in message
