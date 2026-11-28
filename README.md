# IIS Photo Gallery

[![CI](https://github.com/hackmods/iis-photo-gallery/actions/workflows/ci.yml/badge.svg)](https://github.com/hackmods/iis-photo-gallery/actions/workflows/ci.yml) [![MIT licence](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

A drop-in photo gallery for IIS. Point it at a folder of photos and browse them on a computer or phone. Sub-folders become albums. New photos show up as soon as they land in the folder.

![Desktop](docs/desktop.png)

It is a plain static page (HTML, CSS, JavaScript) with no server code, no database and no build step. IIS lists the photo folder (Directory Browsing), the page reads that list, and everything else happens in the browser. An optional PowerShell script makes thumbnails so the grid loads fast on phones.

<img src="docs/phone.png" alt="Phone" width="280"> <img src="docs/phone-viewer.png" alt="Phone viewer" width="280">

## What you get

- **Albums**: every sub-folder is an album card with a cover photo and counts. Folders that only hold other folders still get a cover from deeper down.
- **Photo grid**: square or whole-photo tiles in three sizes; sort by name, newest, oldest or largest; month headings when sorted by date; search by name; "include photos in subfolders" to see everything at once.
- **Viewer**: full screen, swipe left/right, pinch or double-tap to zoom (mouse wheel and trackpad pinch on a computer), drag to pan, swipe down to close, slideshow (with shuffle, keeps the screen awake), photo details with camera settings and map link from EXIF, download, share (sends the photo itself on phones), full screen.
- **Videos**: mp4, webm, mov and m4v play in the viewer and in slideshows.
- **Phone friendly**: three tiles across, bottom-sheet options, safe areas on notched phones, the back button closes the viewer, and it can be added to the home screen as an app.
- **Links work**: every folder and photo has its own address, so you can bookmark or send a link to one photo.
- **Light and dark**: follows the device, or pick one.
- **Odd file names** with spaces, `#`, `%`, `+` and accents all work.

## Set it up

You need Windows with IIS (any edition, including Windows 10/11 Home) and Windows PowerShell 5.1 or PowerShell 7 for the scripts. Viewers need a current browser: Chrome, Edge, Firefox or Safari, on a computer or phone.

Download the code with **Code > Download ZIP** (or `git clone`), unzip it, then pick one of the options below. If Windows blocks the scripts because they came from the internet, run `Get-ChildItem -Recurse *.ps1 | Unblock-File` in the folder first.

### Option 1: one command (recommended)

Open PowerShell **as administrator** in this folder and run:

```powershell
.\tools\Install-Gallery.ps1 -PhotoFolder "D:\Pictures" -Port 8080 -OpenFirewall -BuildThumbnails -ThumbnailSchedule Daily
```

It turns on the IIS features it needs, copies the gallery to `C:\inetpub\photo-gallery`, creates a site on port 8080 with a `photos` virtual directory pointing at your folder, gives IIS read access, opens the port for your home network, builds thumbnails and schedules a nightly thumbnail update. At the end it prints the addresses to open, including the one for phones on your Wi-Fi.

- Add `-WhatIf` to see every step without changing anything.
- Run it again any time to change the folder or port; your `config.js` is kept.
- To add the gallery under an existing site instead of a new port: `-AppPath /photos-gallery` (and `-ParentSite "My Site"` if it is not "Default Web Site").
- To remove it: `.\tools\Install-Gallery.ps1 -Uninstall` (your photos and the gallery files are not touched).

### Option 2: by hand in IIS Manager

1. Turn on IIS with **Static Content**, **Default Document** and **Directory Browsing** (Windows Features > Internet Information Services > World Wide Web Services > Common HTTP Features).
2. Copy `index.html`, `config.js`, `web.config`, `manifest.webmanifest` and the `assets` folder to a folder IIS can read, for example `C:\inetpub\photo-gallery`.
3. Add a site (or an application) whose physical path is that folder.
4. Either put your photos in its `photos` folder, or right-click the site > **Add Virtual Directory**, alias `photos`, physical path = your photo folder.
5. Make sure IIS can read the photo folder (give `IUSR` and `IIS AppPool\<your pool>` Read access).

The included `web.config` turns on Directory Browsing for `photos/` only, stops an `index.html` inside a photo folder from hiding its files, lets names with `+` or `%` load, and adds the image/video types IIS does not know by default.

### Option 3: just try it (IIS Express)

```powershell
.\tools\Start-Preview.ps1 -PhotoFolder "D:\Pictures"
```

Opens on http://localhost:8080/ using IIS Express (comes with Visual Studio). No admin rights needed. Add `-Lan` to reach it from a phone (needs a one-time `netsh http add urlacl` from an admin prompt; the script tells you).

## Thumbnails

The gallery works without them, but then the grid downloads every full-size photo, which is slow on phones. Build them once:

```powershell
.\tools\Build-Thumbnails.ps1 -PhotoFolder "D:\Pictures"
```

- Writes small JPEGs and `manifest.json` to the `thumbs` folder next to `index.html`.
- Only new or changed photos are processed on later runs; thumbnails of deleted photos are removed. Uses all CPU cores (`-Threads` to limit).
- Reads EXIF so phone photos come out the right way up, and records the date taken, which "Newest" and "Oldest" then use.
- Makes video thumbnails too if `ffmpeg` is on the PATH.
- New photos still appear immediately before the next run; they just load the full photo until then.

Keep them current with a scheduled task (`Install-Gallery.ps1 -ThumbnailSchedule Daily` or `Hourly` sets one up), or run the script after copying photos in.

## Using it

| On a computer | On a phone |
| --- | --- |
| Click a photo to open it | Tap a photo to open it |
| `←` `→` next / previous, `Home` `End` first / last | Swipe left / right |
| Mouse wheel or trackpad pinch to zoom, drag to pan, double-click to zoom | Pinch or double-tap to zoom, drag to pan |
| `Esc` closes (or un-zooms first) | Swipe down or press Back to close |
| `Space` slideshow, `I` details, `F` full screen, `D` download, `+` `-` `0` zoom | Tap once to hide or show the buttons |
| `/` search, `Backspace` up one folder | Share button sends the photo to other apps |

On iPhone use Share > Add to Home Screen, on Android use the browser menu > Install app, to open it like an app.

## Settings

Everything is in [`config.js`](config.js):

| Setting | Default | What it does |
| --- | --- | --- |
| `title` | `'Photos'` | Name in the top bar and browser tab |
| `photosUrl` | `'photos/'` | Address of the photo folder (needs Directory Browsing) |
| `thumbsUrl` | `'thumbs/'` | Where thumbnails live; `''` to never look |
| `imageExtensions`, `videoExtensions` | common types | Which files are shown |
| `hiddenFolders` | `@eaDir`, `$RECYCLE.BIN`, ... | Folders never shown (names starting with `.` are always hidden) |
| `defaultSort` | `'name'` | `name`, `name-desc`, `newest`, `oldest`, `largest` |
| `defaultTileSize` | `'m'` | `s`, `m`, `l` |
| `defaultRecursive` | `false` | Start with "include photos in subfolders" on |
| `defaultCrop` | `true` | Square tiles (`false` shows whole photos) |
| `defaultGroupByMonth` | `true` | Month headings when sorted by date |
| `slideshowSeconds` | `4` | Time per photo in slideshows |
| `scanConcurrency` | `4` | Folders read at once when including subfolders |

Viewers' own choices (sort, size, theme and so on) are remembered per browser.

## Keeping it private

Anyone who can reach the site can see every photo in the folder, and Directory Browsing shows file names. The gallery tells search engines not to index it, but that is not protection. For a home network that is usually fine. If it can be reached from the internet, or by people who should not see everything:

- In IIS Manager > the site > **Authentication**, turn off Anonymous and turn on Windows Authentication (sign in with a Windows account) or Basic Authentication (only over HTTPS).
- Add an HTTPS binding with a certificate before exposing it outside your network.
- Point the `photos` virtual directory at only the folders you mean to share.

## Troubleshooting

| You see | Fix |
| --- | --- |
| "Directory Browsing is turned off" | Turn on the Directory Browsing feature in Windows Features, and keep `web.config` next to `index.html`. |
| "Photo folder not found" | Add the `photos` virtual directory, or put photos in the `photos` folder. |
| HTTP 500.19 | A feature `web.config` uses is missing (usually Directory Browsing or Static Compression), or IIS cannot read `web.config`. Re-run `Install-Gallery.ps1`. |
| HTTP 401.3 / photos do not load | IIS cannot read the photo folder: grant `IUSR` and `IIS AppPool\<pool>` Read. Folders under `C:\Users\` often need this. Network shares need "Connect as" on the virtual directory. |
| HEIC photos show "can't show" | Most browsers cannot display HEIC (Safari can). Set the iPhone camera to Most Compatible, or convert them; they can still be downloaded. |
| A video will not play | The browser does not support its codec (some .mov files from iPhones are HEVC). mp4 with H.264 plays everywhere. |
| Phones cannot connect | Open the port: `Install-Gallery.ps1 ... -OpenFirewall`, and make sure the PC's network is set to Private. |
| New photos missing | Press Refresh in the top bar (the folder list is read when you open a folder). |

## How it fits together

```
index.html              the page
config.js               your settings
web.config              IIS settings (Directory Browsing for photos/, file types, caching)
manifest.webmanifest    home-screen app details
assets/
  app.js                folders, albums, grid, options, links
  source.js             reads the IIS folder listing + thumbnail manifest
  viewer.js             full-screen viewer, gestures, slideshow
  exif.js               reads camera details from the start of a JPEG
  util.js, app.css, icons
photos/                 your photos, or an IIS virtual directory of that name
thumbs/                 made by Build-Thumbnails.ps1 (safe to delete)
tools/
  Install-Gallery.ps1   sets up IIS
  Build-Thumbnails.ps1  makes thumbnails + manifest.json
  Start-Preview.ps1     runs it in IIS Express
dev/
  New-SamplePhotos.ps1  makes a test library (EXIF, odd names, nesting, videos)
```

The page understands the IIS folder list in any regional date format, and also the nginx/Apache style, so it can run behind other servers with directory listing turned on.

## Development

```powershell
.\dev\New-SamplePhotos.ps1                                   # ~370 test files in dev\sample-photos
.\tools\Build-Thumbnails.ps1 -PhotoFolder .\dev\sample-photos
.\tools\Start-Preview.ps1 -PhotoFolder .\dev\sample-photos
```

No build step: edit the files and reload. `web.config` makes browsers check for newer page files on every visit, so changes show up right away.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the test checklist. Please never attach or commit real photos.

Found a security problem? Report it privately; see [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE)
