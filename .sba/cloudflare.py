"""GameWarsServer Cloudflare 部署、D1 迁移账本、Static Assets 上传与公开就绪验证。"""
import hashlib
import json
import os
import secrets
import shutil
import subprocess
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from contract import ROOT, Failure, load, require
from native_client import NACCOUNT_ISSUER, native_client_id, reviewer_principals
from static_assets import upload_static_assets, verify_static_bundle

RATE_LIMIT_BINDINGS = [
    {'name': 'RATE_LIMIT_PUBLIC', 'type': 'ratelimit', 'namespace_id': '2001', 'simple': {'limit': 300, 'period': 60}},
    {'name': 'RATE_LIMIT_AUTH', 'type': 'ratelimit', 'namespace_id': '2002', 'simple': {'limit': 15, 'period': 60}},
    {'name': 'RATE_LIMIT_WRITE', 'type': 'ratelimit', 'namespace_id': '2003', 'simple': {'limit': 120, 'period': 60}},
]


class Cloud:
    def __init__(self, config):
        self.config = config
        self.base = 'https://api.cloudflare.com/client/v4/accounts/' + config['accountId']
        self.token = os.environ.get('CLOUDFLARE_API_TOKEN', '')
        require(bool(self.token), 'GAMEWARS_CREDENTIAL_REQUIRED')

    def call(self, path, method='GET', body=None, content_type='application/json', missing=False, envelope=False):
        raw = body if isinstance(body, bytes) else None if body is None else json.dumps(body).encode()
        req = Request(self.base + path, data=raw, method=method, headers={
            'Authorization': 'Bearer ' + self.token, 'Content-Type': content_type,
            'User-Agent': 'GameWars-SBA/1.0'})
        try:
            with urlopen(req, timeout=120) as response:
                data = json.load(response)
        except HTTPError as error:
            if missing and error.code == 404:
                return None
            raise Failure('GAMEWARS_CLOUDFLARE_REQUEST_FAILED') from None
        require(data.get('success') is True, 'GAMEWARS_CLOUDFLARE_REQUEST_FAILED')
        return data if envelope else data.get('result')

    def query(self, sql, params=None):
        result = self.call(f"/d1/database/{self.config['database']['id']}/query", 'POST', {'sql': sql, 'params': params or []})
        require(isinstance(result, list) and len(result) == 1 and result[0].get('success') is True,
                'GAMEWARS_DATABASE_QUERY_FAILED')
        return result[0]['results']


def public_json(url):
    with urlopen(Request(url, headers={'User-Agent': 'GameWars-SBA/1.0'}), timeout=30) as response:
        require(response.geturl() == url, 'GAMEWARS_READINESS_REDIRECTED')
        return json.loads(response.read(65537))


def command(args, directory=ROOT, env=None):
    result = subprocess.run(args, cwd=directory, env=env, capture_output=True, timeout=900)
    require(result.returncode == 0, 'GAMEWARS_BUILD_OR_MIGRATION_FAILED')
    return result.stdout.decode('utf-8')


def verify_identity_discovery():
    discovery = public_json(NACCOUNT_ISSUER + '/.well-known/openid-configuration')
    endpoints = {
        'authorization_endpoint': '/oauth2/v1/authorize',
        'token_endpoint': '/oauth2/v1/token',
        'userinfo_endpoint': '/oauth2/v1/userinfo',
        'jwks_uri': '/.well-known/jwks.json',
        'revocation_endpoint': '/oauth2/v1/revoke',
        'end_session_endpoint': '/oauth2/v1/logout',
    }
    require(isinstance(discovery, dict) and discovery.get('issuer') == NACCOUNT_ISSUER
            and all(discovery.get(k) == NACCOUNT_ISSUER + path for k, path in endpoints.items())
            and all(isinstance(discovery.get(k), list) and v in discovery[k] for k, v in (
                ('code_challenge_methods_supported', 'S256'),
                ('token_endpoint_auth_methods_supported', 'none'),
                ('id_token_signing_alg_values_supported', 'RS256'),
            )), 'GAMEWARS_IDENTITY_CONTRACT_INVALID')


def build(directory):
    npm = shutil.which('npm.cmd' if os.name == 'nt' else 'npm')
    require(npm is not None, 'GAMEWARS_TOOLCHAIN_MISSING')
    command([npm, 'exec', '--yes', '--package=pnpm@10.33.0', '--', 'pnpm', 'install', '--frozen-lockfile'])
    env = {**os.environ, 'GAMEWARS_ARTIFACT_ROOT': str(directory), 'CI': 'true',
           'WRANGLER_SEND_METRICS': 'false'}
    command(['node', 'scripts/build.mjs'], env=env)
    outputs = list(directory.glob('gamewars-server-*'))
    require(len(outputs) == 1, 'GAMEWARS_BUILD_IDENTITY_INVALID')
    return outputs[0]


def preflight(cloud, request):
    c = cloud.config
    host = urlsplit(c['origin']).hostname
    if c['origin'].endswith('.workers.dev'):
        subdomain = cloud.call('/workers/subdomain')['subdomain']
        require(host == f"{c['worker']}.{subdomain}.workers.dev", 'GAMEWARS_DOMAIN_MISMATCH')
    else:
        domains = cloud.call('/workers/domains')
        require(all(d['service'] == c['worker'] for d in domains if d['hostname'] == host),
                'GAMEWARS_DOMAIN_OWNED_BY_OTHER_SERVICE')
    current = cloud.call(f"/workers/scripts/{c['worker']}/settings", missing=True)
    if request['action'] == 'deploy':
        require(current is None, 'GAMEWARS_TARGET_EXISTS')
        tables = cloud.query("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
        require(not tables, 'GAMEWARS_DATABASE_NOT_EMPTY')
    else:
        require(current is not None, 'GAMEWARS_TARGET_MISSING')
        bindings = {b['name']: b for b in current['bindings']}
        require(bindings.get('RELEASE_SHA', {}).get('text') == request['previous']['sourceSha'],
                'GAMEWARS_PREVIOUS_RELEASE_MISMATCH')
        require(bindings.get('RELEASE_VERSION', {}).get('text') == request['previous']['applicationVersion'],
                'GAMEWARS_PREVIOUS_RELEASE_MISMATCH')
        require(bindings.get('DB', {}).get('id') == c['database']['id'] and
                bindings.get('OBJECTS', {}).get('bucket_name') == c['bucket'],
                'GAMEWARS_RESOURCE_REBIND_REJECTED')
        require(bindings.get('NACCOUNT_SESSION_KEY', {}).get('type') == 'secret_text',
                'GAMEWARS_SESSION_KEY_MISSING')
        require(bindings.get('NACCOUNT_ISSUER', {}).get('text') == NACCOUNT_ISSUER and
                bindings.get('NACCOUNT_CLIENT_ID', {}).get('text') == c['identity']['clientId'] and
                bindings.get('APP_ORIGIN', {}).get('text') == c['origin'],
                'GAMEWARS_IDENTITY_REBIND_REJECTED')
        require(bindings.get('NACCOUNT_NATIVE_CLIENT_ID', {}).get('text', '') in ('', native_client_id(c)),
                'GAMEWARS_IDENTITY_REBIND_REJECTED')
    managed = cloud.call(f"/r2/buckets/{c['bucket']}/domains/managed")
    require(managed.get('enabled') is False, 'GAMEWARS_BUCKET_PUBLIC')
    domains = cloud.call(f"/r2/buckets/{c['bucket']}/domains/custom")
    require(not domains.get('domains'), 'GAMEWARS_BUCKET_PUBLIC')
    verify_identity_discovery()


def migrate(cloud, output):
    cloud.query('CREATE TABLE IF NOT EXISTS gamewars_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL)')
    applied = {r['name']: r['sha256'] for r in cloud.query('SELECT name,sha256 FROM gamewars_migrations')}
    files = sorted((output / 'db').glob('*.sql'))
    require(set(applied) <= {p.name for p in files}, 'GAMEWARS_UNKNOWN_MIGRATION')
    for path in files:
        data = path.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if path.name in applied:
            require(applied[path.name] == digest, 'GAMEWARS_MIGRATION_CHANGED')
            continue
        sql = data.decode('utf-8') + f"\nINSERT INTO gamewars_migrations(name,sha256) VALUES('{path.name}','{digest}');"
        result = cloud.call(f"/d1/database/{cloud.config['database']['id']}/query", 'POST', {'sql': sql, 'params': []})
        require(isinstance(result, list) and result and all(r.get('success') is True for r in result),
                'GAMEWARS_MIGRATION_UNCONFIRMED')


def publish(cloud, request, output):
    c = cloud.config
    manifest = load(output / 'manifest.json')
    bindings = [
        {'name': 'DB', 'type': 'd1', 'id': c['database']['id']},
        {'name': 'OBJECTS', 'type': 'r2_bucket', 'bucket_name': c['bucket']},
        *RATE_LIMIT_BINDINGS,
    ]
    variables = {
        'APP_ORIGIN': c['origin'],
        'NACCOUNT_ISSUER': NACCOUNT_ISSUER,
        'NACCOUNT_CLIENT_ID': c['identity']['clientId'],
        'REVIEWER_PRINCIPALS': json.dumps(reviewer_principals(c)),
        'PUBLIC_EDGE_CACHE_SECONDS': '60',
        'RELEASE_SHA': request['sourceSha'],
        'RELEASE_VERSION': request['applicationVersion'],
    }
    if native_client_id(c):
        variables['NACCOUNT_NATIVE_CLIENT_ID'] = native_client_id(c)
    bindings += [{'name': k, 'type': 'plain_text', 'text': v} for k, v in variables.items()]
    if request['action'] == 'deploy':
        bindings.append({'name': 'NACCOUNT_SESSION_KEY', 'type': 'secret_text', 'text': secrets.token_hex(32)})
    metadata = {
        'main_module': 'index.js',
        'compatibility_date': '2026-10-01',
        'compatibility_flags': ['enable_request_signal'],
        'bindings': bindings,
        'keep_bindings': ['secret_text'],
        'observability': {
            'enabled': True,
            'head_sampling_rate': 1,
            'redact_query_string': True,
            'logs': {'invocation_logs': False},
        },
    }
    module_blobs = []
    for name in ['index.js', *manifest['modules']]:
        raw = (output / name).read_bytes()
        require(hashlib.sha256(raw).hexdigest() == manifest['artifacts'][name], 'GAMEWARS_ARTIFACT_CHANGED')
        module_blobs.append((name, raw, 'application/javascript+module' if name == 'index.js' else 'text/plain'))
    prepared_static = verify_static_bundle(output, manifest.get('staticAssets'))
    assets_meta = upload_static_assets(cloud, c['worker'], prepared_static)
    if assets_meta is not None:
        metadata['assets'] = assets_meta
    boundary = 'gamewars' + secrets.token_hex(16)
    parts = []

    def part(name, data, content_type):
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="{name}"\r\nContent-Type: {content_type}\r\n\r\n'.encode()
            + data + b'\r\n')

    part('metadata', json.dumps(metadata).encode(), 'application/json')
    for name, raw, content_type in module_blobs:
        part(name, raw, content_type)
    body = b''.join(parts) + f'--{boundary}--\r\n'.encode()
    cloud.call(f"/workers/scripts/{c['worker']}", 'PUT', body, f'multipart/form-data; boundary={boundary}')
    cloud.call(f"/workers/scripts/{c['worker']}/subdomain", 'POST',
               {'enabled': c['origin'].endswith('.workers.dev'), 'previews_enabled': False})
    if not c['origin'].endswith('.workers.dev'):
        host = urlsplit(c['origin']).hostname
        require(all(d['service'] == c['worker'] for d in cloud.call('/workers/domains') if d['hostname'] == host),
                'GAMEWARS_DOMAIN_OWNED_BY_OTHER_SERVICE')
        cloud.call('/workers/domains', 'PUT',
                   {'hostname': host, 'service': c['worker'], 'enabled': True, 'previews_enabled': False})
    cloud.call(f"/workers/scripts/{c['worker']}/schedules", 'PUT', [{'cron': '* * * * *'}])


def verify(cloud, request):
    c = cloud.config
    current = cloud.call(f"/workers/scripts/{c['worker']}/settings")
    bindings = {b['name']: b for b in current['bindings']}
    for rb in RATE_LIMIT_BINDINGS:
        actual = bindings.get(rb['name'], {})
        require(actual.get('type') == 'ratelimit' and str(actual.get('namespace_id')) == rb['namespace_id'] and
                actual.get('simple') == rb['simple'], 'GAMEWARS_DEPLOYED_BINDINGS_MISMATCH')
    require(bindings.get('RELEASE_SHA', {}).get('text') == request['sourceSha'] and
            bindings.get('RELEASE_VERSION', {}).get('text') == request['applicationVersion'] and
            bindings.get('PUBLIC_EDGE_CACHE_SECONDS', {}).get('text') == '60' and
            bindings.get('DB', {}).get('id') == c['database']['id'] and
            bindings.get('OBJECTS', {}).get('bucket_name') == c['bucket'] and
            bindings.get('NACCOUNT_ISSUER', {}).get('text') == NACCOUNT_ISSUER and
            bindings.get('NACCOUNT_CLIENT_ID', {}).get('text') == c['identity']['clientId'] and
            bindings.get('APP_ORIGIN', {}).get('text') == c['origin'] and
            bindings.get('NACCOUNT_NATIVE_CLIENT_ID', {}).get('text', '') == native_client_id(c) and
            bindings.get('REVIEWER_PRINCIPALS', {}).get('text') == json.dumps(reviewer_principals(c)) and
            bindings.get('NACCOUNT_SESSION_KEY', {}).get('type') == 'secret_text',
            'GAMEWARS_DEPLOYED_BINDINGS_MISMATCH')
    return [{'id': 'deployed-bindings', 'passed': True}, *verify_public(request)]


def verify_public(request):
    c = request['configuration']
    health = public_json(c['origin'] + '/healthz')
    require(health.get('service') == 'gamewars' and health.get('sourceSha') == request['sourceSha']
            and health.get('version') == request['applicationVersion'], 'GAMEWARS_RELEASE_MISMATCH')
    ready = public_json(c['origin'] + '/readyz')
    require(ready.get('service') == 'gamewars' and ready.get('status') == 'ready'
            and ready.get('checks') == {'identity': 'available', 'database': 'available', 'storage': 'available'},
            'GAMEWARS_READINESS_FAILED')
    session = public_json(c['origin'] + '/auth/session')
    require(session == {'enabled': True, 'principal': None}, 'GAMEWARS_AUTH_READINESS_FAILED')
    game_ready = public_json(c['origin'] + '/readyz/games')
    require(game_ready == {'status': 'ready', 'checks': {'database': 'available', 'storage': 'available'}},
            'GAMEWARS_GAME_READINESS_FAILED')
    feed = public_json(c['origin'] + '/v1/games/feed?limit=1')
    require(isinstance(feed, dict) and set(feed) == {'items', 'nextAfter'}
            and isinstance(feed['items'], list) and len(feed['items']) <= 1
            and (feed['nextAfter'] is None or isinstance(feed['nextAfter'], str)), 'GAMEWARS_GAME_FEED_FAILED')
    return [{'id': key, 'passed': True} for key in (
        'release-identity', 'private-dependencies', 'naccount-login-configured',
        'gamewars-schema-and-storage', 'gamewars-public-feed')]
