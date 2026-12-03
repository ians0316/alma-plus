## Highlights
- **🔄 Sync with iPad.** Your tasks, notes and attached files are now the same in Chrome on your computer and in Safari on your iPad. Add a task on the iPad and it shows up in Chrome, and the other way around.

## How to set it up (once per device)
1. [Make a GitHub token](https://github.com/settings/tokens/new?scopes=gist&description=Alma%2B%20sync): tick only **gist**, set Expiration to **No expiration**, tap **Generate token**, and copy it.
2. **Chrome:** click the Alma+ icon in the toolbar, scroll to **Sync with iPad**, paste the token, and click **Save**.
3. **iPad:** open Alma, tap the Alma+ icon in Alma's top bar, scroll to **Sync with iPad**, paste the same token, and tap **Save**.
4. The status line under it says when it last synced, and how many tasks, notes and files it synced.

## How it works
- Everything is kept in one **secret gist** on your own GitHub account, named "Alma+ sync". Don't delete it. Each attached file is saved as its own file in the gist.
- Syncing happens a couple of seconds after each change, whenever you open Alma, when you come back to the Alma tab on the iPad, and every 3 minutes. **Sync now** syncs right away.
- When both devices changed things, they're merged item by item. A task, note or file changed on one device and not on the other keeps the change. One deleted on one device is deleted on both. One changed on both keeps the newer change.
- The first time you sync, nothing is deleted: whatever is on each device is combined.
- A file GitHub won't take because it's too big stays on the device it was added on, and the status line says how many files that is.
- The GitHub token is saved only on each device and is never synced. **Remove** (next to the token box) turns sync off on that device.
- Tasks added on another device now show up on the To Do page without reloading.

## Other changes
- Alma+ can now reach `api.github.com` and `gist.githubusercontent.com` (for Sync with iPad). Nothing is sent there until you save a token.
- README: the iPad section and Privacy now describe Sync with iPad.

## How to update
1. **Chrome:** copy the zip's files over your Alma+ folder (or pull the latest), then click reload ↻ on Alma+ in `chrome://extensions` and reload Alma.
2. **iPad (Safari):** Userscripts doesn't update scripts by itself right now. In Safari on an Alma page, tap **aA** (or the puzzle-piece icon) → **Userscripts**, tap the update button (circular arrows), then reload the page.

> ⚠️ Don't remove the Chrome extension to update — removing it deletes your saved tasks.
