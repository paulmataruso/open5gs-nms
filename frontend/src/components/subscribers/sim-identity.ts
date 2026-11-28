// SIM identity generators (ICCID with Luhn check digit, IMSI, random hex) and the
// ICCID decoder. Kept out of SubscriberPage.tsx so that file exports only
// components and Vite Fast Refresh keeps working.

// Generate random hex string of specified length
export function randomHex(length: number): string {
  const bytes = new Uint8Array(length / 2);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('');
}

// Generate ICCID (Integrated Circuit Card Identifier)
// Format: 89 (Telecom) + CC (Country Code) + II (Issuer) + XXXXXXXXXXXX (Account) + C (Checksum)
// Standard is 19-20 digits total
export function generateICCID(mcc: string, issuer: string, accountNumber?: string): string {
  const mii = '89'; // Major Industry Identifier - Telecom
  
  // Country code from MCC
  // For 3-digit MCC, use all 3; for 2-digit, use 2
  const countryCode = mcc.length === 3 ? mcc : mcc.substring(0, 2).padStart(2, '0');
  
  // If no account number provided, generate random
  // Total should be 19 digits before checksum (20 total with checksum)
  // 89 (2) + CC (2-3) + Issuer (2-3) + Account (11-12) = 19
  const usedLength = mii.length + countryCode.length + issuer.length;
  const accountLength = 19 - usedLength;
  const account = accountNumber || Array.from({ length: accountLength }, () => Math.floor(Math.random() * 10)).join('');
  
  const partial = mii + countryCode + issuer + account;
  
  // Luhn check-digit computation (ITU-T E.118). Double every SECOND digit
  // counting from the rightmost PAYLOAD digit -- i.e. the rightmost payload
  // digit IS doubled, because in the finished ICCID it sits one place left of
  // the check digit. Using the other parity here (the rule for VALIDATING a
  // number that already carries its check digit) yields a digit that fails a
  // standard Luhn check: payload 7992739871 gave 4 where the real rule gives 3.
  let sum = 0;
  for (let i = partial.length - 1; i >= 0; i--) {
    let digit = parseInt(partial[i]);
    if ((partial.length - i) % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  const checksum = (10 - (sum % 10)) % 10;
  
  return partial + checksum;
}

// Decode ICCID for display
export function decodeICCID(iccid: string): string {
  if (iccid.length < 10) return 'Invalid ICCID';
  
  const mii = iccid.substring(0, 2);
  const country = iccid.substring(2, 5);
  const issuer = iccid.substring(5, 7);
  const account = iccid.substring(7, iccid.length - 1);
  const check = iccid.substring(iccid.length - 1);
  
  return `MII:${mii} | Country:${country} | Issuer:${issuer} | Account:${account} | Check:${check}`;
}

// Generate IMSI (International Mobile Subscriber Identity)
// Format: MCC (3 digits) + MNC (2-3 digits) + MSIN (9-10 digits)
export function generateIMSI(mcc: string, mnc: string): string {
  const msinLength = 15 - mcc.length - mnc.length; // Total IMSI is 15 digits
  const msin = Array.from({ length: msinLength }, () => Math.floor(Math.random() * 10)).join('');
  return mcc + mnc + msin;
}
