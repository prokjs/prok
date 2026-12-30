import { build } from 'esbuild';
import { copyFile, cp, mkdir, rm } from 'node:fs/promises';

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });

const common = { bundle: true, sourcemap: true, logLevel: 'warning', target: 'es2023' };
const node = { ...common, platform: 'node', format: 'cjs', external: ['electron', 'ffmpeg-static'] };

await Promise.all([
  build({ ...node, entryPoints: ['src/main/main.ts'], outfile: 'dist/main.cjs' }),
  build({ ...node, entryPoints: ['src/main/preload.ts'], outfile: 'dist/preload.cjs' }),
  build({ ...common, entryPoints: ['src/renderer/app.ts'], outfile: 'dist/app.js', platform: 'browser', format: 'iife' }),
  copyFile('src/renderer/index.html', 'dist/index.html'),
  copyFile('src/renderer/style.css', 'dist/style.css'),
  cp('assets', 'dist/assets', { recursive: true, filter: (path) => !path.endsWith('.md') }),
]);
