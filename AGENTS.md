# Agent rules

- Commit and push to `dev` only. Never push to `main` (no `git push origin <sha>:main`, no merge or cherry-pick onto
  `main`) unless the user asks for that specific change in that request. `main` is the release channel: every push
  there is offered to installed apps as an update.
- A user's earlier request to release something does not carry over to later work.
