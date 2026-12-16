import { FileVersion } from '../types/changed-file';

/** How a reviewed version is labelled in the list and in its diff title: the same colours as the ✓ / ↩ marks on files. */
export const VERSION_LOOK: Record<FileVersion['decision'], { icon: string; label: string; color: string }> = {
  accepted: { icon: 'check', label: 'Kept', color: 'testing.iconPassed' },
  rejected: { icon: 'discard', label: 'Undone', color: 'testing.iconFailed' },
};
