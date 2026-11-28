# Security

## Reporting a problem

Please do not open a public issue for a security problem. Use **Security > Report a vulnerability** on this repository (GitHub private vulnerability reporting) and include:

- what an attacker can do, and what they need first (network access, a crafted file name, a crafted photo, ...)
- steps to reproduce, with the IIS and Windows versions if it matters
- the commit or release you tested

You should get a reply within a week. Fixes are released as soon as they are ready, and reporters are credited unless they ask not to be.

## What counts

In scope:

- Script injection through file or folder names, EXIF data or the folder listing
- The page reading or showing files outside the `photos` folder
- `web.config` settings that expose more than the photo folder
- The PowerShell tools doing something unsafe with paths, permissions or the firewall

Not a vulnerability (this is how the gallery works, and the README says so):

- Anyone who can reach the site can see every photo and file name in the photo folder. Directory Browsing is on for `photos/` by design. Use IIS authentication and HTTPS to restrict it (see "Keeping it private" in the README).
- Photos keep their EXIF data, including GPS location, when downloaded. Strip it before sharing if that matters.
