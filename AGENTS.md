# Rules for agents working on Prok

## Commit and push after every change

The owner wants each change on GitHub. After a change passes `npm run check` and `npm test`:

1. Commit it (in omp, with the eval `commit` namespace).
2. `git push prok HEAD:main`

If a change makes the same song and seed produce different charts (beat detection or translation), bump
`CHART_VERSION` in `src/core/convert.ts`, so shared seeds are refused instead of quietly building something else.

Never push a failing state. The work happens on the local branch `prokjs/gitaroo`; the public branch is `main` of
`https://github.com/prokjs/prok`.

## The repository is public

- Never commit music, videos, beatmaps, `.prok` packages, game rips or ISO files, secrets, or personal file paths.
- Commits use the `prokjs` GitHub no-reply identity, set for this worktree only. Do not change it.
- Do not add a YouTube or other media downloader. It was removed on purpose for copyright reasons.
- Keep the fan-project disclaimer and the Legal section of `README.md`.
- Ship no assets taken from other games.
