# Releasing

```bash
npm test                     # unit + boundary tests
npm run test:tui             # real Pi TUI probe, both tui modes

npm version patch|minor|major   # bumps package.json and tags
git push --follow-tags
gh release create v$(node -p "require('./package.json').version") --notes-from-tag

npm publish --access public     # requires `npm login` once
```

Notes:

- `keywords: ["pi-package"]` is what puts the package on the Pi gallery (pi.dev/packages); it needs no submission.
- Pi shows "Extension Updates" after an upgrade when `CHANGELOG.md` has a `## [x.y.z]` heading matching the new version.
- Keep `assets/` out of the published tarball; the README links to `raw.githubusercontent.com` so npm and the gallery render the demo.
