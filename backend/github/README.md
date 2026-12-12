# GitHub source setup

The GitHub backend connects one signed-in GitHub user to Today. It reads that user's assigned open issues and pull requests, and lets you post comments on them from Today. It does not use webhooks.

## Create the GitHub App

1. In GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App** (or create it under the organization that should own the app).
2. Give it a recognizable name, such as `SnapDragons Capstone`, and set a homepage URL such as `http://localhost:5173` for local development.
3. Under **Identifying and authorizing users**, add this Redirect URI exactly:

   `http://localhost:3004/auth/github/callback`

   Leave wildcard matching off. Enable expiring user authorization tokens so GitHub provides refresh tokens. The app uses the web authorization flow started from the app's Connect GitHub button; device flow and post-install setup are not needed.
4. Grant read access to **Issues** and **Pull requests**, and write access to **Issues** so the app can post comments on issues and pull requests. No webhook URL or event subscriptions are required.
5. Create the app, copy its Client ID, and generate a Client Secret. Keep the secret private. When GitHub asks where to install the app, install it on the account/repositories whose work you want to retrieve.

## Configure the local project

Copy `backend/.env.example` to `backend/.env` if needed. Set these values in `backend/.env`:

```env
GITHUB_PORT=3004
GITHUB_CLIENT_ID=your-client-id
GITHUB_CLIENT_SECRET=your-client-secret
GITHUB_REDIRECT_URI=http://localhost:3004/auth/github/callback
```

Never put real credentials in `.env.example`, frontend code, or a commit. The local GitHub service binds to `127.0.0.1` and accepts connection-changing requests only from the configured frontend origin.

Start the project using `scripts/start-dev.sh`, open the frontend, and choose **Connect GitHub** on the Connections page. After authorizing the app, assigned open issues and pull requests appear in Today. Use **Comment** on a row to write and post a comment, or **Refresh** to load the list again. If you change the GitHub App's permissions, approve the updated permissions when prompted on the next GitHub authorization.

Besides the list and the comment Today uses, the Assistant's agent calls these routes. A read works on any public repository and on those the app is installed on; a change works only where the app is installed and allowed to make it.

| Method | Route | Action |
| --- | --- | --- |
| GET | `/api/github/search?q=` | Search issues and pull requests across GitHub, in GitHub's search syntax |
| GET | `/api/github/api?path=` | One path in GitHub's REST API, read with a GET, returned as `answer` (an agent's last-resort read; the path is checked first, and only JSON up to 1 MB is passed on) |
| GET | `/api/github/repositories` | The repositories the app is installed on, and the user's login |
| GET | `/api/github/repos/{owner}/{repo}/issues/{number}` | One issue or pull request with its comments |
| POST | `/api/github/repos/{owner}/{repo}/issues` | Create an issue: `title`, and optional `body`, `labels` and `assignees` |
| POST | `/api/github/repos/{owner}/{repo}/issues/{number}` | Change an issue or pull request: any of `state`, `title`, `body`, `labels` and `assignees` |

## Verify the GitHub backend

From `backend/github`, run:

```sh
npm test
npm run typecheck
```
