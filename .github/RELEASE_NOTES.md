## Highlights
- **❌ Score 0 tasks get the red mark everywhere.** Tasks you saved with a score of 0 before 2.23.0 now also show as Missing (red mark), in Past Assignments, on the To Do page and in the popup.
- **📐 % of Grade for categories Alma doesn't list yet.** A task in a category with no Alma assignments yet (like "Final") now gets a real **% of Grade**.

## Changes
- **Fixed:** the score-0 rule only applied to tasks saved after 2.23.0. It now applies to all tasks as soon as they're shown.
- **New categories:** if a class's category boxes add up to less than 100% (like 90%), the missing part (10%) goes to your new category. Its box shows "10% of Final Grade", and your task's % of Grade is worked out from that, in both the Past Assignments column and the popup.
- This only happens when you have exactly one category that Alma doesn't list. With two or more, Alma+ can't tell how to split it, so % of Grade stays empty.
- **More reliable columns:** Alma+ now reads which column is Grade, % of Grade, Points and Status from the table's header, so tasks fill the right columns in every class.
- Works in both Chrome and on iPad (Safari).

## How to update
1. **iPad (Safari):** the update button in Userscripts doesn't work. Open [the Alma+ Safari script](https://raw.githubusercontent.com/ians0316/alma-plus/main/ipad/alma-plus.user.js) in Safari, tap **aA** (or the puzzle-piece icon) → **Userscripts** → **Install** (or **Update**), then reload Alma.
2. **Chrome:** copy the zip's files over your Alma+ folder (or pull the latest), then click reload ↻ on Alma+ in `chrome://extensions` and reload Alma.

> ⚠️ Don't remove the Chrome extension to update — removing it deletes your saved tasks.
