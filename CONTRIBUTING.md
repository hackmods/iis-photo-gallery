# Contributing

Thanks for helping. Bug reports, fixes and small focused features are all welcome.

## Ground rules

- **No build step, no dependencies.** The gallery is plain HTML, CSS and JavaScript modules that IIS serves as-is. Please keep it that way: no npm packages, bundlers or frameworks in the page.
- **Never commit real photos.** Use `dev/New-SamplePhotos.ps1` for test images. `photos/` and `thumbs/` are git-ignored, and CI fails if an image or video is added anywhere outside `docs/` and `assets/`.
- **Windows PowerShell 5.1 first.** The tools must run on a stock Windows install (PowerShell 5.1); keep them working on PowerShell 7 too.
- Keep changes small and say in the pull request how you tested them.

## Running it locally

```powershell
.\dev\New-SamplePhotos.ps1                                   # ~370 test files in dev\sample-photos
.\tools\Build-Thumbnails.ps1 -PhotoFolder .\dev\sample-photos # optional
.\tools\Start-Preview.ps1 -PhotoFolder .\dev\sample-photos    # IIS Express on http://localhost:8080/
```

`Start-Preview.ps1` needs IIS Express (installed with Visual Studio, or on its own from Microsoft). Edit the files and reload; there is nothing to build.

## Before you open a pull request

Check by hand in a browser:

- [ ] The top folder, an album, an empty album and a missing folder (`#/nope`)
- [ ] Odd names: `50% off + sale.jpg`, `Beach day #1.jpg`, `Café ñ.jpg`
- [ ] The viewer: next/previous, zoom, slideshow, details panel, Back closes it
- [ ] A phone-sized window (or a real phone with `Start-Preview.ps1 -Lan`)
- [ ] Light and dark theme
- [ ] No errors in the browser console

And run the same checks CI runs:

```powershell
Get-ChildItem assets\*.js | ForEach-Object { node --check $_.FullName }
Get-ChildItem tools\*.ps1, dev\*.ps1 | ForEach-Object {
  $e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$null, [ref]$e)
  if ($e) { $e } }
```

## Code style

- 2-space indent in JS, CSS and HTML; 2 spaces in PowerShell too. `.editorconfig` has the details.
- Plain words in anything a viewer reads: error messages say what happened and what to do next.
- Comments explain why, not what.
