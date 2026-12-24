import { describe, expect, it } from 'vitest';
import { isAttachmentName, isCloudAttachmentPath, messageWithAttachments, planCloudAttachments, wordsOfMessage } from './attachments';

describe('cloud attachments', () => {
  describe('planCloudAttachments', () => {
    it('names a file of the folder being sent where it already is, and copies any other file into the attachment folder', () => {
      expect(planCloudAttachments(['/Users/demo/reports/q3/notes.txt', '/Users/demo/Desktop/photo.png'], '/Users/demo/reports/')).toEqual({
        staged: [{ source: '/Users/demo/Desktop/photo.png', name: 'photo.png' }],
        paths: ['/workspace/q3/notes.txt', '/workspace/.abu-attachments/photo.png'],
      });
    });

    it('copies every file when the task sends no folder of this computer', () => {
      expect(planCloudAttachments(['/Users/demo/reports/a.txt'], null)).toEqual({
        staged: [{ source: '/Users/demo/reports/a.txt', name: 'a.txt' }],
        paths: ['/workspace/.abu-attachments/a.txt'],
      });
    });

    it('treats a folder whose name only starts like the folder as outside it', () => {
      expect(planCloudAttachments(['/Users/demo/reports-old/a.txt'], '/Users/demo/reports').staged).toEqual([
        { source: '/Users/demo/reports-old/a.txt', name: 'a.txt' },
      ]);
    });

    it('numbers names that meet, whatever their case, and keeps the extension last', () => {
      const plan = planCloudAttachments(['/a/photo.png', '/b/Photo.png', '/c/photo.png', '/d/Makefile', '/e/Makefile'], null);
      expect(plan.staged.map((file) => file.name)).toEqual(['photo.png', 'Photo (2).png', 'photo (3).png', 'Makefile', 'Makefile (2)']);
      // A composed and a decomposed accent are one name on some computers too.
      const accents = planCloudAttachments(['/a/Café.png', '/b/CAFÉ.png'], null);
      expect(accents.staged.map((file) => file.name)).toEqual(['Café.png', 'CAFÉ (2).png']);
    });

    it('puts the copies of one task in a folder of their own when asked', () => {
      expect(planCloudAttachments(['/a/photo.png'], null, 'm1')).toEqual({
        staged: [{ source: '/a/photo.png', name: 'photo.png' }],
        paths: ['/workspace/.abu-attachments/m1/photo.png'],
      });
      expect(() => planCloudAttachments(['/a/photo.png'], null, '../m1')).toThrow('Invalid attachment group');
    });

    it('reads Windows paths and replaces the characters a message line cannot hold', () => {
      expect(planCloudAttachments(['C:\\Users\\demo\\Desktop\\a`b.png', 'C:\\Users\\demo\\work\\x.txt'], 'C:\\Users\\demo\\work')).toEqual({
        staged: [{ source: 'C:\\Users\\demo\\Desktop\\a`b.png', name: 'a_b.png' }],
        paths: ['/workspace/.abu-attachments/a_b.png', '/workspace/x.txt'],
      });
    });
  });

  it('adds one line per attachment after the words, and leaves a message without attachments as it is', () => {
    expect(messageWithAttachments('看看这张图', ['/workspace/.abu-attachments/photo.png'])).toBe('看看这张图\n\n[Attachment: `/workspace/.abu-attachments/photo.png`]');
    expect(messageWithAttachments('', ['/workspace/a.txt', '/workspace/b.txt'])).toBe('[Attachment: `/workspace/a.txt`]\n[Attachment: `/workspace/b.txt`]');
    expect(messageWithAttachments('只有文字', [])).toBe('只有文字');
  });

  it('gives the words back without the lines of the files that were added', () => {
    const paths = ['a.txt', 'b.txt'].map(name => `/workspace/.abu-attachments/m1/${name}`);
    for (const words of ['看看这张图', '第一行\n\n[Attachment: `/workspace/other.txt`]', '']) {
      expect(wordsOfMessage(messageWithAttachments(words, paths), ['a.txt', 'b.txt'])).toBe(words);
    }
    expect(wordsOfMessage('没有附件\n', [])).toBe('没有附件\n');
    // A line the person wrote about a file that is not of this message stays.
    const written = '看看\n\n[Attachment: `/workspace/.abu-attachments/m1/c.txt`]';
    expect(wordsOfMessage(written, ['a.txt'])).toBe(written);
  });

  it('knows the paths of the attachment folder', () => {
    expect(isCloudAttachmentPath('.abu-attachments')).toBe(true);
    expect(isCloudAttachmentPath('.abu-attachments/photo.png')).toBe(true);
    expect(isCloudAttachmentPath('.abu-attachments-old/photo.png')).toBe(false);
    expect(isCloudAttachmentPath('docs/.abu-attachments/photo.png')).toBe(false);
  });

  it.each(['', '.', '..', 'a/b', 'a\\b', 'a`b', 'a\nb', 'a\0b'])('refuses the attachment name %j', (name) => {
    expect(isAttachmentName(name)).toBe(false);
  });
});
