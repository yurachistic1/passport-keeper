# Passport Keeper

Keep the scan of your passport up to date without uploading it anywhere.

Every trip adds stamps, and the full scan goes stale. Passport Keeper takes your existing passport PDF and a scan of just the newly stamped pages, works out which pages they are, and saves an updated copy. It runs in your browser, on your own computer.

![A passport's pages in a grid. A new scan on the right is labelled "Looks like page 7", and page 7 is outlined.](docs/screenshot.png)

*The passport in the picture is made up.*

## Start it

You need Python 3 and a current version of Firefox, Chrome or Safari. There is nothing else to install.

```
git clone https://github.com/yurachistic1/passport-keeper.git
cd passport-keeper
python3 serve.py
```

It opens in your browser. On a Mac you can double-click `start.command` instead. Press Ctrl+C in the terminal when you're done.

## Use it

1. Drop your passport PDF and the new scans in together. The file with the most pages is taken as the passport.
2. Check the page it suggests for each scan, then click that page to replace it. If there is no suggestion, click the right page yourself.
3. Save. You get a new file with today's date in its name, and the original isn't touched.

You can also:

- compare the old and new page side by side
- drop a scan from your file manager straight onto the page it replaces
- shift-click several scans to replace a run of pages
- add, reorder, rotate and remove pages, with undo
- open password-protected PDFs, which stay protected, or add a password when saving
- use JPEG and PNG scans as well as PDFs (not HEIC)

## Privacy

- PDFs are opened, edited and saved inside the browser. The local server only hands out the files in `app/` and only accepts connections from your own computer.
- The page is served with a [Content Security Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP) that makes the browser refuse connections to any other site. The PDF libraries are included in this repository, so nothing is fetched from the internet.
- A replaced page is removed from the saved file, not just hidden in it.

## Google Drive

If your scans land in Google Drive, install [Drive for desktop](https://www.google.com/drive/download/). Drive then appears as an ordinary folder that you can open from and save to, and the tool itself never connects to Google.

Chrome asks where to save each time. In Firefox, turn on Settings > General > "Always ask you where to save files" first.

## How page suggestions work

`app/match.js` lines each old page up with the new scan, correcting for tilt, size, rotation and pages that don't lie flat. It then compares the old pages only where they differ from one another. The background every page shares counts for nothing, and neither do new stamps, because no old page has them.

It only suggests a page when the evidence is strong, and never replaces one by itself. If your blank pages are identical except for the page number, expect it to say it found no clear match. Suggestions are off for documents over 100 pages.

It has been tested on rescans simulated in software from real passport pages, not on a large collection of real before-and-after scans, so check each suggestion.

## What's inside

| Path | What it does |
| --- | --- |
| `serve.py` | Local web server, standard library only |
| `app/engine.js` | Opens, draws and rebuilds PDFs |
| `app/match.js` | Works out which page a scan shows |
| `app/app.js`, `index.html`, `style.css` | The interface |
| `app/vendor/` | [pdf.js](https://github.com/mozilla/pdf.js) 6.5.438 (Apache 2.0) and [@cantoo/pdf-lib](https://github.com/cantoo-scribe/pdf-lib) 2.11.1 (MIT), with their licences |

There is no build step. Edit a file and reload the page.

## Licence

[MIT](LICENSE). The libraries in `app/vendor/` keep their own licences, which are included next to them.
