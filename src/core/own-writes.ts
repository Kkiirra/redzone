import { hashText } from '../utils/file-utils';

/** Remembers what the extension just wrote to a file (a Reject), so it isn't mistaken for someone else's edit. */
export class OwnWrites {
  private readonly hashes = new Map<string, string>();

  remember(rel: string, text: string): void {
    this.hashes.set(rel, hashText(text));
  }

  isOwn(rel: string, contentHash: string | undefined): boolean {
    return contentHash !== undefined && this.hashes.get(rel) === contentHash;
  }

  /** Forget the write once the file has other content or is gone. */
  settle(rel: string, currentHash: string | undefined): void {
    const own = this.hashes.get(rel);
    if (own !== undefined && currentHash !== own) this.hashes.delete(rel);
  }
}
