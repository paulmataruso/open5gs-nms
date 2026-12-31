#!/usr/bin/env python3

# small utility program to deal with 5G SUCI key material, at least for the ECIES Protection Scheme
# Profile A (curve25519) and B (secp256r1)

# (C) 2024 by Harald Welte <laforge@osmocom.org>
# SPDX-License-Identifier: GPL-2.0+

import argparse

from osmocom.utils import b2h
from Cryptodome.PublicKey import ECC
# if used with pycryptodome < v3.21.0 you will get the following error when using curve25519:
# "Cryptodome.PublicKey.ECC.UnsupportedEccFeature: Unsupported ECC purpose (OID: 1.3.101.110)"

def gen_key(opts):
    # FIXME: avoid overwriting key files
    mykey = ECC.generate(curve=opts.curve)
    # Open5GS's UDM reads the two profiles in different PEM forms
    # (lib/crypt/ogs-base64.c): X25519 as PKCS#8 "PRIVATE KEY", secp256r1 only
    # as SEC1 "EC PRIVATE KEY". pycryptodome defaults to PKCS#8 for both, which
    # left every Profile B key unloadable ("Could not find PEM BEGIN line").
    use_pkcs8 = opts.curve != 'secp256r1'
    data = mykey.export_key(format='PEM', use_pkcs8=use_pkcs8)
    with open(opts.key_file, "wt") as f:
        f.write(data)

def pem_form(opts):
    # Which PEM form the file is in. Reads only the BEGIN line; prints no key.
    with open(opts.key_file, "r") as f:
        first = f.readline().strip()
    print({'-----BEGIN EC PRIVATE KEY-----': 'sec1',
           '-----BEGIN PRIVATE KEY-----': 'pkcs8'}.get(first, 'other'))

def to_sec1(opts):
    # Rewrite a secp256r1 key as SEC1 "EC PRIVATE KEY", the only form the UDM
    # loads. Same key, so the public key and every SIM provisioned with it are
    # unchanged. Written to a temp file and renamed over, keeping the mode.
    import os, tempfile
    with open(opts.key_file, "r") as f:
        mykey = ECC.import_key(f.read())
    if mykey.curve not in ('NIST P-256', 'p256', 'P-256', 'prime256v1', 'secp256r1'):
        raise SystemExit('not a secp256r1 key: ' + str(mykey.curve))
    data = mykey.export_key(format='PEM', use_pkcs8=False)
    d = os.path.dirname(os.path.abspath(opts.key_file))
    fd, tmp = tempfile.mkstemp(dir=d, prefix='.suci-')
    try:
        with os.fdopen(fd, "wt") as f:
            f.write(data)
        os.chmod(tmp, os.stat(opts.key_file).st_mode & 0o7777)
        os.replace(tmp, opts.key_file)
    except BaseException:
        os.unlink(tmp) if os.path.exists(tmp) else None
        raise
    print('sec1')

def dump_pkey(opts):

    #with open("curve25519-1.key", "r") as f:

    with open(opts.key_file, "r") as f:
        data = f.read()
        mykey = ECC.import_key(data)

        der = mykey.public_key().export_key(format='raw', compress=opts.compressed)
        print(b2h(der))

arg_parser = argparse.ArgumentParser(description="""Generate or export SUCI keys for 5G SA networks""")
arg_parser.add_argument('--key-file', help='The key file to use', required=True)

subparsers = arg_parser.add_subparsers(dest='command', help="The command to perform", required=True)

parser_genkey = subparsers.add_parser('generate-key', help='Generate a new key pair')
parser_genkey.add_argument('--curve', help='The ECC curve to use', choices=['secp256r1','curve25519'], required=True)

parser_dump_pkey = subparsers.add_parser('dump-pub-key', help='Dump the public key')
parser_dump_pkey.add_argument('--compressed', help='Use point compression', action='store_true')

subparsers.add_parser('pem-form', help='Print the PEM form of the key file: sec1, pkcs8 or other')
subparsers.add_parser('to-sec1', help='Rewrite a secp256r1 key in the SEC1 form the UDM loads')

if __name__ == '__main__':

    opts = arg_parser.parse_args()

    if opts.command == 'generate-key':
        gen_key(opts)
    elif opts.command == 'dump-pub-key':
        dump_pkey(opts)
    elif opts.command == 'pem-form':
        pem_form(opts)
    elif opts.command == 'to-sec1':
        to_sec1(opts)
