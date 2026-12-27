# Configuration for T3 Code <-> Google Drive Sync (via rclone, no Google Drive desktop app required)

$RemoteName       = "gdrive"          # rclone remote name
$RemoteFolder     = "T3-Code-Sync"    # Folder name inside your Google Drive root

$SyncSettings         = $true         # Sync settings.json & keybindings.json (providers, MCP definitions, shortcuts)
$SyncClientUiSettings = $false        # Keep client-settings.json local (font size, screen zoom, UI layout per PC)
$SyncProviders    = $true             # Sync Antigravity conversations & brain (excludes oauth tokens, device ID, cache, logs)
$ExcludeBrainTemp = $true             # Skip .system_generated/** inside brain/ (removes 95% of tiny temp files -> 10x-20x faster!)

# Automatically sync %USERPROFILE%\.t3\scratch (source files, PDFs, assignments, scripts)
# Heavy/generated folders (node_modules, .git, build, dist, .gradle, slprj, .cxx, etc.) and files > $ScratchMaxFileSize are auto-skipped!
$SyncScratch        = $true
$SyncScratchBundle  = $true           # Pack each top-level scratch folder as .tar.gz + manifest (30x faster on Google Drive!)
$ScratchMaxFileSize = "25M"

# Automatic cross-PC path mapping:
# - Different Windows usernames (C:\Users\A <-> C:\Users\B) are remapped AUTOMATICALLY with zero config.
# - If your two PCs store code on different drives/folders (e.g. Desktop uses D:\Projects, Laptop uses C:\Projects),
#   list equivalent root pairs below and the script will automatically switch paths to whichever exists on THIS PC!
$EquivalentPathRoots = @(
    ,@("C:\Projects", "D:\Projects")
)

$MaxLocalBackups  = 5                 # Keep latest N automatic local pre-pull/pre-merge backups in %USERPROFILE%\.t3\sync-backups

# rclone performance tuning for Google Drive
$RcloneTransfers  = 8
$RcloneCheckers   = 16
$DriveChunkSize   = "64M"
