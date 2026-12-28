import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { KbLoader } from '../src/knowledge/kbLoader.js';

describe('KbLoader', () => {
  it('loads authoritative DFS/General sections, flags out-of-scope sections, and hot-reloads on mtime change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-'));
    try {
      const kbPath = join(dir, 'kb.md');
      writeFileSync(
        kbPath,
        '# Header\n## 6. နေ့စဉ်ခန့်မှန်းပြိုင်ပွဲ (DFS)\n500 / 300 / 200\n## 7. အပတ်စဉ်ပြိုင်ပွဲ\nEPL\n## 10. BXB\nBXB rule',
      );

      const loader = new KbLoader(kbPath);
      expect(loader.isLoaded()).toBe(false);

      const ctx1 = loader.getContext();
      expect(loader.isLoaded()).toBe(true);
      expect(ctx1.authoritativeMarkdown).toContain('500 / 300 / 200');
      expect(ctx1.authoritativeMarkdown).not.toContain('## 7.');
      expect(ctx1.outOfScopeSections).toEqual(['7', '10']);

      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(
        kbPath,
        '# Header\n## 6. နေ့စဉ်ခန့်မှန်းပြိုင်ပွဲ (DFS)\nUpdated 550\n## 8. FantaXI\nSoon',
      );
      const ctx2 = loader.getContext();
      expect(ctx2.authoritativeMarkdown).toContain('Updated 550');
      expect(ctx2.outOfScopeSections).toEqual(['8']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses the real bff-bot-knowledge-base-v1.0.md cleanly', () => {
    const realKbPath = resolve(import.meta.dirname, '../kb/bff-bot-knowledge-base-v1.0.md');
    const loader = new KbLoader(realKbPath);
    const ctx = loader.load();

    expect(loader.isLoaded()).toBe(true);
    expect(ctx.outOfScopeSections).toEqual(['7', '8', '10']);
    expect(ctx.authoritativeMarkdown).toContain('## 1.');
    expect(ctx.authoritativeMarkdown).toContain('## 6.');
    expect(ctx.authoritativeMarkdown).toContain('## 9.');
    expect(ctx.authoritativeMarkdown).toContain('550');
    expect(ctx.authoritativeMarkdown).toContain('## 11.');
    expect(ctx.authoritativeMarkdown).toContain('## 12.');
    expect(ctx.authoritativeMarkdown).not.toContain('## 7.');
    expect(ctx.authoritativeMarkdown).not.toContain('## 8.');
    expect(ctx.authoritativeMarkdown).not.toContain('## 10.');
  });

  it('throws when the KB file does not exist', () => {
    const loader = new KbLoader('/nonexistent/path/to/kb.md');
    expect(() => loader.getContext()).toThrow();
    expect(loader.isLoaded()).toBe(false);
  });
});
