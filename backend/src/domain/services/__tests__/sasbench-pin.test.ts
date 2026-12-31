import { readPinOverride, writePinOverride } from '../sasbench-pin';

const URL1 = 'https://github.com/paulmataruso/EasySASBench.git#' + 'a'.repeat(40);
const URL2 = 'https://github.com/paulmataruso/EasySASBench.git#' + 'b'.repeat(40);

describe('readPinOverride', () => {
  it('returns null when absent or empty', () => {
    expect(readPinOverride('')).toBeNull();
    expect(readPinOverride('A=1\nB=2\n')).toBeNull();
    expect(readPinOverride('SASBENCH_CONTEXT=\n')).toBeNull();
  });
  it('reads plain, quoted and exported values', () => {
    expect(readPinOverride(`SASBENCH_CONTEXT=${URL1}\n`)).toBe(URL1);
    expect(readPinOverride(`SASBENCH_CONTEXT="${URL1}"\n`)).toBe(URL1);
    expect(readPinOverride(`SASBENCH_CONTEXT='${URL1}'\n`)).toBe(URL1);
    expect(readPinOverride(`export SASBENCH_CONTEXT=${URL1}\n`)).toBe(URL1);
    expect(readPinOverride(`  SASBENCH_CONTEXT = ${URL1}`)).toBe(URL1);
  });
  it('ignores commented lines and similarly named keys', () => {
    expect(readPinOverride(`# SASBENCH_CONTEXT=${URL1}\n`)).toBeNull();
    expect(readPinOverride(`SASBENCH_CONTEXT_X=${URL1}\n`)).toBeNull();
    expect(readPinOverride(`XSASBENCH_CONTEXT=${URL1}\n`)).toBeNull();
  });
  it('last assignment wins', () => {
    expect(readPinOverride(`SASBENCH_CONTEXT=${URL1}\nSASBENCH_CONTEXT=${URL2}\n`)).toBe(URL2);
  });
  it('strips an inline comment from an unquoted value but keeps # in the URL', () => {
    expect(readPinOverride(`SASBENCH_CONTEXT=${URL1} # pinned\n`)).toBe(URL1);
    expect(readPinOverride(`SASBENCH_CONTEXT="${URL1}" # pinned\n`)).toBe(URL1);
  });
  it('handles CRLF', () => {
    expect(readPinOverride(`A=1\r\nSASBENCH_CONTEXT=${URL1}\r\n`)).toBe(URL1);
  });
});

describe('writePinOverride', () => {
  it('appends when absent, preserving everything', () => {
    expect(writePinOverride('A=1\n# c\n', URL1)).toBe(`A=1\n# c\nSASBENCH_CONTEXT=${URL1}\n`);
    expect(writePinOverride('A=1', URL1)).toBe(`A=1\nSASBENCH_CONTEXT=${URL1}\n`);
    expect(writePinOverride('', URL1)).toBe(`SASBENCH_CONTEXT=${URL1}\n`);
    expect(writePinOverride('A=1\r\n', URL1)).toBe(`A=1\r\nSASBENCH_CONTEXT=${URL1}\r\n`);
  });
  it('replaces in place and leaves other lines byte-identical', () => {
    const before = `A=1\n\n# note  \nSASBENCH_CONTEXT=${URL1}\nB="x y"  \n`;
    expect(writePinOverride(before, URL2)).toBe(`A=1\n\n# note  \nSASBENCH_CONTEXT=${URL2}\nB="x y"  \n`);
  });
  it('keeps an export prefix and a missing trailing newline', () => {
    expect(writePinOverride(`export SASBENCH_CONTEXT=${URL1}`, URL2)).toBe(`export SASBENCH_CONTEXT=${URL2}`);
  });
  it('does not touch commented examples', () => {
    const before = `# SASBENCH_CONTEXT=${URL1}\n`;
    expect(writePinOverride(before, URL2)).toBe(`${before}SASBENCH_CONTEXT=${URL2}\n`);
  });
  it('collapses duplicate assignments to one', () => {
    const out = writePinOverride(`SASBENCH_CONTEXT=${URL1}\nA=1\nSASBENCH_CONTEXT=${URL1}\n`, URL2);
    expect(out).toBe(`A=1\nSASBENCH_CONTEXT=${URL2}\n`);
    expect(readPinOverride(out)).toBe(URL2);
  });
  it('removes the line and only that line', () => {
    expect(writePinOverride(`A=1\nSASBENCH_CONTEXT=${URL1}\nB=2\n`, null)).toBe('A=1\nB=2\n');
    expect(writePinOverride(`# SASBENCH_CONTEXT=${URL1}\nSASBENCH_CONTEXT=${URL1}\n`, null))
      .toBe(`# SASBENCH_CONTEXT=${URL1}\n`);
    expect(writePinOverride(`A=1\nSASBENCH_CONTEXT=${URL1}\nSASBENCH_CONTEXT=${URL2}\n`, null)).toBe('A=1\n');
  });
  it('removal is a no-op when absent', () => {
    expect(writePinOverride('A=1\nB=2', null)).toBe('A=1\nB=2');
    expect(writePinOverride('', null)).toBe('');
  });
  it('round-trips', () => {
    const t = writePinOverride('A=1\n', URL1);
    expect(readPinOverride(t)).toBe(URL1);
    expect(writePinOverride(t, null)).toBe('A=1\n');
  });
});
