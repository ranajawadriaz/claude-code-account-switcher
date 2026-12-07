# ccswitch: Claude Code account switcher

[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Node.js 18+](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)
![Windows | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078D6)
![No dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)
![Claude Code 2.1](https://img.shields.io/badge/Claude%20Code-2.1.x-D97757)

**Automatic account switching for Claude Code.** When the Claude account you are using reaches 95% of
its 5-hour limit, ccswitch moves Claude Code to your account with the most quota left. You don't
click "Switch account" and you don't sign in through the browser again. It works in the VS Code
extension and the CLI, including chats that are already open.

- Hooks inside Claude Code do the checking, so there is no background program to start each day.
- Each account is signed in once and never revoked.
- `ccswitch off` / `ccswitch on` stop and resume it at any time.

## Requirements

- **Windows or Linux.** On macOS, Claude Code keeps its sign-in in the Keychain, which ccswitch doesn't
  support.
- **Node.js 18 or newer.** Check with `node --version`; get it from [nodejs.org](https://nodejs.org).
- **Claude Code 2.1.x**, as the VS Code extension or the CLI.
- **Two or more Claude subscription accounts**, such as Pro or Team.

## Quick start

1. **Put the folder somewhere permanent**, for example `C:\tools\ccswitch`. Open a terminal in it. In
   VS Code that is Terminal > New Terminal, then `cd C:\tools\ccswitch`.

2. **Sign in to Claude Code normally once** (any of your accounts), then save that account:
   ```
   node ccswitch.js add --label main
   ```

3. **Add every other account.** A browser opens once per account; sign in with that account:
   ```
   node ccswitch.js login --email second@gmail.com --label acc2
   node ccswitch.js login --email third@gmail.com --label acc3
   ```
   The email only fills in the sign-in page. The label is any short name you like, without spaces.
   If the browser signs you in as the wrong account, open the link the terminal prints in a private
   (incognito) window.

4. **Turn it on**, then reload VS Code (Ctrl+Shift+P > "Developer: Reload Window"):
   ```
   node ccswitch.js install
   ```

5. **Check that every account is there:**
   ```
   node ccswitch.js status
   ```

> [!IMPORTANT]
> From now on, don't use the extension's **Sign out** or **Switch account**. They cancel the sign-in of
> the account you leave, which is why switching used to need the browser every time. To switch by
> hand, use `node ccswitch.js switch <name>`.

**Shorter commands (optional).** Inside the folder, PowerShell also accepts `.\ccswitch status`. To type
`ccswitch status` from any folder, add the folder to your PATH once and restart VS Code:
```powershell
$p = [Environment]::GetEnvironmentVariable('Path','User'); [Environment]::SetEnvironmentVariable('Path', "$p;C:\tools\ccswitch", 'User')
```

## Daily use

There's nothing to start. ccswitch checks at three moments:
- when you send a message;
- while Claude works through a task;
- right away if a reply stops at the limit.

When it switches, Claude Code shows a line like:

```
ccswitch: switched Claude account "main" (5h 96%) -> "acc2" (5h 3%)
```

If a reply stopped at the limit, just send **continue**.

| Command | What it does |
|---|---|
| `status` | Every account's 5-hour and 7-day usage, reset times, and when its sign-in ends |
| `off` / `on` | Stops or resumes automatic switching. While off, the current account is used until its limit. |
| `switch <name or number>` | Switches now |
| `check --dry-run` | Shows what it would do right now, without doing it |
| `login --email <address>` | Adds an account, or renews one whose sign-in ends soon (you get a message 3 days before) |
| `rename <name> <new-name>` | Renames an account |
| `remove <name>` | Forgets an account |
| `install` / `uninstall` | Adds or removes the Claude Code hooks |

Each of these goes after `node ccswitch.js`, for example `node ccswitch.js status`.

**Settings** are in `%USERPROFILE%\.ccswitch\config.json` (`~/.ccswitch/config.json` on Linux):

| Setting | Default | Meaning |
|---|---|---|
| `threshold` | 95 | 5-hour usage % at which it switches |
| `minGain` | 5 | Only switch to an account at least this many points below the threshold |
| `weeklyMax` | 99 | Skip accounts whose 7-day usage is at or above this % |
| `refreshMinutes` | 5 | While you work, how often Claude Code re-reads your usage (0 = never) |

## How it works

- **Saved sign-ins:** each account's sign-in is kept in `~/.ccswitch/accounts.json`. It is plain text,
  like Claude Code's own `~/.claude/.credentials.json`, so keep that folder private.
- **Usage figures come from Claude Code itself.** While you work, ccswitch starts Claude Code's own
  `/usage` command hidden in the background every 5 minutes (`claude -p "/usage"`). That command
  doesn't ask the model and uses no quota. Between refreshes, ccswitch estimates from how fast usage
  has been rising.
- **Choosing an account:** ccswitch compares all the other accounts at once and picks the one with the
  lowest 5-hour usage. It skips accounts near a limit or whose sign-in has ended. A new account counts
  as unused, and a window counts as 0% once its reset time has passed. If every account is near its
  limit, it stays put and tells you which one resets first.
- **A switch** writes the chosen account's sign-in into `~/.claude/.credentials.json` and its profile
  into `~/.claude.json`. Claude Code picks the change up on its own and refreshes expired tokens as
  usual.
- **No direct requests:** ccswitch never contacts Anthropic and never uses the tokens itself. It moves
  Claude Code's files and starts Claude Code's own commands (`auth login`, `/usage`).

## Limits

- Usage figures can be up to 5 minutes old, so a very heavy task can still hit 100% first. The reply then
  stops, ccswitch switches at once, and you send "continue". If this happens often, set `threshold`
  to 90.
- Usage on claude.ai for an account not in use is seen only once Claude Code uses that account again.
- Switching in the middle of a conversation re-sends it to the new account without the prompt cache,
  which uses a little more of that account's quota.
- A saved sign-in ends about 4 weeks after it was made; that limit is Claude Code's. Renew it with
  `login`.
- ccswitch relies on how Claude Code 2.1.x stores its sign-in. A Claude Code update could change that.

## Troubleshooting

| Problem | Fix |
|---|---|
| `ccswitch` is "not recognized" in PowerShell | Use `node ccswitch.js ...` or `.\ccswitch ...` inside the folder, or add the folder to PATH (see above) |
| No switch happens | Run `node ccswitch.js status`: is automatic switching ON? Did you reload VS Code after `install`? |
| An account says "sign it in again" | `node ccswitch.js login --email <that account>` |
| Something looks wrong | Read the log at `~/.ccswitch/ccswitch.log` |

## Undo

- `node ccswitch.js uninstall` removes the hooks. A backup of your settings file stays as
  `settings.json.ccswitch-backup`.
- Copies of Claude Code's `.credentials.json` and `.claude.json` from before the first switch are in
  `~/.ccswitch/backup/original/`.
- Deleting the `~/.ccswitch` folder forgets every saved sign-in.

## License

[MIT](LICENSE)

## Disclaimer

ccswitch is not affiliated with Anthropic. Using it is up to you under Anthropic's
[terms for Claude Code](https://code.claude.com/docs/en/legal-and-compliance).
