import { glob } from 'glob';
import { defineConfig } from 'tsup';

// Oclif discovers commands by path. Test modules must never be command entries.
const files = glob.sync(['src/{commands,lib,hooks}/**/*.ts', 'src/base-command.ts'], {
  ignore: ['**/*.test.ts', '**/*.spec.ts', '**/*.d.ts', '**/__tests__/**'],
});

// Create entry points
const entries = Object.fromEntries(
  files.map((file) => {
    const portablePath = file.replaceAll('\\', '/');
    return [portablePath.replace(/^src\//, '').replace(/\.ts$/, ''), file];
  })
);

export default defineConfig({
  entry: entries,
  format: ['esm'],
  dts: false,
  clean: true,
  splitting: false,
  outDir: 'dist',
  external: [
    /^@disco\/core/,
    /^@disco\/daemon/,
    /^@disco-live\/client/,
    // Keep the optional platform package on Node's normal resolution path.
    // Bundling this CommonJS loader prevents its dynamic require from finding
    // the prebuilt package installed alongside disco-live.
    /^@lydell\/node-pty/,
  ],
});
