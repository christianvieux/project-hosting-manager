# Run the portfolio locally

From the PHM repository root, use Node.js 24 and a running Docker daemon.
The launcher uses the pinned images installed in Docker. All published ports bind to
`127.0.0.1`. Production credentials and AWS access are unnecessary.

| App | Browser URL | Start | Stop |
| --- | --- | --- | --- |
| Recipe | [4311/app](http://127.0.0.1:4311/app) | `npm run phm -- start recipe-app` | `npm run phm -- stop recipe-app` |
| Famous Quotes | [4312/app](http://127.0.0.1:4312/app) | `npm run phm -- start famous-quotes` | `npm run phm -- stop famous-quotes` |
| Chapterlist | [4313/app](http://127.0.0.1:4313/app) | `npm run phm -- start chapterlist` | `npm run phm -- stop chapterlist` |
| File Sharing | [4314/app](http://127.0.0.1:4314/app) | `npm run phm -- start file-sharing` | `npm run phm -- stop file-sharing` |

Use `npm run phm -- status <app>` to check readiness and
`npm run phm -- logs <app>` for recent logs. Use the exact browser hostname shown
above so the application origin checks match.

- Recipe starts with a fresh MongoDB database. Use Signup to create a
  local account, then try recipes, likes, and comments.
- Famous Quotes starts with a separate MongoDB database. Register and log
  in, use Add Quote, then edit your entry under Quotes.
- Chapterlist seeds two sample books. Create an account and sign in, open
  a book's details, set reading progress, and try a review and the bookshelf.
- File Sharing accepts a nonempty file up to 100 MiB. Upload a file, copy the
  generated code, and enter it on the Download screen. Codes are valid for
  60 minutes. Filenames may contain letters, digits, spaces, periods,
  hyphens, and underscores. Use disposable files only. The local store holds up to 100
  entries. Expired entries remain on disk until the local store is cleared.

Stopping stops the app and its associated MongoDB container, where
applicable. Docker retains the two named MongoDB volumes. PHM retains
Chapterlist's SQLite database and File Sharing's disk data under
`workspace/state/portfolio/` so you can continue after restarting.

## Runtime configuration

The local launcher supplies these settings automatically. Keep production
secrets in protected runtime files or the approved secret store. Keep
these files outside Git and mount only what each application needs.

| App | Runtime settings |
| --- | --- |
| Recipe | `/run/phm/recipe.json` has `publicOrigin`, `mongoUri`, and `sessionSecret` (64 lowercase hex characters). |
| Famous Quotes | `PHM_QUOTES_CONFIG` selects a JSON file with `publicOrigin`, `mongoUri`, and `sessionSecret`. The default mount is `/run/phm/quotes.json`. |
| Chapterlist | `PHM_CHAPTERLIST_CONFIG` selects a JSON file with `origin`, `secretKey`, `databasePath`, and `frontendPath`. |
| File Sharing | `PHM_FILE_SHARING_ORIGIN` is the exact loopback origin. `PHM_FILE_SHARING_STORAGE` is the writable data directory. `ASPNETCORE_HTTP_PORTS` defaults to `8080` in the image. |

Use `npm run phm -- build <app>` when the pinned image is missing. Review
the resulting digest before updating and approving the contract.
Builds use pinned source commits, reviewed file manifests, dependency locks,
and pinned base images. See the [public release checklist](public-release-checklist.md)
for the exact external approvals and deployment sequence.
