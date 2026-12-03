/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  base: process.env.BASE_PATH ?? '/',
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'Tool Palestra',
        short_name: 'Palestra',
        lang: 'it',
        display: 'standalone',
        theme_color: '#2747d6',
        background_color: '#eef0f3',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
    }),
  ],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['fake-indexeddb/auto', '@testing-library/jest-dom/vitest', './src/testSetup.ts'],
    // Con la suite in parallelo su un PC lento i test di interfaccia superano i 5 s predefiniti.
    testTimeout: 20000,
  },
});
