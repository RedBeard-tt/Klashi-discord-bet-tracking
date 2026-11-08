# Agent notes

## Landing changes

Push finished work straight to `main`. Do not open a pull request, and do not leave the change on a side branch for review. If the work is already on another branch, merge that branch into `main` and push `main`.

`main` is the branch Railway deploys. A commit subject that starts with `feat:` posts one announcement embed on the first boot of that deploy. Use `feat:` only when the change should be announced. Any other subject restarts the service and posts nothing.
