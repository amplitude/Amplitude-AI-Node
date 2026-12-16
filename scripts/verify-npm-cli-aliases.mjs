import { readFile } from 'node:fs/promises';

const expectedMaintainer = 'sdk.dev';
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const failures = await Promise.all(Object.keys(manifest.bin).sort().map(async (name) => {
  try {
    const url = new URL(encodeURIComponent(name), 'https://registry.npmjs.org/');
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return `${name}: npm registry returned HTTP ${response.status}`;

    const { maintainers } = await response.json();
    if (
      !Array.isArray(maintainers) || maintainers.length === 0 ||
      maintainers.some((maintainer) => maintainer?.name !== expectedMaintainer)
    ) {
      return `${name}: expected npm maintainer ${expectedMaintainer}`;
    }
    return null;
  } catch (error) {
    return `${name}: npm registry check failed (${error.message})`;
  }
}));

for (const failure of failures) {
  if (failure) console.error(failure);
}
if (failures.some(Boolean)) process.exitCode = 1;
else console.log('All npm CLI aliases are registered to the expected maintainer.');
