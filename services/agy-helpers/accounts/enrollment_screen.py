# SPDX-License-Identifier: AGPL-3.0-only
"""登录界面的锚点和脱敏。"""
import re

ANCHORS = {
    'login': re.compile(r'Starting OAuth authentication flow|Open this link in a browser to log in with Google|Open the following URL in your local browser to authenticate', re.I),
    'url': re.compile(r'https://accounts\.google\.com/[^\s<>"\x27]+'),
    'code': re.compile(r'paste the authorization code|paste it below', re.I),
    'rejected': re.compile(r'token exchange failed|couldn\x27t read the authorization code', re.I),
    'start-failed': re.compile(r'failed to start OAuth process', re.I),
}
ANSI = re.compile(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]')
CONTROLS = re.compile(r'[\x00-\x09\x0b-\x1f\x7f-\x9f]')
EMAIL = re.compile(r'([\w.%+-])[\w.%+-]*@[\w.-]+')
URL = re.compile(r'(?:https?://|www\.)[^\s<>"\x27]+', re.I)
TOKEN = re.compile(r'(?<![\w/])(?:[0-9a-f]{16,}|[A-Za-z0-9_+=./%-]{24,}|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?!\w)', re.I)


def plain(screen):
    return CONTROLS.sub('', ANSI.sub('', screen.replace('\r\n', '\n').replace('\r', '\n')))


def safe_hint(screen):
    cleaned = TOKEN.sub('<已隐去>', EMAIL.sub(r'\1***', URL.sub('<网址>', plain(screen))))
    return [line.strip()[:240] for line in cleaned.splitlines() if line.strip()][-12:] or None
