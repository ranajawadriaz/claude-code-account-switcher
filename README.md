# ccswitch: automatic Claude Code account switcher

[![npm](https://img.shields.io/npm/v/claude-code-auto-switcher?color=cb3837&logo=npm)](https://www.npmjs.com/package/claude-code-auto-switcher)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Node.js 18+](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)
![Windows | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078D6)
![No dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)
![Claude Code 2.1](https://img.shields.io/badge/Claude%20Code-2.1.x-D97757)

**Automatic account switching for Claude Code.** When the Claude account you are using reaches 90% of
its 5-hour usage limit, ccswitch moves Claude Code to your account with the most quota left. When usage
is climbing fast, it switches a little earlier. You don't click "Switch account" and you don't sign in
through the browser again. It works in the VS Code extension and the CLI, including chats that are
already open. **[Website](https://ranajawadriaz.github.io/claude-code-account-switcher/)**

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

1. **Install** (in any terminal; in VS Code use Terminal > New Terminal):
   ```
   npm install -g claude-code-auto-switcher
   ```

2. **Sign in to Claude Code normally once** (any of your accounts), then save that account:
   ```
   ccswitch add --label main
   ```

3. **Add every other account.** A browser opens once per account; sign in with that account:
   ```
   ccswitch login --email second@gmail.com --label acc2
   ccswitch login --email third@gmail.com --label acc3
   ```
   The email only fills in the sign-in page. The label is any short name you like, without spaces.
   If the browser signs you in as the wrong account, open the link the terminal prints in a private
   (incognito) window.

4. **Turn it on**, then reload VS Code (Ctrl+Shift+P > "Developer: Reload Window"):
   ```
   ccswitch install
   ```

5. **Check that every account is there:**
   ```
   ccswitch status
   ```

> [!IMPORTANT]
> From now on, don't use the extension's **Sign out** or **Switch account**. They cancel the sign-in of
> the account you leave, which is why switching used to need the browser every time. To switch by
> hand, use `ccswitch switch <name>`.

**Without npm.** Download this repository to a permanent folder, for example `C:\tools\ccswitch`, and
type `node ccswitch.js` wherever this page says `ccswitch`. Inside that folder, PowerShell also accepts
`.\ccswitch`. To type just `ccswitch` from any folder, add the folder to your PATH once and restart
VS Code:
```powershell
$p = [Environment]::GetEnvironmentVariable('Path','User'); [Environment]::SetEnvironmentVariable('Path', "$p;C:\tools\ccswitch", 'User')
```

## Daily use

There's nothing to start. ccswitch checks at three moments:
- when you send a message;
- while Claude works through a task;
- right away if a reply stops at the limit.

When it switches, you get a desktop notification, and Claude Code shows a line like this on your next
message:

```
ccswitch: switched Claude account "main" (5h 96%) -> "acc2" (5h 3%)
```

If a reply still stops at the limit ("You've hit your 5-hour limit"), ccswitch switches at once and
**Claude carries on by itself** in every window that stopped. To keep a chat from looping when every
account is full, this happens at most twice per chat in 10 minutes. If it doesn't carry on, send
**continue**.

| Command | What it does |
|---|---|
| `status` | Every account's 5-hour and 7-day usage, reset times, and when its sign-in ends. Reads fresh figures through Claude Code; add `--quick` to skip that. |
| `test-notification` | Shows a test desktop notification |
| `off` / `on` | Stops or resumes automatic switching. While off, the current account is used until its limit. |
| `switch <name or number>` | Switches now |
| `check --dry-run` | Shows what it would do right now, without doing it |
| `login --email <address>` | Adds an account, or renews one whose sign-in ends soon (you get a message 3 days before) |
| `rename <name> <new-name>` | Renames an account |
| `remove <name>` | Forgets an account |
| `install` / `uninstall` | Adds or removes the Claude Code hooks |

Each of these goes after `ccswitch`, for example `ccswitch status`.

**Settings** are in `%USERPROFILE%\.ccswitch\config.json` (`~/.ccswitch/config.json` on Linux):

| Setting | Default | Meaning |
|---|---|---|
| `threshold` | 90 | 5-hour usage % at which it switches (earlier when usage is climbing fast) |
| `minGain` | 5 | Only switch to an account at least this many points below the threshold |
| `weeklyMax` | 99 | Skip accounts whose 7-day usage is at or above this % |
| `refreshMinutes` | 5 | While you work, how often Claude Code re-reads your usage (every minute once above `prepareAt`; 0 = never) |
| `probeMinutes` | 15 | Before a switch, re-read another account's usage if its figure is older than this (0 = never) |
| `prepareAt` | 80 | From this 5-hour %, read the other accounts' usage ahead of time |
| `notifications` | true | Show a desktop notification when it switches |

## How it works

- **Saved sign-ins:** each account's sign-in is kept in `~/.ccswitch/accounts.json`. It is plain text,
  like Claude Code's own `~/.claude/.credentials.json`, so keep that folder private.
- **Usage figures come from Claude Code itself.** While you work, ccswitch starts Claude Code's own
  `/usage` command hidden in the background (`claude -p "/usage"`): every 5 minutes, and every minute
  once the account passes 80%. That command doesn't ask the model and uses no quota. If refreshes keep
  failing (for example right after Claude Code updates itself), ccswitch pauses them for 30 minutes and
  then tries again. `status` always has Claude Code re-read the figures before showing them.
- **Between refreshes, ccswitch estimates** from how fast usage has been rising. If the current pace
  would pass the threshold within the next minute, it switches now; one heavy reply can use several
  percent.
- **Continuing after a stop:** the hook that sees a reply stop at the limit is an `asyncRewake` hook.
  After switching, it exits with code 2 and a short note, and Claude Code then wakes Claude up to
  continue on the new account.
- **Other accounts' usage is read, not guessed.** Before switching, ccswitch has Claude Code read the
  real usage of every other account whose figures are missing or more than 15 minutes old. It runs
  Claude Code's `/usage` in a temporary folder that holds only that account's sign-in, so the account
  you are using is never touched. From 80% it already does this in the background, so the switch at
  95% is instant.
- **Choosing an account:** ccswitch compares all the other accounts and picks the one with the lowest
  5-hour usage. It skips accounts near their 5-hour or 7-day limit or whose sign-in has ended. If every
  account is near its limit, it stays put and tells you which one resets first.
- **A switch** writes the chosen account's sign-in into `~/.claude/.credentials.json` and its profile
  into `~/.claude.json`. Claude Code picks the change up on its own and refreshes expired tokens as
  usual.
- **No direct requests:** ccswitch never contacts Anthropic and never uses the tokens itself. It moves
  Claude Code's files and starts Claude Code's own commands (`auth login`, `/usage`).

## Limits

- One very large reply can still jump past the limit before any figure shows it. The reply then stops,
  ccswitch switches at once, and Claude carries on by itself. If this happens often, lower `threshold`
  to 85.
- Switching in the middle of a conversation re-sends it to the new account without the prompt cache,
  which uses a little more of that account's quota.
- A saved sign-in ends about 4 weeks after it was made; that limit is Claude Code's. Renew it with
  `login`.
- ccswitch relies on how Claude Code 2.1.x stores its sign-in. A Claude Code update could change that.

## Troubleshooting

| Problem | Fix |
|---|---|
| `ccswitch` is "not recognized" | Installed with npm: open a new terminal (or restart VS Code). Downloaded the folder: use `node ccswitch.js ...`, or add the folder to PATH (see above) |
| No switch happens | Run `ccswitch status`: is automatic switching ON? Did you reload VS Code after `install`? |
| An account says "sign it in again" | `ccswitch login --email <that account>` |
| No desktop notification | Run `ccswitch test-notification`. If nothing appears, turn off Focus assist / Do not disturb in Windows. |
| Something looks wrong | Read the log at `~/.ccswitch/ccswitch.log` |

## FAQ

**How do I switch Claude Code accounts automatically?**
Install ccswitch (`npm install -g claude-code-auto-switcher`) and save each account once: `ccswitch add`,
then `ccswitch login --email` for every other account. Then run `ccswitch install`. From then on it switches at
90% of the 5-hour limit to the account with the most quota left.

**Why does Claude Code make me log in again every time I switch accounts?**
Claude Code's own Sign out and Switch account cancel the sign-in of the account you leave, so going back
needs the browser again. ccswitch signs each account in separately and never signs out.

**Does it work with the Claude Code VS Code extension?**
Yes, and with the CLI. Chats that are already open pick up the new account by themselves.

**What happens when a reply hits the usage limit?**
ccswitch switches to an account with room in the same second, and Claude carries on with the task by
itself in every window that stopped.

**Does ccswitch use my quota or send my tokens anywhere?**
No. It never contacts Anthropic itself. It reads usage through Claude Code's own `/usage` command, which
doesn't use the model or quota, and only moves Claude Code's own files. Saved sign-ins stay on your
computer.

**Does it work on macOS?**
Not yet. On macOS, Claude Code keeps its sign-in in the Keychain.

## Undo

- `ccswitch uninstall` removes the hooks. A backup of your settings file stays as
  `settings.json.ccswitch-backup`.
- Copies of Claude Code's `.credentials.json` and `.claude.json` from before the first switch are in
  `~/.ccswitch/backup/original/`.
- Deleting the `~/.ccswitch` folder forgets every saved sign-in.

## License

[MIT](LICENSE)

## Disclaimer

ccswitch is not affiliated with Anthropic. Using it is up to you under Anthropic's
[terms for Claude Code](https://code.claude.com/docs/en/legal-and-compliance).
