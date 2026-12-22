import os
import unittest
from unittest.mock import patch
from voice_bridge_network import configure_local_proxy


class VoiceProxyTests(unittest.TestCase):
    def test_existing_windows_loopback_proxy_is_child_scoped(self):
        with patch('voice_bridge_network.sys.platform', 'win32'), patch.dict(os.environ, {'NO_PROXY': 'localhost'}, clear=True), patch('voice_bridge_network.system_proxies', return_value={'http': '127.0.0.1:10808'}):
            configure_local_proxy()
            self.assertEqual(os.environ['HTTPS_PROXY'], 'http://127.0.0.1:10808')
            self.assertIn('localhost', os.environ['NO_PROXY'])

    def test_never_overwrites_explicit_operator_proxy(self):
        with patch('voice_bridge_network.sys.platform', 'win32'), patch.dict(os.environ, {'https_proxy': 'http://operator.example:3128'}, clear=True), patch('voice_bridge_network.system_proxies', return_value={'https': '127.0.0.1:10808'}):
            configure_local_proxy()
            self.assertEqual(os.environ.get('HTTPS_PROXY') or os.environ.get('https_proxy'), 'http://operator.example:3128')

    def test_remote_or_credential_bearing_system_proxy_is_not_adopted(self):
        for proxy in ['http://remote.example:8080', 'http://user:secret@127.0.0.1:8080', 'http://127.0.0.1:8080/path', 'http://127.0.0.1:bad']:
            with self.subTest(proxy=proxy), patch('voice_bridge_network.sys.platform', 'win32'), patch.dict(os.environ, {}, clear=True), patch('voice_bridge_network.system_proxies', return_value={'https': proxy}):
                configure_local_proxy()
                self.assertNotIn('HTTPS_PROXY', os.environ)


if __name__ == '__main__':
    unittest.main()
