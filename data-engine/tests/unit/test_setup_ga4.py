import json

import pytest

from connectors.ga4.client import explain_auth_error
from scripts.setup_ga4 import SetupError, main, normalize_property_id, update_env_file, validate_key_file

FAKE_KEY = {
    "type": "service_account",
    "project_id": "shop-analytics",
    "private_key_id": "abcdef1234567890",
    "private_key": "-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----\n",
    "client_email": "ga4-reader@shop-analytics.iam.gserviceaccount.com",
    "token_uri": "https://oauth2.googleapis.com/token",
}


def write(tmp_path, data, name="key.json"):
    p = tmp_path / name
    p.write_text(json.dumps(data) if not isinstance(data, str) else data)
    return p


def test_valid_key(tmp_path):
    assert validate_key_file(write(tmp_path, FAKE_KEY))["client_email"].endswith("gserviceaccount.com")


@pytest.mark.parametrize(
    "data,match",
    [
        ("not json", "not valid JSON"),
        ({"installed": {"client_id": "x"}}, "OAuth client"),
        ({**FAKE_KEY, "client_email": ""}, "missing fields"),
        ({**FAKE_KEY, "private_key": "garbage"}, "malformed"),
    ],
)
def test_invalid_keys(tmp_path, data, match):
    with pytest.raises(SetupError, match=match):
        validate_key_file(write(tmp_path, data))


def test_property_id_rules():
    assert normalize_property_id(" properties/412345678 ") == "412345678"
    with pytest.raises(SetupError, match="Measurement ID"):
        normalize_property_id("G-ABC123")
    with pytest.raises(SetupError, match="numeric"):
        normalize_property_id("abc")


def test_update_env_keeps_other_lines(tmp_path):
    env = tmp_path / ".env"
    env.write_text("# comment\nMYSQL_PASSWORD=p&x@:/%\nGA4_PROPERTY_ID=\n")
    update_env_file(env, {"GA4_PROPERTY_ID": "412345678", "GOOGLE_APPLICATION_CREDENTIALS": "/k.json"})
    assert env.read_text() == (
        "# comment\nMYSQL_PASSWORD=p&x@:/%\nGA4_PROPERTY_ID=412345678\nGOOGLE_APPLICATION_CREDENTIALS=/k.json\n"
    )


def test_main_skip_api_writes_env_and_never_prints_private_key(tmp_path, capsys):
    key = write(tmp_path, FAKE_KEY)
    env = tmp_path / ".env"
    code = main(
        [
            "--credentials",
            str(key),
            "--property-id",
            "412345678",
            "--write-env",
            "--env-file",
            str(env),
            "--skip-api-test",
        ]
    )
    out = capsys.readouterr().out
    assert code == 0
    assert "ga4-reader@shop-analytics.iam.gserviceaccount.com" in out
    assert "MIIfake" not in out
    assert "GA4_PROPERTY_ID=412345678" in env.read_text()


def test_auth_error_explanations():
    assert "Enable it" in explain_auth_error("Google Analytics Data API has not been used in project 1", "p", "e")
    assert "Property access management" in explain_auth_error("User does not have sufficient permissions", "p", "sa@x")
    assert "new JSON key" in explain_auth_error("invalid_grant: Invalid JWT Signature", "p", None)


def test_template_file_is_rejected():
    from pathlib import Path

    template = Path(__file__).resolve().parents[2] / "config" / "ga4-service-account.json.example"
    with pytest.raises(SetupError, match="template"):
        validate_key_file(template)


def test_relative_credentials_path_resolves_against_engine_root(monkeypatch, tmp_path):
    from config import settings as S

    monkeypatch.chdir(tmp_path)
    assert S.resolve_path("config/firebase_entities.yaml") == str(S.ENGINE_ROOT / "config" / "firebase_entities.yaml")
    assert S.resolve_path(None) is None
