"""GameWars 正式站点默认集成：公开客户端标识与授权审核主体。"""

NACCOUNT_ISSUER = 'https://auth.aiaimimi.com'
OFFICIAL_ORIGIN = 'https://gamewars.aiaimimi.com'
OFFICIAL_ACCOUNT_ID = 'bea2e3be0577ee4f7b3ffae4df6f53bb'
OFFICIAL_NATIVE_CLIENT_ID = '2E8a75FA90E6FDF52A56A62A6899F31e3311252fA57De7c05F861E7802EC2aCB'
OFFICIAL_REVIEWER = 'e7b183d6-a81f-485a-9c89-32750b1346d0'


def is_official_target(config):
    return (config.get('accountId') == OFFICIAL_ACCOUNT_ID
            and config.get('origin') == OFFICIAL_ORIGIN
            and config.get('identity', {}).get('issuer') == NACCOUNT_ISSUER)


def native_client_id(config):
    identity = config['identity']
    if 'nativeClientId' in identity:
        return identity['nativeClientId']
    if is_official_target(config) and OFFICIAL_NATIVE_CLIENT_ID != identity.get('clientId'):
        return OFFICIAL_NATIVE_CLIENT_ID
    return ''


def reviewer_principals(config):
    configured = config['reviewers']
    if configured:
        return list(configured)
    if is_official_target(config):
        return [OFFICIAL_REVIEWER]
    return []
