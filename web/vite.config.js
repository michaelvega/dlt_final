import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The backend (`node src/index.js --serve`, port 8080) exposes runs/,
// runs-index.json, TAXONOMY.md and the /api/* handlers — we proxy data reads
// to it so the React app needs zero backend changes.
const DATA = 'http://localhost:8080';
const proxy = {
  '/runs': DATA,
  '/runs-index.json': DATA,
  '/TAXONOMY.md': DATA,
  '/monitor-state.json': DATA,
  '/api': DATA,
};

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy },
  preview: { proxy },
});
