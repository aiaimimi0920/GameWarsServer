"""GameWarsServer 本地 SBA v3/v2 合同、保数据快照与假云部署测试。"""
import copy
from pathlib import Path
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / '.sba'))
import cloudflare
import contract
import native_client
import preservation
import springbok

DISCOVERY = {
    'issuer': 'https://auth.aiaimimi.com',
    'authorization_endpoint': 'https://auth.aiaimimi.com/oauth2/v1/authorize',
    'token_endpoint': 'https://auth.aiaimimi.com/oauth2/v1/token',
    'userinfo_endpoint': 'https://auth.aiaimimi.com/oauth2/v1/userinfo',
    'jwks_uri': 'https://auth.aiaimimi.com/.well-known/jwks.json',
    'revocation_endpoint': 'https://auth.aiaimimi.com/oauth2/v1/revoke',
    'end_session_endpoint': 'https://auth.aiaimimi.com/oauth2/v1/logout',
    'code_challenge_methods_supported': ['S256'],
    'token_endpoint_auth_methods_supported': ['none', 'client_secret_basic'],
    'id_token_signing_alg_values_supported': ['RS256'],
}

config = {
    'accountId': 'bea2e3be0577ee4f7b3ffae4df6f53bb',
    'worker': 'gamewars',
    'origin': 'https://gamewars.aiaimimi.com',
    'identity': {'issuer': 'https://auth.aiaimimi.com', 'clientId': 'gamewars-web-client'},
    'database': {'id': '00000000-0000-4000-8000-000000000001', 'name': 'gamewars-db'},
    'bucket': 'gamewars-objects',
    'reviewers': [],
}
request = {
    'schemaVersion': 3,
    'taskId': 'dc-' + 'b' * 32,
    'action': 'deploy',
    'repository': 'aiaimimi0920/GameWarsServer',
    'sourceSha': 'c' * 40,
    'applicationId': 'gamewars-server',
    'applicationVersion': contract.load(contract.ROOT / '.sba' / 'manifest.json')['version'],
    'environment': 'production',
    'configuration': config,
    'previous': None,
}

contract.validate(request, check_source=False)
assert native_client.native_client_id(config) == native_client.OFFICIAL_NATIVE_CLIENT_ID
assert native_client.reviewer_principals(config) == [native_client.OFFICIAL_REVIEWER]

custom = copy.deepcopy(config)
custom['identity']['nativeClientId'] = 'custom-native-client'
assert contract.settings(custom)['identity']['nativeClientId'] == 'custom-native-client'
assert native_client.native_client_id(custom) == 'custom-native-client'

for invalid in ('', 'gamewars-web-client', '../bad'):
    bad_cfg = copy.deepcopy(config)
    bad_cfg['identity']['nativeClientId'] = invalid
    try:
        contract.settings(bad_cfg)
        raise AssertionError('invalid nativeClientId accepted')
    except contract.Failure:
        pass

with patch.object(springbok, 'validate', lambda req: req):
    preview = {**request, 'action': 'preview'}
    assert springbok.execute(preview)[0:3:2] == ('failed', 'GAMEWARS_PREVIEW_NOT_IMPLEMENTED')
    verification = {**request, 'action': 'verify'}
    with patch.object(springbok, 'verify_public', return_value=[{'id': 'release-identity', 'passed': True}]):
        assert springbok.execute(verification, cloud_factory=lambda _: (_ for _ in ()).throw(AssertionError()))[0] == 'succeeded'

# 业务表篡改必拒，瞬态会话/预览票据表的过期清理不误报数据丢失
raw_sql = (
    b'CREATE TABLE games(id TEXT PRIMARY KEY, title TEXT);'
    b'CREATE TABLE game_preview_tickets(ticket_sha256 TEXT PRIMARY KEY, expires_at INTEGER);'
    b'INSERT INTO games VALUES("g1", "Sky Blade");'
    b'INSERT INTO game_preview_tickets VALUES("t1", 100);'
)
proof = preservation.witness(raw_sql)


class FakeDb:
    def __init__(self, title):
        self.title = title

    def query(self, sql, params=None):
        if sql == 'PRAGMA foreign_key_check':
            return []
        if '"game_preview_tickets"' in sql:
            return []  # 定时任务已清理过期票据
        return [{'id': 'g1', 'title': self.title}]


preservation.preserved(FakeDb('Sky Blade'), proof)
try:
    preservation.preserved(FakeDb('Tampered'), proof)
    raise AssertionError('tampered business row accepted')
except contract.Failure:
    pass


class FakeCloud:
    def __init__(self):
        self.config = copy.deepcopy(config)

    def call(self, path, method='GET', body=None, content_type='', missing=False, envelope=False):
        if path == '/workers/domains':
            return []
        if path.endswith('/settings'):
            return None
        if path.endswith('/domains/managed'):
            return {'enabled': False}
        if path.endswith('/domains/custom'):
            return {'domains': []}
        raise AssertionError(path)

    def query(self, sql, params=None):
        return []


with patch.object(cloudflare, 'public_json', return_value=DISCOVERY):
    cloudflare.preflight(FakeCloud(), request)

print('GAMEWARS_SBA_CHECKS_PASSED')
