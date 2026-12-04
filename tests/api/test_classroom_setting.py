"""The Classroom opt-in is a chat-gated, account-scoped UI preference."""

import json

from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
import pytest

from deeptutor.api.routers import auth as auth_router
from deeptutor.api.routers import settings as settings_router
from deeptutor.multi_user import learning_access
from deeptutor.multi_user.context import reset_current_user, set_current_user
from deeptutor.multi_user.models import CurrentUser, UserScope
from deeptutor.services.auth import TokenPayload
from deeptutor.services.path_service import get_path_service
from deeptutor.services.workspace.context import WorkspaceScope, workspace_context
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


def test_reading_only_account_cannot_enable_classroom(client: TestClient, monkeypatch):
    monkeypatch.setattr(
        learning_access,
        "current_learning_policy",
        lambda: {"allowed_surfaces": ["reading"]},
    )

    response = client.put(
        "/api/settings/classroom-enabled",
        headers=_headers("alice"),
        json={"classroom_enabled": True},
    )
    assert response.status_code == 403


def test_legacy_ui_settings_default_classroom_to_disabled(monkeypatch, tmp_path):
    settings_file = tmp_path / "interface.json"
    settings_file.write_text(json.dumps({"theme": "dark"}), encoding="utf-8")
    monkeypatch.setattr(settings_router, "_settings_file", lambda: settings_file)

    assert settings_router.load_ui_settings()["classroom_enabled"] is False


@pytest.mark.asyncio
async def test_classroom_preference_stays_account_scoped_with_workspace_active(
    tmp_path, monkeypatch
):
    user_root = tmp_path / "users" / "alice"
    user_scope = UserScope(kind="user", user_id="alice", root=user_root)
    user = CurrentUser(id="alice", username="alice", role="user", scope=user_scope)
    content_root = tmp_path / "content" / "workspace-1"

    class WorkspaceServiceStub:
        def binding_by_id(self, workspace_id: str):
            assert workspace_id == "ws-1"
            return type("Binding", (), {"root": content_root.resolve()})()

    monkeypatch.setattr(
        "deeptutor.services.workspace.get_content_workspace_service",
        lambda: WorkspaceServiceStub(),
    )
    user_token = set_current_user(user)
    try:
        with workspace_context(
            WorkspaceScope(
                workspace_id="ws-1",
                account_root=user_root.resolve(),
                content_root=content_root.resolve(),
            )
        ):
            result = await settings_router.update_classroom_enabled(
                settings_router.ClassroomEnabledUpdate(classroom_enabled=True)
            )
            account_settings_file = get_path_service().get_settings_file("interface")

        private_workspace_settings = (
            content_root / ".deeptutor" / "data" / "user" / "settings" / "interface.json"
        )
        expected_account_settings_file = (
            user_root / "user" / "settings" / "interface.json"
        )
        assert result == {"classroom_enabled": True}
        assert account_settings_file == expected_account_settings_file
        assert (
            json.loads(account_settings_file.read_text(encoding="utf-8"))["classroom_enabled"]
            is True
        )
        assert not private_workspace_settings.exists()
    finally:
        reset_current_user(user_token)
