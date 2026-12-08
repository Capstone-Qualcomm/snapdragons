# Frontend

The operator dashboard is a React app built with Vite.

## Prerequisites

- Install Node.js **20.19 or newer in the 20.x line, or 22.12 or newer**. These are the versions supported by the Vite version in this project. npm is included with Node.js.
- Check your installation from a terminal:

  ```bash
  node --version
  npm --version
  ```

## Run locally

From the repository root:

```bash
cd frontend
npm install
npm run dev
```

Open the local URL printed by Vite (usually `http://localhost:5173/snapdragons/`). Leave the terminal running while you use the app. Press `Ctrl+C` to stop the development server.

Today uses local ranking immediately and asks the GCP model to rerank when source data changes. For GCP ranking locally, run `./scripts/start-cluster.sh` and configure `GCP_AI_ENDPOINT`, `GCP_AI_MODEL`, and `GCP_AI_KEY` in `backend/.env`. `GCP_AI_KEY` is the service account JSON encoded as base64; keep it out of Git. To rank with your own model instead, set `AI_ENDPOINT` and `AI_MODEL` (see `backend/cluster/README.md`). If the gateway or model is unavailable, Today keeps its local ranking.

When pulling changes from Git, run `npm install` again if `package.json` or `package-lock.json` changed.

## Build and share changes

Before submitting frontend changes, create a production build:

```bash
npm run build
```

Vite writes the deployable site to `frontend/dist/`. The `dist/` directory is generated and gitignored; commit and push the source files and lockfile, not `dist/`. Teammates can recreate the build with `npm install` and `npm run build`.

Merging into `main` is the deploy: orsat notices the new commit within a minute, builds the app and serves it at https://qualcomm.sanyamgarg.com/snapdragons/ (see `deploy/README.md`). Do not copy a generated `index.html` by hand; Vite builds it together with the required JavaScript and CSS assets.

## Other commands

```bash
npm test           # Run the page tests (Vitest)
npm run typecheck  # Check types
npm run lint       # Check the frontend source with ESLint
npm run preview    # Preview the production build locally (run build first)
```
