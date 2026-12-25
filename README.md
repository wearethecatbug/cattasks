# CatTasks

CatTasks is a browser workspace for practicing JavaScript. Browse the task catalogue, edit a solution, run examples and inspect test results. Drafts are stored in the current browser profile.

## Local development

Use Node.js 24 and pnpm 9.15.9, matching CI. Run these commands from the repository root with Corepack available.

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
corepack pnpm dev
```

Open [localhost:3000](http://localhost:3000). To choose another port, run `corepack pnpm dev --port 3100`. Different ports use distinct browser storage.

## Production preview

```sh
corepack pnpm build
corepack pnpm start --hostname 127.0.0.1 --port 3100
```

## Verification

```sh
corepack pnpm lint --no-cache
corepack pnpm lint --no-cache --file tests/shelf-composition-browser-contract.cjs
```

The [CI workflow](.github/workflows/cattasks-ci.yml) installs Playwright separately and runs the selected browser tests against a production build in Chrome. It sets `CATTASKS_BASE_URL` to the local server and `PLAYWRIGHT_MODULE` to the installed Playwright package. The test command and required counts are in the workflow.
