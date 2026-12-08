# github.com — set a repository's social preview image

- preconditions: repo settings page (`https://github.com/<owner>/<repo>/settings`), owner logged in (repo Settings is admin-only). The driven tab must be the one with the GitHub session — check `profiles` if several are connected.

```bash
# verified 2026-09-08 against chrome-bridge 1.18.11
node cli.mjs nav <match> https://github.com/<owner>/<repo>/settings
node cli.mjs wait <match> --text "Social preview"
node cli.mjs snap <match>            # full snap — Social preview's Edit sits under the
                                     # "Download template" link; refs differ per page load
node cli.mjs click <match> @<edit>    # opens a menu: "Upload an image…" / "Remove image"
node cli.mjs snap <match> --diff      # VERIFY the ref before clicking — the two menuitems
                                     # are adjacent; "Remove image" is one ref away
node cli.mjs click <match> @<upload>
node cli.mjs upload <match> '#repo-image-file-input' ./image.png
```

- gotchas:
  - **No crop dialog**: unlike avatars, the repo social preview applies directly — `wait --text "Set new image"` never fires. The upload goes `is-uploading` → `is-default` and looks like it failed; confirm server-side by checking the og:image meta tag on the repo page.
  - **Verify via the meta tag, not `opengraph.githubassets.com`**: the auto-card URL answers even when a custom preview is set. Fetch the repo page and read `og:image` — a live custom preview points at `repository-images.githubusercontent.com/<repo-id>/…`; compare bytes with the local file for certainty.
  - **`upload` needs the form open**: target `#repo-image-file-input` only after clicking "Upload an image…" (it attaches the file-attachment form). Uploading before that sets files on a node the uploader never reads (`files: 0`, `is-default`, "uncertain" verdict).
  - **`net` + `upload` can't run together**: both attach the debugger; the second attach kills the first's capture — nets come back empty. Diagnose upload failures via `eval` on `file-attachment`'s className, not via `net`.
  - **Flash noise**: a red flash "You can't perform that action at this time." can appear during a failing-looking attempt while the upload actually succeeds — trust the og:image check, not the flash.

# github.com — put a local image into a pull request or issue text (nothing is posted)

- preconditions: a signed-in tab on the pull request or issue (several Chrome profiles connected → `profiles`, and name the one with the GitHub session); its comment box at the bottom is empty. GitHub has no API for attachments: the comment box uploads a file and writes its link into the box. The box is only the uploader here: you take the link, empty the box and post nothing.

A pull request (its comment box has a file input, so the tab can stay in the background):

```bash
# verified 2026-12-02 against chrome-bridge 1.36.42, on a pull request of a public repository:
# its comment count was the same before and after (the API's and the page's)
node cli.mjs open https://github.com/<owner>/<repo>/pull/<n>       # keep the id it prints
node cli.mjs wait id:<tab> "#new_comment_field"
node cli.mjs upload id:<tab> "#fc-new_comment_field" shot.png      # the comment box's own file input
node cli.mjs wait id:<tab> --js "(() => { const v = document.querySelector('#new_comment_field').value; return /user-attachments\/assets\//.test(v) && !/Uploading/.test(v) && v; })()"
                                                                  # prints the box's text, the link in it:
                                                                  # <img width="800" height="508" alt="shot" src="https://github.com/user-attachments/assets/<uuid>" />
node cli.mjs fill id:<tab> "#new_comment_field" ""                 # empty the box
node cli.mjs close id:<tab>
gh pr edit <n> --body-file body.md                                # yours to run: the link, now in the text you wrote
```

An issue (the new issue page has no file input until a file is picked, so aim `--chooser` at its button):

```bash
# verified 2026-12-02 against chrome-bridge 1.36.42, on an issue of a public repository (same count check)
node cli.mjs open https://github.com/<owner>/<repo>/issues/<n>
node cli.mjs wait id:<tab> --text "Add a comment"
node cli.mjs snap id:<tab> | grep -i "add files"                   # button "Paste, drop, or click to add files" @eN
node cli.mjs emulate id:<tab> focus                                # the page counts as in front for the whole visit (alone, --chooser switches this on for its one command)
node cli.mjs upload id:<tab> @eN shot.png --chooser
node cli.mjs wait id:<tab> --js "(() => { const v = document.querySelector('textarea[placeholder=\"Use Markdown to format your comment\"]').value; return /user-attachments\/assets\//.test(v) && !/Uploading/.test(v) && v; })()"
node cli.mjs fill id:<tab> 'textarea[placeholder="Use Markdown to format your comment"]' ""
node cli.mjs unemulate id:<tab>
node cli.mjs close id:<tab>
```

- gotchas:
  - **Never click Comment.** The link is ready as soon as the box shows it without "Uploading". Empty the box before the next image and at the end: after `fill … ""` the Comment button is disabled again, which is the check that nothing can be posted by accident.
  - **One image per run of the sequence**: `wait` prints the whole box, so empty it before the next image.
  - **GitHub writes an `<img>` tag with the picture's size**, not `![alt](link)`. Take the `src`. In your own text `![what it shows](<link>)` is the safer form: some review tools drop an `<img>` tag that stands alone on a line.
  - **Signed out, the bare link answered 404 right after the upload**, while the signed-in tab loaded the picture. Not checked: whether it opens for everyone once a posted text of a public repository holds it (nothing was posted). So check the picture in the signed-in tab, not with `curl`.
  - **No base64 and no size trick**: `upload` reads the file from disk, so a full-resolution PNG goes in as it is (a 2560×1832 one did). `paste <match> "#new_comment_field" --file shot.png` (chrome-bridge 1.36.168 and later) sends the same file as a paste, for a box with no file input; on GitHub it was not run, so `upload` stays the checked way here.
  - The pull request page's ids (`#new_comment_field`, `#fc-new_comment_field`) and the issue page's placeholder are GitHub's of that day. If one is gone: `eval id:<tab> "[...document.querySelectorAll('input[type=file]')].map((i) => i.id)"` and `snap` name today's.
