import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
export default defineConfig({
  root: 'web',
  // Avoid scrolling hundreds of asset names past the installer steps. Retain all diagnostics.
  logLevel: process.env.MYBOT_INSTALL_REBUILD === '1' ? 'warn' : 'info',
  plugins: [react()],
  server: {
    fs: {
      allow: [path.resolve('web'), path.resolve('shared'), path.resolve('node_modules')],
      deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.agent-desk/**', '**/auth.json', '**/*.sqlite*'],
    },
    watch: { ignored: ['**/.agent-desk/**'] },
  },
  build: { outDir: '../dist/web', emptyOutDir: true },
});
