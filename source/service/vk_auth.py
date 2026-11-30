# SPDX-License-Identifier: GPL-3.0-or-later
"""QR/device authorization with a fresh anonymous session from VK Video."""
import re
import time
import urllib.parse

AUTH_API = 'https://api.vk.ru/method/'


class AuthError(ValueError):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


def lifetime(value, default=180):
    try:
        value = int(value)
        if value > 1000000000:
            value -= int(time.time())
        return value if 0 < value <= 600 else default
    except (ValueError, TypeError):
        return default


def begin(provider, device_name='VDrive MGU'):
    response = provider.guest('auth.getAuthCode', {'device_name': str(device_name)[:80]})
    url = response.get('auth_url', '')
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != 'https' or parsed.hostname not in ('qr.vk.ru', 'id.vk.ru', 'id.vk.com') or parsed.username or parsed.password:
        raise AuthError('VK не выдал корректную ссылку для входа')
    session = {'token': provider.guest_token, 'hash': response.get('auth_hash')}
    validate_session(session)
    return {'url': url, 'expires': lifetime(response.get('expires_in')), 'session': session}


def validate_session(session):
    if not isinstance(session, dict):
        raise AuthError('Сессия входа завершена')
    for key, maximum in [('token', 16000), ('hash', 2048)]:
        value = session.get(key)
        if not isinstance(value, str) or not 1 <= len(value) <= maximum or re.search(r'[\x00-\x20]', value):
            raise AuthError('Сессия входа завершена')


def request(web, method, session, extra=None):
    validate_session(session)
    params = dict(extra or {}, access_token=session['token'], auth_hash=session['hash'], v='5.251')
    # Video's API gateway exposes QR creation/polling, but rejects
    # auth.validateAuthCode with error 3. Device confirmation uses VK's API.
    result = web.json(AUTH_API + method, params)
    if result.get('error'):
        code = result['error'].get('error_code')
        raise AuthError({3:'VK не поддерживает этот способ подтверждения. Обновите приложение.',
                         5:'Сессия входа истекла. Обновите QR-код.', 6:'VK просит подождать.',
                         1114:'Сессия входа истекла. Обновите QR-код.',
                         1116:'Сессия входа недействительна. Обновите QR-код.',
                         1117:'Сессия входа истекла. Обновите QR-код.',
                         100:'VK не принял код или сессия истекла.'}.get(code, 'VK не подтвердил вход: ' + str(code)), code)
    response = result.get('response', {})
    if not isinstance(response, dict):
        raise AuthError('VK вернул непонятный ответ при входе')
    return response


def auth_state(result):
    token = result.get('access_token')
    if isinstance(token, str) and 0 < len(token) <= 16000:
        if result.get('is_partial'):
            raise AuthError('VK выдал неполную сессию. Повторите вход.')
        credential = {'token': token}
        for field in ['user_id', 'expires_in', 'refresh_token', 'device_id']:
            if field in result:
                credential[field] = result[field]
        return {'state':'signed_in', 'credential':credential}
    state = {0:'waiting', 1:'waiting', 3:'cancelled', 4:'expired', 5:'code_required'}.get(result.get('status'))
    if state is None:
        raise AuthError('VK не выдал сессию. Повторите вход.')
    return {'state':state}


def poll(web, session):
    return auth_state(request(web, 'auth.checkAuthCode', session))


def submit_code(web, session, code):
    if not isinstance(code, str) or not re.fullmatch(r'\d{4,10}', code):
        raise AuthError('Введите код подтверждения от VK')
    result = request(web, 'auth.validateAuthCode', session, {'validation_code':code})
    # This method acknowledges validation with its own status enum. For example,
    # it returns status=2 even before a QR has been scanned, without any grant.
    # Only checkAuthCode's status describes the login state. Never treat an
    # acknowledgement as a successful login or as an expired attempt.
    if result.get('access_token'):
        return auth_state(result)
    return {'state':'waiting'}
