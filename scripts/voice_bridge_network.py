"""Honor this Windows machine's existing loopback proxy in voice helper children."""
import os
import sys
import urllib.parse


def system_proxies():
    # urllib.getproxies() ignores WinINET as soon as NO_PROXY alone is set.
    # Daemon helper children deliberately have NO_PROXY, so read WinINET here.
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Microsoft\Windows\CurrentVersion\Internet Settings') as key:
            if not winreg.QueryValueEx(key, 'ProxyEnable')[0]:
                return {}
            server = str(winreg.QueryValueEx(key, 'ProxyServer')[0]).strip()
        if '=' not in server:
            return {'http': server, 'https': server}
        return dict(part.split('=', 1) for part in server.split(';') if '=' in part)
    except (OSError, ImportError, ValueError):
        return {}


def configure_local_proxy():
    if sys.platform != 'win32':
        return
    proxies = system_proxies()
    for protocol in ('https', 'http'):
        if os.environ.get(protocol.upper() + '_PROXY') or os.environ.get(protocol + '_proxy'):
            continue
        candidate = proxies.get(protocol) or proxies.get('http')
        if not candidate:
            continue
        value = candidate if '://' in candidate else 'http://' + candidate
        try:
            parsed = urllib.parse.urlsplit(value)
            if (parsed.scheme not in ('http', 'https') or parsed.hostname not in ('127.0.0.1', 'localhost', '::1')
                    or parsed.username or parsed.password or not parsed.port
                    or parsed.path not in ('', '/') or parsed.query or parsed.fragment):
                continue
        except ValueError:
            continue
        os.environ[protocol.upper() + '_PROXY'] = value
    if not os.environ.get('NO_PROXY') and not os.environ.get('no_proxy'):
        os.environ['NO_PROXY'] = '127.0.0.1,localhost,::1,192.168.5.200'
