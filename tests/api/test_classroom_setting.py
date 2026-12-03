"""The Classroom opt-in is an authenticated, account-scoped UI preference."""

import json

from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
import pytest

from deeptutor.api.routers import auth as auth_router
from deeptutor.api.routers import settings as settings_router
from deeptutor.services.auth import TokenPayload
from tests.multi_user.conftest import mu_isolated_root as mu_isolated_root


@pytest.fixture
def client(mu_isolated_root, monkeypatch):
    monkeypatch.setattr(auth_router, "AUTH_ENABLED", True)
    monkeypatch.setattr(
        auth_router,
        "decode_token",
        lambda token: (
            TokenPayload(username=token, role="user", user_id=token)
            if token in {"alice", "bob"}
            else None
        ),
    )
    app = FastAPI()
    app.include_router(
        settings_router.router,
        prefix="/api/settings",
        dependencies=[Depends(auth_router.require_learning_surface)],
    )
    with TestClient(app) as test_client:
        yield test_client


def _headers(user: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {user}"}


def test_classroom_preference_requires_auth_and_is_scoped_per_user(client: TestClient):
    url = "/api/settings/classroom-enabled"
    assert client.put(url, json={"classroom_enabled": True}).status_code == 401

    alice = _headers("alice")
    before = client.get("/api/settings", headers=alice)
    assert before.status_code == 200
    assert before.json()["ui"]["classroom_enabled"] is False

    updated = client.put(url, headers=alice, json={"classroom_enabled": True})
    assert updated.status_code == 200
    assert updated.json() == {"classroom_enabled": True}
    assert client.get("/api/settings", headers=alice).json()["ui"]["classroom_enabled"] is True

    bob = client.get("/api/settings", headers=_headers("bob"))
    assert bob.status_code == 200
    assert bob.json()["ui"]["classroom_enabled"] is False


def test_legacy_ui_settings_default_classroom_to_disabled(monkeypatch, tmp_path):
    settings_file = tmp_path / "interface.json"
    settings_file.write_text(json.dumps({"theme": "dark"}), encoding="utf-8")
    monkeypatch.setattr(settings_router, "_settings_file", lambda: settings_file)

    assert settings_router.load_ui_settings()["classroom_enabled"] is False
