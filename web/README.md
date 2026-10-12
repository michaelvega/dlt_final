# Retrodict Dashboard (React)

Vite + React frontend for the retrodict-browser run dashboard, master run list,
and live monitor view. Reuses the existing design and reads the same static data
files — no backend/algorithm changes.

## Run

```bash
# 1. Start the data server (existing, serves runs/, runs-index.json, TAXONOMY.md)
cd .. && node src/index.js --serve

# 2. Start the React dev server (proxies data reads to :8080)
cd web && npm install && npm run dev
```

Open http://localhost:5173.

- `/` — master run list (click a run to open its dashboard)
- `/monitor` — live monitor stats (requires `node monitor.js "task"` running)
- `/run/:dir` — individual run dashboard

## Production build

```bash
npm run build      # emits dist/
npm run preview    # serves dist/ + proxies data to :8080
```
