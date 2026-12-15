# IconBro

Finds bookmarks with missing favicons and restores them — safely, in small batches.

Chrome only saves a bookmark's icon when you visit the page. Imported or old bookmarks often show a blank icon. IconBro finds them and visits each one for you, so Chrome can store the icon again.

## Features

- **Scan**: checks every bookmark and lists the ones without an icon, with counts for duplicates and skipped entries.
- **Review & fix**: filter by folder, status, title or URL, then fix only what you pick.
- **Your tabs are not touched**: pages open in IconBro's own small window, a few at a time (1–8, default 3). Each tab closes by itself, and the window closes when the run is done.
- **Pause, resume, stop**: if you close the window or the browser, the run pauses and continues later. Failed pages can be retried.
- **Results per bookmark**: fixed, no icon, failed (timed out or closed), or redirected.
- **Skips what has no website to visit**: bookmarklets, `file:`, `chrome://` and similar addresses, local network addresses, and any domain you exclude.
- **Optional history cleanup**: removes IconBro's visits from your browsing history.

## Install

- From the Chrome Web Store, or
- Load unpacked: download the release zip, extract it, open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and pick the extracted folder.

## Permissions

| Permission | Why |
|---|---|
| `bookmarks` | Read your bookmarks to find the ones without icons. |
| `favicon` | Check which bookmarks Chrome already has an icon for. |
| `tabs`, `webNavigation` | Open bookmarks in IconBro's own window and know when each page has loaded. |
| `storage` | Keep settings, scan results and run progress. |
| `alarms` | Keep a long run going in the background. |
| `history` (optional) | Only if you turn on history cleanup: removes IconBro's visits from your history. |

IconBro has no server and sends no data anywhere.

## Changelog

### v1.0.0 (2026-12-15)
Initial release.

## License

[MIT](LICENSE)

## Support

IconBro is free. If you find it useful, you can support its development:

<a href="https://buymeacoffee.com/unalignedcoder" target="_blank"><img src="icons/buymeacoffee.png" alt="Buy me a coffee" width="218" height="61"></a>
