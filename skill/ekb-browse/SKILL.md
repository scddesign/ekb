---
name: ekb-browse
description: Open the read-only EKB browser, a local web page listing every entry in the global and project knowledge bases with search and category filters. Use when the user wants to see, look through or browse what is in EKB. Invoke with /ekb-browse; "/ekb-browse stop" stops it.
---

# EKB browser

`ekb browse` serves a read-only page at http://127.0.0.1:4777 (`--port <n>` for another port). It reads the
databases and never changes them.

**Start** (no argument): run `ekb browse` as a background command, since it runs until stopped. Wait for its line
`EKB browser (read-only): <url>`, then give the user that URL and say `/ekb-browse stop` stops it.
If it fails with `port 4777 is in use`, the browser is most likely already running: give the user
http://127.0.0.1:4777 and say so.

**Stop** (argument `stop`): stop the background command if you started it in this session. Otherwise stop whatever
listens on the port:
- PowerShell: `Get-NetTCPConnection -LocalPort 4777 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess }`
- macOS or Linux: `kill $(lsof -ti tcp:4777 -sTCP:LISTEN)`

Tell the user it is stopped. They can also stop a browser they started themselves with Ctrl+C in its terminal.
