# mail.google.com — search: run a query from the search box

- preconditions: logged-in mail.google.com tab. Trusted input refuses a hidden tab. The quiet way first: `emulate mail.google.com focus` (the page counts as in front while no tab is selected and no window raised; measured 2026-12-02 on a test page, Chrome 158 on macOS, not yet re-run on Gmail), then `unemulate mail.google.com` when done. The verified run below used `activate`, which takes the user's tab (and raises Chrome when the tab is still hidden after that): use it only when trusted input is still refused, and give the tab back when the search is done (`activate id:<was>`, the `was` of its answer).

```bash
# verified 2026-09-30 against chrome-bridge 1.25.2
node cli.mjs snap mail.google.com                       # textbox "Search mail" @eN, button "Search mail" @eM
node cli.mjs activate mail.google.com                   # only if `emulate mail.google.com focus` did not do it (see preconditions)
node cli.mjs fill mail.google.com @eN 'from:me in:anywhere'
node cli.mjs press mail.google.com Enter @eN --trusted  # hash → #search/…, list re-renders (114 rows in the verified run)
node cli.mjs click mail.google.com @eM --trusted        # the Search button works too — trusted only
```

- gotchas:
  - **Synthetic input is a dead end on Gmail search** (#50): synthetic `press Enter` fires the router (hash → `#search/…`, title "Search results") but the conversation list can stay STALE — old inbox rows under a Search-results title — and synthetic `click` on the Search button does nothing at all. Both report plain success on old builds; on ≥1.25.2 the no-op paths carry `— no observable page effect … --trusted`. Trust that warning.
  - **Before 1.25.2 even `--trusted` Enter was a no-op** (the CDP keyDown carried no `text`, so Blink fired no keypress and ran no implicit submit). If `press Enter --trusted` doesn't move the hash, upgrade.
  - **The empty-result trap**: after a search the `tr.zA` rows can take 10–20s to render. A `document.querySelectorAll('tr.zA').length` of 0 immediately after the hash change is NOT "no matches" — wait and re-read; the genuine empty state renders "No messages matched your search" text.
  - Last-resort bypass that skips the app's key handling entirely: `nav mail.google.com "https://mail.google.com/mail/u/0/#search/<query>"` then `eval mail.google.com "location.reload()"` (subject to the same render lag).
