# Apple Instance

A zero-backend control panel for launching a short-lived macOS GitHub Actions
runner, connecting to its VNC desktop with noVNC, and retaining the selected
workspace between runs.

## Run the panel

Serve the repository as static files, for example:

```sh
python3 -m http.server 8080
```

Open `http://localhost:8080`. The application makes GitHub REST calls directly
from the browser; no web service is required. A GitHub Pages deployment also
works.

## GitHub configuration

1. Use the Admin Panel to set the owner, repository, workflow file, source ref,
   state branch, state folder, and local runner workspace.
2. Create a fine-grained PAT that can read and write **Actions** and repository
   **Contents**. Click **Save in Memory**. The token is used only by the current
   page and is deliberately absent from persistent storage. Reloading the page
   or using **Forget PAT** discards it.
3. Optionally set the `APPLEINSTANCE_VNC_PASSWORD` Actions secret to a value of
   no more than eight characters. The workflow enables macOS legacy VNC with
   this password and starts a temporary Cloudflare quick tunnel. Enter the same
   password in the viewer; it remains in page memory only.

**Start macOS Runner** dispatches
`.github/workflows/macos-session.yml`. The workflow restores
`session-workspace` (or the configured relative runner folder), runs for 5–10
minutes, and saves on a checkpoint, stop signal, normal exit, or `always()`
cleanup step. The runner snapshot excludes caches, Git metadata, common
credential/key names, and files over 20 MB.

## Persistence

Select branch, artifact, or both persistence modes. Branch mode stores a
sanitized workspace, manifest, and control file under the configured state
branch/folder. Artifact mode uploads the same sanitized snapshot as a
seven-day Actions artifact and keeps only lightweight control/manifest
metadata on the state branch so the browser can signal an active run.

**Save State Now** writes a checkpoint signal to the state branch. **Stop &
Save Session** writes a stop signal and waits for the mandatory save before
requesting cancellation as a fallback. **Saved States** combines recent branch
commits and workflow artifacts.

> Never put secrets or source credentials in the session workspace. The file
> filters are a safety measure, not a substitute for keeping sensitive material
> out of the runner.
