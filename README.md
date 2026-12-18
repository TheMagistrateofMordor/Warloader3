<p align="center"><img src="assets/icon.svg" width="96" alt=""></p>

<h1 align="center">Warloader3</h1>
<p align="center"><b>Mod manager for Total War: WARHAMMER III.</b><br>Built for Linux (Steam + Proton) first; Windows support is designed in.</p>

![Load order](docs/load-order.png)

Warloader3 reads your installation directly (packs, Workshop folders, Steam's own manifests and the game's logs), shows every mod with its Workshop name, category, size and update date, and tells you **what is likely to break before you press play**. It writes `used_mods.txt` itself and starts `Warhammer3.exe` without CA's launcher, so your load order is never overwritten behind your back.

## Features

**Profiles**
- Any number of named mod sets (enabled flag + load order per mod), switch with one click.
- On first start your current `used_mods.txt` is imported as the profile *Imported*, so nothing is lost.
- New / duplicate / rename / delete, export to JSON, import a profile or any `used_mods.txt`.
- Newly installed mods are added to every profile as disabled and marked **NEW**.

**Load order**
- Drag and drop, *Move to top/bottom*, `Alt+↑/↓`, undo (`Ctrl+Z`).
- **Auto-sort**: alphabetical (the convention CA's launcher uses: `!` sorts first), with each declared dependency placed directly above the mod that needs it. Disabled and missing mods go to the bottom.
- **A–Z**: plain alphabetical.
- Shows where the game itself moves a pack. Checked against `logs/modified.log`: the game loads the list in order, but pulls a mod's declared dependencies in front of it.
- View sorting by name, category, size, update date or problems, without touching the real order.

**Compatibility checks** (all run on every change)

| Check | Severity |
|---|---|
| Enabled pack missing on disk (unsubscribed / deleted Workshop item). This one crashes the game a few seconds after start; Warloader3 never writes such a pack to `used_mods.txt` | error |
| Declared dependency (from the pack header) not installed or not enabled, with a one-click fix | error |
| Unreadable / corrupt pack | error |
| **Outdated DB tables**: a mod's table version is lower than the game's own (built by scanning the vanilla packs) | warning |
| Patch / compat mod enabled while its base mod is off (dependency + name heuristics) | warning |
| Pack size differs from what Steam downloaded (`appworkshop_1142710.acf`): changed locally or a broken download | warning |
| Mods updated after the profile was *marked as working* (or after your last save) | warning / info |
| Mods that load **native code** (`package.loadlib`, `require` of a DLL, embedded or base64 PE files in Lua) | warning |
| DLLs next to `Warhammer3.exe` that are not part of the game | warning |
| Workshop item removed or made private; Workshop update pending | warning / info |
| Same pack name in more than one place | warning |
| Movie-type packs (always loaded, whatever the list says); mods replacing whole vanilla tables | info |

**Overwrite conflicts**: every file that exists in more than one enabled pack, grouped by pair (*winner › loser*), split into DB, script, UI, text, audio and art, with the full file list. The winner follows the game's real load order.

**Workshop categories**: titles, tags (Battle, Campaign, Compilation, Graphical, Overhaul, UI, Units, …) and update times come from Steam's public Web API (`ISteamRemoteStorage/GetPublishedFileDetails`, no key, only Workshop ids are sent; cached for 12 h). Filter on category, enabled/disabled, problems, new, recently updated; search by name, pack or id. Mods without Workshop data get a category guessed from their contents (dashed label), and you can set your own categories and notes per mod.

**Launching**
- **Proton, direct** (Linux default): runs `proton waitforexitandrun Warhammer3.exe used_mods.txt;` with the Proton build and prefix Steam uses for the game (read from `config.vdf` / `compatdata`).
- **Through Steam**: `steam -applaunch 1142710 used_mods.txt;`, together with a Steam launch option (copy button in Settings) that replaces CA's launcher with `Warhammer3.exe`.
- **Direct** (Windows): starts `Warhammer3.exe used_mods.txt;` in the game folder.
- Before writing, a dialog shows what changes (+/−), which missing packs are left out, and whether another program changed the file since Warloader3 last wrote it. The previous file is backed up (last 20 kept).
- Refuses to launch while the game is already running.

![Issues](docs/issues.png)
![Conflicts](docs/conflicts.png)

## Install

### Arch Linux (PKGBUILD)

```bash
git clone https://github.com/TheMagistrateofMordor/Warloader3.git
cd Warloader3/packaging/aur
makepkg -si
```

The package uses the system `electron` and installs `warloader3`, a desktop entry and icons. While the repository is private, `makepkg` needs git access to it (for example `gh auth setup-git`).

### From source (any distro, Windows)

```bash
git clone https://github.com/TheMagistrateofMordor/Warloader3.git
cd Warloader3
npm install
npm start
```

`npm run dist` builds an AppImage and a tarball, `npm run dist:win` a Windows installer and portable exe (electron-builder).

### Headless check

```bash
npm run scan
```

Scans the install and prints the issues and the biggest conflicts. It reads only; nothing is written.

## How it finds things

| What | Where (Linux) |
|---|---|
| Steam | `~/.local/share/Steam`, `~/.steam/steam`, Flatpak and Snap locations; all libraries from `libraryfolders.vdf` |
| Game, build id, version | `steamapps/common/Total War WARHAMMER III`, `appmanifest_1142710.acf`, version resource of `Warhammer3.exe` |
| Workshop mods | `steamapps/workshop/content/1142710/<id>/*.pack` + preview image; `appworkshop_1142710.acf` for size / update time |
| Local mods | non-vanilla packs in `data/` (vanilla = listed in `data/manifest.txt`) |
| Proton | `CompatToolMapping` in `config/config.vdf`, `compatibilitytools.d`, `steamapps/common/Proton*` |
| Logs, crashes, saves | `compatdata/1142710/pfx/drive_c/users/steamuser/AppData/Roaming/The Creative Assembly/Warhammer3` |
| Paths in `used_mods.txt` | Wine drive letters from the prefix's `dosdevices` (e.g. `S:` → `~/.local/share/Steam`), `Z:` as fallback |

On Windows the same is read from the registry (`SteamPath`) and `%APPDATA%`. Paths can be overridden in Settings.

Packs are read with a small PFH5/PFH4 reader (`src/core/pack.js`): header, dependency list and file index, plus the first bytes of every DB table (zstd-compressed vanilla entries included). Results are cached per pack by size and modification time, so a rescan of ~250 mods and ~270 game packs takes well under a second.

Warloader3's own data lives in `~/.config/warloader3` (profiles, settings, `used_mods.txt` backups) and `~/.cache/warloader3` (pack and Workshop cache).

## Roadmap

Ideas for next versions, roughly by value:

1. **Crash bisect.** When the game crashes on start, split the enabled set in half and relaunch, guided, until the culprit is found. Uses `crash_report/*.mdmp`, `logs/no_clean_exit` and the start time against the crash time.
2. **Continue campaign.** CA's launcher starts saves with `game_startup_mode campaign_load "<save>" ;`. Offer *Continue* with the newest save, and warn when the save was made with a different mod set.
3. **Save-game safety.** Back up the save folder automatically before launching with a changed mod set.
4. **Row-level DB conflicts.** Today conflicts are file-level. With RPFM schemas, detect the same primary key in different table files (the silent kind of conflict).
5. **Workshop actions.** Open/subscribe missing dependencies straight from the issue, read *Required items* of each Workshop item, import a Workshop collection as a profile.
6. **History & restore.** A timeline of written mod lists (backups already exist) with diff and one-click restore; compare two profiles side by side.
7. **Log viewer.** `lua_mod_log.txt`, script error logs and mod logs in the game folder, filtered per mod, plus `modified.log` versus the profile ("the game did not load X").
8. **Pack inspector.** Browse a pack's files, table versions and scripts; open in RPFM.
9. **Native-code allowlist.** Per mod approve or block DLL-loading scripts; offer to remove orphaned DLLs from the game folder (with confirmation).
10. **CLI and tray.** `warloader3 launch --profile "Campaign"` for Steam launch options and scripts; tray icon with quick profile switch.
11. **Profile sharing.** Share a profile as a short code or file including Workshop ids, so a friend can subscribe to exactly that set (multiplayer).
12. **Windows polish & Flatpak.** Test matrix for Windows, Flatpak Steam and multiple libraries; signed builds; AUR publication once the repo is public.

## Nederlands

Warloader3 is een modmanager voor Total War: WARHAMMER III, eerst voor Linux (Steam + Proton) en later ook voor Windows. Hij leest je installatie zelf in: packs, Workshop-mappen, de manifesten van Steam en de logs van het spel. Je ziet per mod de Workshop-naam, categorie, grootte en datum. Met **profielen** bewaar je meerdere mod-sets en wissel je ertussen. De **laadvolgorde** pas je aan met slepen of met automatisch sorteren.

De **compatibiliteitscontrole** waarschuwt voor:
- mods die in de lijst staan maar weg zijn (die laten het spel kort na de start crashen);
- ontbrekende afhankelijkheden;
- verouderde DB-tabellen ten opzichte van de huidige spelversie;
- patches waarvan de basismod uit staat;
- lokaal gewijzigde packs;
- mods die native DLL's laden;
- bestanden die packs van elkaar overschrijven.

Warloader3 schrijft `used_mods.txt` zelf, met een back-up van het vorige bestand, en start het spel zonder de launcher van CA. Daardoor kan niets anders je lijst meer overschrijven.

Installeren op Arch: `cd packaging/aur && makepkg -si`. Vanaf de broncode: `npm install && npm start`.

## License

MIT. Not affiliated with Creative Assembly, SEGA or Games Workshop. Total War and Warhammer are trademarks of their respective owners. Inter font © The Inter Project Authors (SIL Open Font License, `src/ui/fonts/Inter-OFL.txt`).
