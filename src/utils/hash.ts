import { createHash } from 'crypto';

export function sha1(text: string | Buffer): string {
  return createHash('sha1').update(text).digest('hex');
}
