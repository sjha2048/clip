<p align="center">
  <a href="https://useclip.straystream.com"><img src="docs/assets/banner.png" alt="Clip: your coding agent, on the page you're looking at. The Clip window reviewing a pull request." /></a>
</p>

<p align="center">
  <strong>Your coding agent, on the page you're looking at.</strong>
  <strong><a href="https://useclip.straystream.com">useclip.straystream.com</a></strong>
</p>

<p align="center">
  <a href="https://github.com/sjha2048/clip/releases"><img src="https://img.shields.io/github/v/release/sjha2048/clip?style=flat&colorA=222222&colorB=CB3837" alt="Release" /></a>
  <a href="https://github.com/sjha2048/clip/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/sjha2048/clip/ci.yml?branch=main&style=flat&colorA=222222" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/sjha2048/clip?style=flat&colorA=222222&colorB=58A6FF" alt="License" /></a>
  <img src="https://img.shields.io/badge/macOS-14%2B-555555?style=flat&colorA=222222&logo=apple&logoColor=white" alt="macOS 14+" />
</p>

Press **⌥Space** on a pull request, Jira ticket, Notion doc, Slack thread or any page, and ask. Hide the window while the agent works. The session stays with the page.

## Install

Apple Silicon, macOS 14 or later, with [`omp`](https://omp.sh) installed and logged in:

```sh
curl -fsSL https://useclip.straystream.com/install.sh | bash
```

Run it again to update.

> [!IMPORTANT]
> Page content goes to the model provider set up in your agent. In the Mac app, commands run without asking; Clip asks before [risky ones](docs/guide.md#approvals), but it is not a sandbox.

## Chrome side panel

Optional. It lets Clip read page text and your selection on sites you allow, and runs `omp`, `pi` or `opencode` in a terminal beside the page. [Set it up](docs/guide.md#chrome-side-panel).

## Docs

- [Guide](docs/guide.md): shortcuts, approvals, privacy, configuration, troubleshooting
- [Contributing](CONTRIBUTING.md): development and releases
- [Design decisions](docs/adr/)

## License

[MIT](LICENSE)
