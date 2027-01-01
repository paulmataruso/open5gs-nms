#!/usr/bin/env python3
"""Logged-in client for the open5gs-nms REST API (stdlib only).

Usage:
  nms-api.py METHOD /api/path [JSON_BODY] [--out FILE_OR_DIR] [--upload FILE] [--max N]

Environment:
  NMS_URL       base URL, default http://127.0.0.1:3001 (nginx: http://<host>:8888)
  NMS_USER      default admin
  NMS_PASSWORD  default: FIRST_RUN_PASSWORD read from NMS_ENV (default ./.env)

--out     stream the response body to a file (a directory keeps the server's
          filename) -- for /api/backup/full/download.
--upload  send a file as the raw request body (application/gzip) -- for
          /api/backup/full/upload.
--max     truncate printed JSON to N characters (default: no limit).
Prints the HTTP status on the first line, then the body. Exit 1 on >= 400.
"""
import http.cookiejar
import json
import os
import sys
import urllib.error
import urllib.request


def password():
    if os.environ.get('NMS_PASSWORD'):
        return os.environ['NMS_PASSWORD']
    env = os.environ.get('NMS_ENV', '.env')
    try:
        with open(env) as f:
            for line in f:
                if line.startswith('FIRST_RUN_PASSWORD='):
                    return line.split('=', 1)[1].strip().strip('"\'')
    except OSError:
        pass
    sys.exit(f'No password: set NMS_PASSWORD or point NMS_ENV at the deployment .env (tried {env})')


def main(argv):
    args, opts, i = [], {}, 0
    while i < len(argv):
        if argv[i] in ('--out', '--upload', '--max'):
            opts[argv[i]] = argv[i + 1]
            i += 2
        else:
            args.append(argv[i])
            i += 1
    if len(args) < 2:
        sys.exit(__doc__)
    method, path = args[0].upper(), args[1]
    if not path.startswith('/api/'):
        path = '/api' + (path if path.startswith('/') else '/' + path)
    base = os.environ.get('NMS_URL', 'http://127.0.0.1:3001').rstrip('/')

    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def request(m, p, data=None, ctype='application/json'):
        req = urllib.request.Request(base + p, method=m, data=data, headers={'Content-Type': ctype})
        return opener.open(req, timeout=3600)

    try:
        request('POST', '/api/auth/login', json.dumps({'username': os.environ.get('NMS_USER', 'admin'), 'password': password()}).encode()).read()
    except urllib.error.HTTPError as e:
        sys.exit(f'login failed: HTTP {e.code}')

    if '--upload' in opts:
        with open(opts['--upload'], 'rb') as f:
            data, ctype = f.read(), 'application/gzip'
    else:
        data = args[2].encode() if len(args) > 2 and args[2] else None
        ctype = 'application/json'

    try:
        resp = request(method, path, data, ctype)
        status = resp.status
    except urllib.error.HTTPError as e:
        resp, status = e, e.code

    if '--out' in opts and status < 400:
        out = opts['--out']
        if os.path.isdir(out):
            name = resp.headers.get('Content-Disposition', '').split('filename=')[-1].strip('"') or 'download.bin'
            out = os.path.join(out, os.path.basename(name))
        fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'wb') as f:
            while True:
                chunk = resp.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk)
        print(status)
        print(out)
        return 0

    body = resp.read()
    print(status)
    try:
        text = json.dumps(json.loads(body or b'null'), indent=1)
    except ValueError:
        text = body.decode(errors='replace')
    limit = int(opts.get('--max', 0))
    print(text[:limit] if limit else text)
    return 1 if status >= 400 else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
