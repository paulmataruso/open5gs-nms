/**
 * A shell test that is TRUE when `certPath` is absent or its SAN does not
 * cover `fqdn`, for "issue only when needed" certificate scripts.
 *
 * `openssl x509 -checkhost` prints "does match" or "does NOT match"; only the
 * former counts. Used by certificates whose name is DERIVED (from a PLMN or a
 * Diameter realm) and can therefore change under a certificate that exists.
 */
export function certNeedsIssueTest(certPath: string, fqdn: string): string {
  return `{ [ ! -f ${certPath} ] || ! openssl x509 -in ${certPath} -noout -checkhost '${fqdn}' 2>/dev/null | grep -q 'does match'; }`;
}
