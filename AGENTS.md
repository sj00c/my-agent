# Agent rules

- Commit and push to `dev` only. Never push to `main` (no `git push origin <sha>:main`, no merge or cherry-pick onto
  `main`) unless the user asks for that specific change in that request. `main` is the release channel: every push
  there is offered to installed apps as an update.
- A user's earlier request to release something does not carry over to later work.
- Commits in this repository are SSH-signed (repo-local git config: `gpg.format ssh`, `commit.gpgsign true`, key
  `~/.ssh/my-bot-release_ed25519`). Installed apps refuse to update to an unsigned main tip or one signed by a key not in
  the installed `.github/allowed_signers`. Never commit with `--no-gpg-sign` or `-c commit.gpgsign=false`.
