// Gallery settings. Edit this file to change how the gallery behaves.
// Every setting is optional: delete a line and the default (shown) is used.
window.GALLERY_CONFIG = {
  // Name shown in the top bar and the browser tab.
  title: 'Photos',

  // URL of the photo folder, relative to this page. IIS must have Directory
  // Browsing turned on for it (web.config in this folder already does that
  // for "photos/"). Point a virtual directory called "photos" at any folder.
  photosUrl: 'photos/',

  // URL of the thumbnail folder written by tools\Build-Thumbnails.ps1.
  // Set to '' to never look for thumbnails.
  thumbsUrl: 'thumbs/',

  // File types shown. Anything else in the folder is ignored.
  imageExtensions: ['jpg', 'jpeg', 'jfif', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg', 'heic', 'heif', 'tif', 'tiff'],
  videoExtensions: ['mp4', 'm4v', 'webm', 'mov', 'ogv'],

  // Folders never shown (compared without case). Names starting with "." are always hidden.
  hiddenFolders: ['@eaDir', '$RECYCLE.BIN', 'System Volume Information', '.thumbnails', 'thumbs'],

  // Starting view for people who have not changed the options yet.
  defaultSort: 'name',      // name | name-desc | newest | oldest | largest
  defaultTileSize: 'm',     // s | m | l
  defaultRecursive: false,  // true = show photos from all subfolders too
  defaultCrop: true,        // true = square tiles, false = whole photo in each tile
  defaultGroupByMonth: true,

  // Seconds each photo stays up in a slideshow.
  slideshowSeconds: 4,

  // How many folders to read at once when scanning subfolders.
  scanConcurrency: 4,
};
