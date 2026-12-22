import { symlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

// Windows may deny file symlinks. A real junction still exercises lstat,
// readlink, containment and traversal on an unprivileged NTFS volume.
// Never use this in production: junctions store absolute directory targets.
export async function linkFixture(target: string, path: string, directory = target) {
  try {
    await symlink(target, path);
    return 'file';
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') {
      throw error;
    }
    await symlink(resolve(dirname(path), directory), path, 'junction');
    return 'junction';
  }
}
