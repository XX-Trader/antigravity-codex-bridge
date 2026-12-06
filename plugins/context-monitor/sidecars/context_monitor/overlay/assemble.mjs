import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const OVERLAY_PART_FILES = Object.freeze([
  'prelude.js',
  'styles.js',
  'composer.js',
  'chart.js',
  'ui.js',
  'lifecycle.js'
]);

export function loadOverlayBundleSource() {
  const body = OVERLAY_PART_FILES
    .map(name => readFileSync(join(__dirname, name), 'utf8'))
    .join('\n');
  return `(() => {\n  if (typeof window === 'undefined' || typeof document === 'undefined') return;\n${body}\n})();\n`;
}
