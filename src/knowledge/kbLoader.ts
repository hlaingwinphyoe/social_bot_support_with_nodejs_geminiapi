import { readFileSync, statSync } from 'node:fs';

export interface KbContext {
  authoritativeMarkdown: string;
  outOfScopeSections: string[];
  loadedAt: string;
  mtimeMs: number;
}

const OUT_OF_SCOPE_SECTION_IDS = new Set(['7', '8', '10']);
const SECTION_SPLIT_REGEX = /^(?=##\s+\d+\.)/m;
const SECTION_ID_REGEX = /^##\s+(\d+)\./;

/**
 * Loads the markdown Knowledge Base, separates v1-authoritative sections from
 * out-of-scope sections (7, 8, 10), and hot-reloads on file mtimeMs changes.
 */
export class KbLoader {
  private cached: KbContext | null = null;
  private lastMtimeMs: number | null = null;

  constructor(private readonly filePath: string) {}

  /**
   * Reads and parses the KB file from disk, updating the cached context.
   */
  load(): KbContext {
    const stat = statSync(this.filePath);
    const raw = readFileSync(this.filePath, 'utf8').replace(/\r\n/g, '\n');

    const authoritativeParts: string[] = [];
    const outOfScopeSections: string[] = [];

    for (const chunk of raw.split(SECTION_SPLIT_REGEX)) {
      if (!chunk) continue;
      const match = SECTION_ID_REGEX.exec(chunk);
      if (match && OUT_OF_SCOPE_SECTION_IDS.has(match[1])) {
        outOfScopeSections.push(match[1]);
      } else {
        authoritativeParts.push(chunk);
      }
    }

    const context: KbContext = {
      authoritativeMarkdown: authoritativeParts.join('').trimEnd(),
      outOfScopeSections,
      loadedAt: new Date().toISOString(),
      mtimeMs: stat.mtimeMs,
    };

    this.cached = context;
    this.lastMtimeMs = stat.mtimeMs;
    return context;
  }

  /**
   * Returns the current KB context, automatically reloading if the file mtime changed.
   */
  getContext(): KbContext {
    if (!this.cached) {
      return this.load();
    }
    const stat = statSync(this.filePath);
    if (stat.mtimeMs !== this.lastMtimeMs) {
      return this.load();
    }
    return this.cached;
  }

  /**
   * Returns true once the KB file has been successfully loaded at least once.
   */
  isLoaded(): boolean {
    return this.cached !== null;
  }
}
