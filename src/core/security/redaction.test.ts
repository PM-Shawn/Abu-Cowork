import { describe, expect, it } from 'vitest';
import { redactInlineMediaPayloads, redactSensitiveMediaText } from './redaction';
import zhCN from '../../i18n/locales/zh-CN';

describe('redactInlineMediaPayloads', () => {
  it('redacts base64 data URL payloads without redacting ordinary paths', () => {
    const dataUrls = [
      'data:image/png;base64,QQ==',
      'data:image/png;charset=utf-8;base64,QUJDRA==',
      'data:application/pdf;name=secret.pdf;base64,JVBERi0=',
      'data:;base64,QQ==',
    ];
    const plainPath = '/Users/shawn/proj/src/index.ts';
    const glob = 'glob **/*.ts';
    const sanitized = redactInlineMediaPayloads(`${plainPath} ${glob} ${dataUrls.join(' ')}`);

    expect(sanitized).toContain(plainPath);
    expect(sanitized).toContain(glob);
    for (const dataUrl of dataUrls) {
      expect(sanitized).not.toContain(dataUrl);
    }
    expect(sanitized).not.toMatch(/QQ==|QUJDRA==|JVBERi0=/);
    expect(sanitized).not.toContain('[REDACTED:path]');
    expect(sanitized.match(/\[REDACTED:base64\]/g)).toHaveLength(4);
  });
});

describe('redactSensitiveMediaText', () => {
  it.each([
    zhCN.toolResult.computer.officeEditingUnavailable,
    '输入/输出设置',
    '１/２',
    'Cafe\u0301/menu',
    'готово/ожидание',
  ])('preserves slashes within Unicode text: %s', (text) => {
    expect(redactSensitiveMediaText(text)).toBe(text);
  });

  it.each([
    ['/用户/张三/截图.png', '/用户/张三/截图.png'],
    ['图片 /用户/张三/截图.png', '/用户/张三/截图.png'],
    ['路径:/用户/张三/截图.png', '/用户/张三/截图.png'],
    ['路径：/用户/张三/截图.png', '/用户/张三/截图.png'],
    ['(/用户/张三/截图.png)', '/用户/张三/截图.png'],
    ['（/用户/张三/截图.png）', '/用户/张三/截图.png'],
    ['/Users/张三/截图.png', '/Users/张三/截图.png'],
    ['路径:/home/张三/截图.png', '/home/张三/截图.png'],
    ['(/Volumes/资料/截图.png)', '/Volumes/资料/截图.png'],
    ['C:\\用户\\张三\\截图.png', 'C:\\用户\\张三\\截图.png'],
    ['\\\\服务器\\共享\\截图.png', '\\\\服务器\\共享\\截图.png'],
    ['file:///用户/张三/截图.png', '/用户/张三/截图.png'],
    ['FILE:///用户/张三/截图.png', '/用户/张三/截图.png'],
  ])('redacts an absolute Unicode path: %s', (text, path) => {
    const sanitized = redactSensitiveMediaText(text);
    expect(sanitized).not.toContain(path);
    expect(sanitized).toContain('[REDACTED:path]');
  });

  it('preserves URL paths containing Unicode text', () => {
    const url = 'https://example.test/用户/截图.png';
    expect(redactSensitiveMediaText(url)).toBe(url);
  });

  it('redacts parameterized and empty-MIME data URLs plus angle-bracketed local paths without breaking https', () => {
    const dataUrls = [
      'data:image/png;charset=utf-8;base64,QUJDRA==',
      'data:application/pdf;name=secret.pdf;base64,JVBERi0=',
      'data:;base64,QQ==',
    ];
    const httpsUrl = 'https://example.test/assets/a.png';
    const sanitized = redactSensitiveMediaText(
      `${dataUrls.join(' ')} </Users/alice/secret.png> ${httpsUrl}`,
    );

    for (const dataUrl of dataUrls) {
      expect(sanitized).not.toContain(dataUrl);
    }
    expect(sanitized).not.toContain('/Users/alice/secret.png');
    expect(sanitized).toContain('<[REDACTED:path]>');
    expect(sanitized).toContain(httpsUrl);
    expect(sanitized).toContain('[REDACTED:base64]');
  });

  it('preserves simple HTML closing tags while redacting angle-bracketed absolute paths', () => {
    const httpsUrl = 'https://example.test/assets/a.png';
    const sanitized = redactSensitiveMediaText(`</div> </Users/alice/secret.png> ${httpsUrl}`);

    expect(sanitized).toContain('</div>');
    expect(sanitized).not.toContain('/Users/alice/secret.png');
    expect(sanitized).toContain('<[REDACTED:path]>');
    expect(sanitized).toContain(httpsUrl);
  });

  it('redacts angle-wrapped POSIX, Windows, and UNC paths containing spaces', () => {
    const secrets = [
      '</Users/Alice Smith/private image.png>',
      '<C:\\Users\\Alice Smith\\private image.png>',
      '<\\\\server\\Alice Smith\\private image.png>',
    ];
    const sanitized = redactSensitiveMediaText(secrets.join(' | '));

    for (const secret of secrets) expect(sanitized).not.toContain(secret.slice(1, -1));
    expect(sanitized.match(/<\[REDACTED:path\]>/g)).toHaveLength(3);
  });

  it('redacts wrapped, URL-safe, and quoted-parameter base64 data URLs without leaving payload tails', () => {
    const inputs = [
      'data:image/png;base64,QUJD\nRA==',
      'data:image/png;base64,QUJD-RA__',
      'data:image/png;name="secret file.png";base64,QUJDRA==',
    ];
    const sanitized = redactSensitiveMediaText(inputs.join(' | '));

    expect(sanitized).not.toMatch(/QUJD|RA==|RA__|secret file\.png/);
    expect(sanitized.match(/\[REDACTED:base64\]/g)).toHaveLength(3);
  });

  describe('local paths on macOS, Linux and Windows', () => {
    it.each([
      ['macOS home', '截图已保存到 /Users/alice/Desktop/截图.png', '/Users/alice'],
      ['macOS external disk', 'see /Volumes/Customer Files', '/Volumes/Customer'],
      ['macOS temp', 'cache /var/folders/xy/T/abu-1.png', '/var/folders'],
      ['macOS private temp', 'at /private/var/folders/xy/a.png', '/private/var'],
      ['macOS app data', '/Library/Application Support/com.abu.app/x.db', '/Library/Application'],
      ['Linux home', 'output:/home/bob/report.pdf', '/home/bob'],
      ['Linux root home', 'in /root/data.xlsx', '/root/data'],
      ['Linux temp', '(/tmp/abu-work/page.png)', '/tmp/abu-work'],
      ['Linux mounts', '/mnt/share/a.png and /media/usb/b.png', '/mnt/share'],
      ['Linux opt and srv', '/opt/app/x.png /srv/files/y.png', '/srv/files'],
      ['home shorthand', 'saved to ~/Documents/合同.pdf', '~/Documents'],
      ['Windows drive', 'C:\\Users\\Alice\\Desktop\\a.png', 'Alice'],
      ['Windows forward slashes', 'D:/工作/报表.xlsx', 'D:/工作'],
      ['UNC share', '\\\\fileserver\\财务\\a.xlsx', 'fileserver'],
      ['file URL', 'file:///opt/x/a.png', '/opt/x'],
    ])('redacts a %s path', (_label, text, secret) => {
      const sanitized = redactSensitiveMediaText(text);
      expect(sanitized).not.toContain(secret);
      expect(sanitized).toContain('[REDACTED:path]');
    });

    // Absolute paths of any root and any case are still redacted, as on upstream/dev.
    // The shapes that are no longer redacted are listed under 'what is no longer redacted'.
    it.each([
      ['/etc/hosts', '/etc/hosts'],
      ['cat /proc/1/status', '/proc/1'],
      ['在 /data/exports/a.csv 里', '/data/exports'],
      ['/workspace/app/src/index.ts', '/workspace/app'],
      ['/users/alice/a.png', '/users/alice'],
      ['见 /api/v1/orders 接口', '/api/v1/orders'],
      ['/客户资料/合同/a.pdf', '/客户资料/合同'],
      ['(/a/b)', '/a/b'],
      ['x:/srv/a', '/srv/a'],
      ['(见)/Users/alice/a.png', '/Users/alice'],
      ['/tmp', '/tmp'],
      ['listed /tmp/ and more', '/tmp/'],
      ['wrote /report.pdf', '/report.pdf'],
      ['/年度总结.docx', '/年度总结.docx'],
    ])('redacts any root, any shape upstream redacted: %s', (text, secret) => {
      const sanitized = redactSensitiveMediaText(text);
      expect(sanitized).not.toContain(secret);
      expect(sanitized).toContain('[REDACTED:path]');
    });

    // Drive paths, UNC shares and file:// URLs are redacted as on upstream/dev,
    // right after other text as well.
    it.each([
      ['已保存到C:\\tmp\\a.png', '已保存到[REDACTED:path]'],
      ['已保存到\\\\server\\share\\a.png', '已保存到[REDACTED:path]'],
      ['见file:///tmp/a.png', '见file://[REDACTED:path]'],
      ['9file:///Users/alice/x.txt', '9file://[REDACTED:path]'],
      ['x.file:///Users/alice/x.txt', 'x.file://[REDACTED:path]'],
    ])('redacts a drive, UNC or file path right after other text: %s', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });

    // `~/` is redacted whatever follows it, one segment too.
    it.each([
      ['see ~/客户资料', 'see [REDACTED:path]'],
      ['see ~/123', 'see [REDACTED:path]'],
    ])('redacts every ~/ path: %s', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });

    it('ends a path at Chinese punctuation, so the sentence after it stays', () => {
      expect(redactSensitiveMediaText('截图已保存到/Users/alice/a.png，请查看。')).toBe('截图已保存到[REDACTED:path]，请查看。');
      expect(redactSensitiveMediaText('文件（D:\\合同\\a.pdf）已读')).toBe('文件（[REDACTED:path]）已读');
    });

    // A user's folder name may hold a space; upstream/dev cuts the path there and leaves the rest.
    it.each([
      ['/Users/Zhang San/Documents/a.png', '[REDACTED:path]'],
      ['C:\\Users\\Zhang San\\Desktop\\a.png', '[REDACTED:path]'],
      ['see /home/zhang san/a.png now', 'see [REDACTED:path] now'],
    ])('takes a user name with a space whole: %s', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });
  });

  // The narrowing against upstream/dev: these shapes name no place on this
  // machine by themselves, and the model reads them in tool results.
  describe('what is no longer redacted', () => {
    it.each([
      ['a relative path from the current folder', 'see ./secret/keys.txt'],
      ['a relative path from the parent folder', 'see ../secret/keys.txt'],
      ['a UNC host name without a share', 'open \\\\fileserver now'],
      ['a lone non-ASCII path name', '/客户资料'],
    ])('keeps %s', (_label, text) => {
      expect(redactSensitiveMediaText(text)).toBe(text);
    });

    it.each([
      ['a UNC share', '\\\\fileserver\\share'],
      ['a UNC share written with a slash after the host', '\\\\fileserver/share/a.png'],
      ['a non-ASCII path of two segments', '/客户资料/合同.pdf'],
      ['a non-ASCII volume', '/Volumes/客户资料'],
    ])('still redacts %s whole', (_label, text) => {
      expect(redactSensitiveMediaText(text)).toBe('[REDACTED:path]');
    });

    // A path written without a root, from `./` or `../`, or right after Chinese
    // text is ordinary text unless it goes through a user's folder. upstream/dev
    // keeps the five rows without a root and 已保存到/tmp/a.png whole, and cuts
    // the ./ and ../ rows after the dot.
    it.each([
      '客户资料/合同.pdf',
      '图片/a.png',
      '收入/支出.xlsx',
      'docs/客户/合同.pdf',
      '图片/2026/a.png',
      './客户资料/合同.pdf',
      '../项目/报告.docx',
      '已保存到/tmp/a.png',
    ])('keeps %s whole', (text) => {
      expect(redactSensitiveMediaText(text)).toBe(text);
    });

    it.each([
      ['已保存到/Users/alice/a.png', '已保存到[REDACTED:path]'],
      ['已保存到./Users/alice/x.txt', '已保存到[REDACTED:path]'],
      ['保存在../Users/alice/x.txt', '保存在[REDACTED:path]'],
      ['已保存到 /tmp/a.png', '已保存到 [REDACTED:path]'],
      ['已保存到：/tmp/a.png', '已保存到：[REDACTED:path]'],
    ])('still redacts the path in %s', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });

    // `./` and `../` start no path right after an ASCII word or a dot, nor `~`
    // right after a letter or digit, but the `/` after them still does. A path
    // through a user's folder is redacted from that `/`, as on upstream/dev.
    it.each([
      ['file./Users/alice/x.txt', 'file.[REDACTED:path]'],
      ['v1../Users/alice/x.txt', 'v1..[REDACTED:path]'],
      ['src/../Users/alice/x.txt', 'src/..[REDACTED:path]'],
      ['foo-/Users/alice/x.txt', 'foo-[REDACTED:path]'],
      ['已保存到~/Users/alice', '已保存到~[REDACTED:path]'],
    ])('redacts the user folder in %s from its slash', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });

    // Without a user's folder, a `/` right after a dot or a hyphen is text, as
    // one right after Chinese text is (upstream/dev redacts these from the `/`).
    it.each(['file./secret/keys.txt', 'v1../x', 'e.g./tmp/x', 'pre-/post-processing'])('keeps %s whole after a dot or a hyphen', (text) => {
      expect(redactSensitiveMediaText(text)).toBe(text);
    });

    // A `/` right after a `~` that starts no path counts like any other `/`, as on upstream/dev.
    it.each([
      ['已保存到~/Desktop/报告.docx', '已保存到~[REDACTED:path]'],
      ['已保存到~/a.png', '已保存到~[REDACTED:path]'],
    ])('redacts the path after the ~ in %s', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });

    // The cost of redacting every path through `Users/<name>` or `home/<name>`:
    // a project folder called `home` is taken for a user's folder, also right
    // after Chinese text, where upstream/dev keeps the path.
    it.each([
      ['see ./src/pages/home/index.tsx', 'see [REDACTED:path]'],
      ['see ../src/pages/home/index.tsx', 'see [REDACTED:path]'],
      ['首页/home/index.tsx', '首页[REDACTED:path]'],
      ['路由是/home/index', '路由是[REDACTED:path]'],
    ])('redacts %s, a path with a folder named home', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });

    // The folder names are matched in any case: the default file systems of
    // macOS and Windows ignore case, so `/USERS/alice` is `/Users/alice`.
    it.each(['see ./users/alice/x.txt', 'see ./src/pages/Home/index.tsx'])('redacts %s (another spelling of the folder)', (text) => {
      expect(redactSensitiveMediaText(text)).toBe('see [REDACTED:path]');
    });

    // Which lone names count: a file name, or a plain ASCII name that starts with a letter.
    it.each(['/123', '/2026', '/3d-models', '/Données', '(a)/b', '50%/year', '元~/月'])('keeps the lone name in %s', (text) => {
      expect(redactSensitiveMediaText(text)).toBe(text);
    });
    it.each(['/tmp', '/secret', '/合同.pdf', '/a.png'])('still redacts the lone name %s', (text) => {
      expect(redactSensitiveMediaText(text)).toBe('[REDACTED:path]');
    });

    // A relative path is kept for what it does not say. One that goes through a
    // user's folder names the user, whatever it starts with.
    it.each([
      ['./', 'see ./Users/alice/x.txt'],
      ['../', 'see ../Users/alice/x.txt'],
      ['./ under home', 'see ./home/bob/keys'],
      ['.\\', 'see .\\Users\\alice\\x.txt'],
    ])('still redacts a relative path through a user folder (%s)', (_label, text) => {
      expect(redactSensitiveMediaText(text)).toBe('see [REDACTED:path]');
    });
  });

  // Inputs from the review of #845 where upstream/dev removes the user name:
  // a path right after a URL, and a user folder spelled in another case.
  describe('the user name next to a URL or in another case', () => {
    it.each([
      '链接：https://h.example/x，路径：/Users/alice/x.txt',
      '链接：https://h.example/x，路径：C:\\Users\\alice\\x.txt',
      '见 https://h.example/x。/Users/alice/x.txt',
      'see https://h.example/x,/Users/alice/x.txt',
      'https://h.example/a?p=/Users/alice/x.txt',
      'https://h.example/x?f=C:\\Users\\alice\\x.txt',
      'https://h.example/#/Users/alice/x.txt',
      'http://localhost:5173/__open-in-editor?file=/Users/alice/proj/a.ts',
      'e.g./USERS/alice/x.txt',
      'x./Home/alice/x.txt',
      'foo-/HOME/alice',
    ])('removes the user name from %s', (text) => {
      const sanitized = redactSensitiveMediaText(text);
      expect(sanitized).not.toContain('alice');
      expect(sanitized).toContain('[REDACTED:path]');
    });

    // The URL itself stays: only the path after it, or in its query or fragment, goes.
    it.each([
      ['链接：https://h.example/x，路径：/Users/alice/x.txt', '链接：https://h.example/x，路径：[REDACTED:path]'],
      ['see https://h.example/x,/Users/alice/x.txt', 'see https://h.example/x,[REDACTED:path]'],
      ['http://localhost:5173/__open-in-editor?file=/Users/alice/proj/a.ts', 'http://localhost:5173/__open-in-editor?file=[REDACTED:path]'],
      ['https://h.example/#/Users/alice/x.txt', 'https://h.example/#[REDACTED:path]'],
      ['https://h.example/x?u=file:///Users/alice/x.txt', 'https://h.example/x?u=file://[REDACTED:path]'],
      ['file:///tmp/a.png，/Users/alice/x.txt', 'file://[REDACTED:path]，[REDACTED:path]'],
      ['/Users/alice https://h.example/x', '[REDACTED:path] https://h.example/x'],
    ])('keeps the URL in %s', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });
  });

  describe('text that only contains slashes', () => {
    it.each([
      '基础顾问费为人民币贰拾万元整（¥200,000.00)/年，按协议第五条第（二）款约定支付。',
      '单价 1,500.00 万元/个，包括但不限于本附件所列工具。',
      '服务费（¥30,000.00）/个，按附件一交付。',
      '增长 12%/年',
      'A/B 两版方案',
      '甲方 / 乙方',
      '/ 分隔的字段',
      '/',
      '1/2 和 3/4',
      'and/or',
      '签订日期：2026/09/28',
      '比例 1:100，C40/C50 混凝土',
      'https://example.com/Users/alice/a.png',
      'https://example.test/home/index.html',
      'http://intranet:8080/Users/list',
      '合同金额 5,000 元 /年，按季支付',
      '（¥30,000.00）/年',
      '（¥30,000.00）/year',
      '(¥30,000.00)/year',
      '[上限]/月',
      '甲方 /乙方',
      '价格/元 /年',
      '分子/分母',
      'TCP/IP',
      '</div></td>',
      '~ 约 5/6',
    ])('keeps: %s', (text) => {
      expect(redactSensitiveMediaText(text)).toBe(text);
    });
  });

  describe('tool error text', () => {
    it.each([
      ['Error: spawn C:\\Users\\Some Name\\AppData\\Local\\Programs\\soffice\\soffice.exe ENOENT', 'Error: spawn [REDACTED:path] ENOENT'],
      ["ENOENT: no such file or directory, open 'C:\\Users\\Some Name\\AppData\\Roaming\\Abu\\cache\\a b.docx'", "ENOENT: no such file or directory, open '[REDACTED:path]'"],
      ['failed reading C:\\Users\\Some Name\\Documents\\My Folder\\a.pdf: boom', 'failed reading [REDACTED:path]: boom'],
      ['Error: spawn /Users/some name/Library/Application Support/Abu/bin/pdftotext ENOENT', 'Error: spawn [REDACTED:path] ENOENT'],
      ['spawn /Users/zhang/Library/Application Support/Abu/bin/x EACCES', 'spawn [REDACTED:path] EACCES'],
    ])('leaves no part of the path of: %s', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });

    it('does not run on past a path into the next word', () => {
      expect(redactSensitiveMediaText('open C:\\Users\\bob\\a.txt and then stop')).toBe('open [REDACTED:path] and then stop');
    });
  });

  describe('names with several spaces under a user folder', () => {
    it.each([
      ['C:\\Users\\Alice\\Documents\\My Great Folder\\contract.pdf', '[REDACTED:path]'],
      ['c:\\users\\alice\\Documents\\My Great Folder\\Q3 final budget draft.xlsx', '[REDACTED:path]'],
      ['C:\\Users\\Alice Smith\\Desktop\\Client Files 2026\\Signed Contract v2.docx', '[REDACTED:path]'],
      ['/Users/alice/Documents/My Great Folder/contract.pdf', '[REDACTED:path]'],
      ['/Users/alice/Library/Application Support/My Great App/cache/a.db', '[REDACTED:path]'],
      ['/home/bob/Documents/Q3 final report v2.docx', '[REDACTED:path]'],
      ['/Users/some name/My Great Folder/x', '[REDACTED:path]'],
      ['C:\\Users\\张三\\我的 资料 文件夹\\合同.pdf', '[REDACTED:path]'],
      ['~/Library/Application Support/Abu/x.db', '[REDACTED:path]'],
      ['~/Documents/My Great Folder/x.pdf', '[REDACTED:path]'],
      ['~/我的 文件/x.png', '[REDACTED:path]'],
      ['~\\Documents\\My Great Folder\\x.pdf', '[REDACTED:path]'],
    ])('removes the whole path: %s', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });

    it.each([
      ['Saved to C:\\Users\\Alice\\Documents\\My Great Folder\\contract.pdf and then closed the file.', 'Saved to [REDACTED:path] and then closed the file.'],
      ['Saved to /Users/alice/Documents/My Great Folder/contract.pdf. Next step is review.', 'Saved to [REDACTED:path]. Next step is review.'],
      ['Saved to /Users/alice/Documents/My Great Folder/contract.pdf, then see the other copy.', 'Saved to [REDACTED:path], then see the other copy.'],
      ['已保存到 C:\\Users\\张三\\我的 资料 文件夹\\合同.pdf，请查看。', '已保存到 [REDACTED:path]，请查看。'],
      ['Opened "/Users/alice/My Great Folder/a.pdf" for review', 'Opened "[REDACTED:path]" for review'],
      ['read /Users/alice/Documents/a.pdf and/or the notes', 'read [REDACTED:path] and/or the notes'],
      ['C:\\Users\\Alice\\a.pdf and C:\\Users\\Bob\\My Great Folder\\b.pdf', '[REDACTED:path] and [REDACTED:path]'],
      ['/Users/alice/Desktop and /Users/bob/My Great Folder/x.png ok', '[REDACTED:path] and [REDACTED:path] ok'],
      ['Error: spawn /Users/alice/bin/tool failed to start the process', 'Error: spawn [REDACTED:path] failed to start the process'],
      ['see /Users/alice/Documents for the files', 'see [REDACTED:path] for the files'],
      // A relative path after a path under a user folder is a path of its own, whether it starts with ./ or ../.
      ['cp /Users/alice/Documents/report ./out/report.txt', 'cp [REDACTED:path] ./out/report.txt'],
      ['cp /Users/alice/Documents/report ../out/report.txt', 'cp [REDACTED:path] ../out/report.txt'],
      ['see ~/Documents/a.pdf and the rest', 'see [REDACTED:path] and the rest'],
      ['saved to ~/Documents/My Great Folder/a.pdf。请查看', 'saved to [REDACTED:path]。请查看'],
      ['saved to ~/Documents/My Great Folder/a.pdf, then close it', 'saved to [REDACTED:path], then close it'],
      ['line one /Users/alice/Documents\nMy Great Folder holds it', 'line one [REDACTED:path]\nMy Great Folder holds it'],
    ])('keeps the prose after a path: %s', (text, expected) => {
      expect(redactSensitiveMediaText(text)).toBe(expected);
    });
  });

  describe('long input', () => {
    // Every case reads its text once: a quadratic scan takes seconds on these.
    it.each([
      ['a path followed by 10,000 `)`', '见 /tmp/a' + ')'.repeat(10_000)],
      ['a path followed by 50,000 `)`', '见 /tmp/a' + ')'.repeat(50_000)],
      ['a path followed by 50,000 `]`', '见 /tmp/a' + ']'.repeat(50_000)],
      ['5,000 `/home/u<n>`, space-separated', Array.from({ length: 5_000 }, (_, i) => `/home/u${i}`).join(' ')],
      ['`/Users/a ` 6,000 times', '/Users/a '.repeat(6_000)],
      ['`C:\\Users\\a ` 5,000 times', 'C:\\Users\\a '.repeat(5_000)],
      ['`客/` 25,000 times', '客/'.repeat(25_000)],
      ['`e.g./x` 8,000 times', 'e.g./x'.repeat(8_000)],
      ['`\\/` 25,000 times', '\\/'.repeat(25_000)],
      // Names under a user's folder hold spaces: the words after each space are looked at once.
      ['`~/a` and ` b/c` 20,000 times, one path', '~/a' + ' b/c'.repeat(20_000)],
      ['`/Users/a/b` and 25,000 plain words', '/Users/a/b ' + 'w '.repeat(25_000)],
      ['`/Users/a/b w w w w ` 5,000 times', '/Users/a/b w w w w '.repeat(5_000)],
      ['`C:\\Users\\a\\My Folder ` 5,000 times', 'C:\\Users\\a\\My Folder '.repeat(5_000)],
      ['`/home/u/a b.txt ` 5,000 times', '/home/u/a b.txt '.repeat(5_000)],
    ])('finishes %s in under 100 ms', (_, text) => {
      redactSensitiveMediaText('见 /tmp/a)');
      const start = performance.now();
      redactSensitiveMediaText(text);
      expect(performance.now() - start).toBeLessThan(100);
    });
  });
});
