# Contributing

## Development

```sh
bun install
bun run typecheck
bun run test
bun run test:mac               # Mac app tests, no microphone or permissions needed
bun run dev                    # dev app + dev daemon, watching for rebuilds/restarts
bash packages/macos/build.sh   # development app in packages/macos/.build/Clip.app
bash packages/macos/build.sh --dev  # dev app in packages/macos/.build/dev/Clip.app
bun run package:mac            # disk image, extension zip and checksums in release-assets/
bun run release <patch|minor|major>  # cut and publish a release
bun run release:mac            # rebuild and re-upload the disk image for the current version
bun run deploy:site            # publish docs/, including install.sh, to useclip.straystream.com
```

`bun run dev` builds the dev app and watches the checkout. It looks and behaves like Clip, keeps its own state in `~/.clip-dev`, and runs the daemon from this checkout without installing anything to Applications. If the release Clip is running, it quits only the app process so ⌥Space is free, and reopens it when you exit. Edits to the Swift app, `Info.plist` or `build.sh` rebuild and relaunch on success; daemon and shared-source changes restart the dev daemon when no session is running, or stay pending until you press `r`. Press `q` or Ctrl-C to stop. Only one `bun run dev` can run at a time.

`package:mac` signs ad hoc unless `CODESIGN_IDENTITY` (and `NOTARY_PROFILE`, for notarization) is set. It publishes nothing.

Releases are cut from an Apple Silicon Mac with `gh` logged in. `release` builds the disk image on your machine before pushing the version tag, then uploads it to the GitHub release; GitHub Actions adds the extension zips. `release:mac` rebuilds the disk image and uploads it again for the current version's tag, for example after a failed upload.

`release` also deploys the site at the end, which needs a Cloudflare login (`bunx wrangler login`). Pushing does not deploy it, so run `deploy:site` after changing `docs/` between releases.

## Roadmap

- **Notion author loop:** draft and approve Notion suggested edits and comment replies directly from the approval bar.
- **CI failure loop:** jump straight from a failing GitHub Actions check into a local fix.

Design decisions and architecture notes live in [docs/adr/](docs/adr/).
