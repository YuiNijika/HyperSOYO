import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

const roots = ['packages', 'plugins'];
const offenders = [];

async function scan(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) await scan(full);
    else if (entry.isFile() && /\.(?:js|js\.map|d\.ts)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
      // Hand-authored .d.ts files are not used in src; only .ts sources belong here.
      offenders.push(full);
    }
  }
}

for (const root of roots) {
  let entries = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    continue;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await scan(join(root, entry.name, 'src'));
      if (entry.name === 'adapters' || entry.name === 'packages') {
        const nested = await readdir(join(root, entry.name), { withFileTypes: true }).catch(() => []);
        for (const child of nested) if (child.isDirectory()) await scan(join(root, entry.name, child.name, 'src'));
      }
    }
  }
}

if (offenders.length > 0) {
  console.error('Compiled JS artifacts found inside TypeScript src directories:\n' + offenders.join('\n'));
  process.exit(1);
}
