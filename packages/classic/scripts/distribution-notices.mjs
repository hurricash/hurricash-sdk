import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const destination = resolve(process.argv[2]);
const directory = fileURLToPath(new URL('../third-party/', import.meta.url));
const archive = 'classic-upstream-sources.tar.gz';
const sum = createHash('sha256').update(await readFile(join(directory, archive))).digest('hex');
if ((await readFile(join(directory, 'SHA256SUMS'), 'utf8')).trim() !== sum + '  ' + archive)
  throw Error('Classic source archive checksum mismatch.');
await mkdir(destination, { recursive: true });
for (const file of [archive, 'SHA256SUMS', 'THIRD-PARTY-NOTICES.txt', 'sources.json'])
  await copyFile(join(directory, file), join(destination, file));
