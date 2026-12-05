import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as viteBuild, defineConfig, type Plugin } from 'vite';

const rootDir = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(rootDir, 'dist');

/**
 * Plugin Vite dành riêng cho Chrome Extension Manifest V3:
 * 1. Copy manifest.json vào thư mục dist/
 * 2. Build riêng content.ts thành 1 file IIFE độc lập (dist/content.js)
 *    để không chứa câu lệnh `import` ngoài module (tránh lỗi MV3 content_scripts).
 */
function chromeExtensionMv3Plugin(): Plugin {
  return {
    name: 'chrome-extension-mv3-bundler',
    apply: 'build',
    async closeBundle() {
      if (!existsSync(distDir)) {
        mkdirSync(distDir, { recursive: true });
      }

      copyFileSync(
        resolve(rootDir, 'manifest.json'),
        resolve(distDir, 'manifest.json'),
      );

      await viteBuild({
        configFile: false,
        root: rootDir,
        publicDir: false,
        logLevel: 'warn',
        build: {
          outDir: distDir,
          emptyOutDir: false,
          sourcemap: false,
          minify: 'esbuild',
          lib: {
            entry: resolve(rootDir, 'src/content/content.ts'),
            name: 'ChatworkBulkDeleterContent',
            formats: ['iife'],
            fileName: () => 'content.js',
          },
          rollupOptions: {
            output: {
              extend: true,
              inlineDynamicImports: true,
            },
          },
        },
      });
    },
  };
}

export default defineConfig({
  base: './',
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    rollupOptions: {
      input: {
        popup: resolve(rootDir, 'popup.html'),
        background: resolve(rootDir, 'src/background/background.ts'),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === 'background') {
            return 'background.js';
          }
          return 'assets/[name]-[hash].js';
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
  plugins: [chromeExtensionMv3Plugin()],
});
