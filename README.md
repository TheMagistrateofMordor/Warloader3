<p align="center"><img src="assets/icon.svg" width="96" alt=""></p>

<h1 align="center">Warloader3</h1>
<p align="center"><b>Mod manager for Total War: WARHAMMER III.</b><br>Built for Linux (Steam + Proton) first; Windows support is designed in.</p>

![Load order](docs/load-order.png)

Warloader3 reads your installation directly (packs, Workshop folders, Steam's own manifests and the game's logs), shows every mod with its Workshop name, category, size and update date, and tells you **what is likely to break before you press play**. It writes `used_mods.txt` itself and starts `Warhammer3.exe` without CA's launcher, so your load order is never overwritten behind your back.

## Features

**Profiles**
- Any number of named mod sets (enabled flag + load order per mod), switch with one click.
- On first start your current `used_mods.txt` is imported as the profile *Imported*, so nothing is lost.
- New / duplicate / rename / delete.
- **Export and import**: one profile or all of them as a JSON file (load order, pins, Workshop ids and titles), or import any `used_mods.txt`. Importing on another PC lists the enabled mods that are not installed there, each with a button to its Workshop page.
- **Import a Workshop collection**: paste the link of a Steam Workshop collection (nested collections included) and get a profile with its mods. The ones you have are enabled; the others are remembered and enabled as soon as Steam has downloaded them (Warloader3 rescans when you come back to its window). *Open the collection in Steam* takes you to the page with *Subscribe to all*. Removed or private items are reported and left out.
- Newly installed mods are added to every profile as disabled and marked **NEW**.

**Load order**
- The table shows small cached thumbnails (`~/.cache/warloader3/thumbs`) instead of the full Workshop previews, which keeps Warloader3's own memory use low while the game runs; animated GIF previews are shown as Steam's still copy.
- **Auto-sort (on by default)** keeps the list in the recommended order after every change:
  1. alphabetical, the convention mod authors name their packs for (`!` sorts first and wins);
  2. a patch whose name extends its base mod's name (`…_compat`, `…_patch`, `…_fix`, `…_english`) directly above that base, so the patch wins the files they share;
  3. every declared dependency directly above the first mod that needs it (the game does that at load time anyway);
  4. disabled mods alphabetically below the enabled ones, missing packs last.
- **Your own position per mod**: click the number in front of a mod (or press `Enter`), type a position, done. With auto-sort on the mod is *pinned* (◆) at that position and everything else is sorted around it; leave the field empty to unpin.
- Keyboard: `Ctrl+↑` / `Ctrl+↓` move the selected mod one place, `↑` / `↓` change the selection, `Space` switches it on/off, `Ctrl+Z` undoes, `Ctrl+S` saves.
- Drag and drop, *Move to top/bottom*, *Set position…*. With auto-sort on, a dragged mod is pinned where you drop it.
- **A–Z**: plain alphabetical once (turns auto-sort off for a fully manual order).
- Shows where the game itself moves a pack. Checked against `logs/modified.log`: the game loads the list in order, but pulls a mod's declared dependencies in front of it.
- **Sortable columns**: click a column header (On, Mod, Workshop ID, Category, Size, Updated, Status) to sort by it, click again to reverse; `#` goes back to the load order. Sorting only changes the view, never the real order, and is remembered between starts.
- **Right-click menu** on every mod: enable/disable, move to top/bottom, set position, unpin, Workshop page, open folder, copy pack name or Workshop link, enable the dependencies that are off, and *Only this mod (and what it needs)* to try one mod on its own (undo with `Ctrl+Z`).
- **Disk use**: the summary shows the total size of the shown and of the enabled packs; the *Large (≥ 500 MB)* filter finds the big ones.
- **Unused in all profiles**: mods that no profile enables, candidates to unsubscribe. The detail panel lists the profiles that use a mod.
- **Copy list**: the enabled mods in load order with their Workshop links, as plain text (chat, Discord), a Markdown list, or bare Workshop ids, to share a mod set for multiplayer.

**Compatibility checks** (all run on every change)

| Check | Severity |
|---|---|
| Enabled pack missing on disk (unsubscribed / deleted Workshop item). This one crashes the game a few seconds after start; Warloader3 never writes such a pack to `used_mods.txt`. Buttons open the item in Steam to subscribe again, or search the Workshop for the pack | error |
| Declared dependency (from the pack header) not installed or not enabled, with a one-click fix (enable it, or search the Workshop for it) | error |
| Workshop items of the profile (from a collection) that are not subscribed yet, with buttons to open them in Steam | warning |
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

**Workshop categories**: titles, tags (Battle, Campaign, Compilation, Graphical, Overhaul, UI, Units, …) and update times come from Steam's public Web API (`ISteamRemoteStorage/GetPublishedFileDetails`, no key, only Workshop ids are sent; cached for 12 h). Collections are read with `ISteamRemoteStorage/GetCollectionDetails` the same way. Filter on category, enabled/disabled, problems, new, recently updated; search by name, pack or id. Mods without Workshop data get a category guessed from their contents (dashed label), and you can set your own categories and notes per mod.

**Before you play**
- **Continue campaign**: starts the game straight into your newest save (or any save from *History & saves*), the way CA's launcher does it (`game_startup_mode campaign_load "<save>"`). When that save was made with other mods than the profile has now, you are warned first and can switch to exactly the save's mod set. Saves made during a crash-bisect test are flagged. With the *Steam* launch method the save name must not contain spaces (Steam cannot pass them on); the default Proton method has no such limit.
- **Update watch**: on every start Warloader3 compares the Workshop update times with when you last played (the game's own last start, or your last launch from Warloader3; test launches do not count). A banner names the enabled mods that changed, with *Show them*, a pre-flight check, and a crash hunt that only suspects those mods.
- **Pre-flight check**: starts the game with the new mod set, waits until the main menu is up (the game rewrites `lua_mod_log.txt` when its script environment loads; once that file has been quiet for 20 s the menu is up), then closes the game again. A crash dump or an early exit fails the check; with no sign of the menu after 4 minutes (a hang, or a mod set without script mods) Warloader3 asks you whether the menu came up. The launch dialog shows whether the current mod set passed, so start-up crashes are caught before a campaign is loaded with that mod set. The game is closed with a signal at the main menu; nothing is being saved at that point.

**Crash hunt**
- **Crash bisect**: finds the mod that crashes the game in about log₂(mods) launches (8–10 for 240 mods). With *Only suspect the mods updated since you last played* only the groups with a recently updated mod are tested, which takes a few launches instead of ten. Each round Warloader3 writes a reduced `used_mods.txt`, starts the game, notices when it exits and whether a crash dump was written, and asks *crashed or worked?*. Mods that depend on each other (declared dependencies, patches and their base) are always switched together, because disabling half a pair crashes the game by itself. Optional first round without any mods rules out Proton, drivers and game files; the last round confirms the suspect by starting everything *except* it. Progress survives a restart of Warloader3; your profile is never changed until you choose *Disable in profile*.
- **Narrow down within a group**: when the bisect ends on a group of mods that belong together (a framework with its sub-mods, a patch with its base), *Narrow down* tests the group mod by mod in about log₂(group size) more launches. The group is put in dependency order (every mod after the mods it needs), and each test enables the first *n* mods of that order, so a mod is never started without its dependencies. The result names the mod, the mods it needs (which worked on their own), and the mods that need it; *Disable in profile* then switches off only that mod and the mods that depend on it.
- **Two mods that only crash together**: the bisect always ends on one of them, because the other one sits among the mods that already worked. *Test it alone* starts only the found mod and what it needs. If that crashes, it is the cause by itself. If it works, Warloader3 looks for its partner: each round starts the suspect with half of the other mods (mods that already worked together with it are skipped), then a last round with only the two confirms the pair. When the partner is part of a group, that group is narrowed down to the one mod as well. About log₂(mods) + 2 extra launches. You then choose which of the two to disable. If even the pair alone does not crash, the result says so: then three or more mods are involved, or the crash does not happen every time.
- **Crash reports**: every `crash_report/*.mdmp` decoded: exception (access violation reading/writing/executing), the module and offset, a plain-language hint (*null pointer: usually a mod referencing a database record that does not exist*, *code outside every module: usually a broken hook from a native-code mod*), the mod DLLs loaded at the time, and the mods updated in the 48 hours before.
- **Crash patterns**: dumps are grouped by their signature. The same exception at the same spot in the same module is the same crash; code running outside every module (a broken hook) lands on a new address each time, so those are grouped by exception and kind of access. Each pattern shows how often it happened, when, and which mod libraries were loaded in how many of its dumps.
- **Same crash or another one?** A bisect hunts one crash: the pattern you pick at the start (the newest one is preselected), or else the first crash dump of the hunt. Every crash round is compared with it and marked *same*, *similar* (same exception in the same module, at another spot) or *other crash*. When a round crashes differently, Warloader3 asks before counting it: a different crash is usually another problem caused by a mod in that test, and counting it as the hunted crash can lead the hunt to the wrong mod. When you answer *It worked* while the round left a crash dump, it asks too. You can change the hunted crash at any time; all rounds are compared again.
- After every launch from Warloader3 you get a note when the game exits, with the crash dump if there is one.

**Launching**
- **Proton, direct** (Linux default): runs `proton waitforexitandrun Warhammer3.exe used_mods.txt;` with the Proton build and prefix Steam uses for the game (read from `config.vdf` / `compatdata`), the way Steam does it:
  - **inside the Steam Linux Runtime** the Proton build asks for (`require_tool_appid` in its `toolmanifest.vdf`, e.g. *SteamLinuxRuntime_4* for GE-Proton 11), so Proton gets the libraries it was built for;
  - **with the game's Steam launch options** (Properties → Launch options of the Steam user who signed in last), so `gamemoderun`, `mangohud`, `PROTON_*` variables and other wrappers work as when you start the game from Steam. Warloader3's own launch option for the Steam method counts as `%command%`;
  - **gamemode works inside the runtime**: `gamemoderun` cannot reach gamemoded from inside the container (its library is not there, with Steam too), so Warloader3 registers the game process with gamemoded itself once it is up;
  - **in a systemd scope of its own** (`warhammer3-….scope`), so the game's memory and CPU are not counted as Warloader3's, and closing or restarting Warloader3 never affects the game;
  - **on the NVIDIA GPU of a hybrid laptop**: PRIME render offload, and Vulkan (DXVK) sees only the NVIDIA GPU (`MESA_VK_DEVICE_SELECT=10de:<device>!`; `__VK_LAYER_NV_optimus` does not filter inside the runtime). Launch options that pick a GPU themselves (`prime-run`, `DRI_PRIME`, …) win.

  The runtime, the launch options and the GPU choice can each be switched off in Settings; the Settings view shows the exact command.
- **Out of the game's way**: Warloader3 minimizes itself while the game runs (Chromium then stops painting and slows its timers) and comes back when the game closes; the game check reads `/proc` every 3 s instead of starting `pgrep`.
- **Through Steam**: `steam -applaunch 1142710 used_mods.txt;`, together with a Steam launch option (copy button in Settings) that replaces CA's launcher with `Warhammer3.exe`.
- **Direct** (Windows): starts `Warhammer3.exe used_mods.txt;` in the game folder.
- Before writing, a dialog shows what changes (+/−), which missing packs are left out, and whether another program changed the file since Warloader3 last wrote it. The previous file is backed up (last 20 kept).
- Refuses to launch while the game is already running.
- **Starts Steam first** when it is not running (the game needs the client) and waits until it has signed in. Can be switched off in Settings.
- The game gets a clean environment: what Electron and an AppImage add for themselves (an AppImage puts its own library folder in `LD_LIBRARY_PATH`) is removed, so Proton and Wine load only system libraries.

**History & saves**
- **Mod list history**: every version of `used_mods.txt` that Warloader3 replaced, compared with your current profile (+/−, order). Take one back as a new profile, or write it back exactly as it was.
- **Save-game backups**: when the game starts with a different mod set than last time (and when a crash bisect starts), the newest saves are copied first (3 saves per backup, last 5 backups; both adjustable). A campaign saved with mods that are later switched off often cannot be loaded again, and an autosave made during a test can overwrite the save you care about. Restoring adds a copy next to the existing saves, it never overwrites one.
- **Which mods was this save made with?** Every save records the mods the game loaded, in load order, with their Workshop ids (the `mod_history_block_name` block in the save's uncompressed ESF header). Warloader3 reads that list from the save itself, so it also works for saves made with CA's launcher, before Warloader3 was installed, or on another PC. *Profile from these mods* (on each save and each backed-up save) makes a profile with exactly that mod set in that load order (auto-sort off); mods that are not installed are listed with a button to their Workshop page. *Profile from a save file…* does the same for any `.save` file, Steam Cloud copies (`userdata/<id>/1142710/remote/CLOCKWORKCLOUD-…`) included. Reading the list takes a few milliseconds: the compressed campaign is skipped. Saves written during a launch from Warloader3 also show the profile they were played with.
- **Continue campaign** compares the save's own mod list with your profile, so the warning about other mods works for every save.

**Troubleshooting**: Warloader3 keeps a log (`~/.config/warloader3/logs/warloader3.log`: starts, launches, game exits with crash dumps, save backups, errors); the game's own output of the last launch is in `last-launch.log` next to it. Only one Warloader3 window runs at a time.

![Crash hunt](docs/crash-hunt.png)
![Issues](docs/issues.png)
![Conflicts](docs/conflicts.png)

## Install

### Arch Linux (package)

From a local checkout (works while the repository is private; builds the last commit):

```bash
git clone https://github.com/TheMagistrateofMordor/Warloader3.git
cd Warloader3
packaging/build-arch-package.sh
sudo pacman -U dist/warloader3-*.pkg.tar.zst
```

The package runs on Arch's `electron44` (installed as a dependency by pacman) and installs `/usr/bin/warloader3`, a desktop entry and icons. Uninstall with `sudo pacman -R warloader3`; your profiles in `~/.config/warloader3` stay.

`packaging/aur/PKGBUILD` is the same package built from a release tag on GitHub, for the AUR once the repository is public (while it is private, `makepkg` needs git access, for example `gh auth setup-git`).

### AppImage

`npm run dist` builds `dist/Warloader3-<version>.AppImage` (bundles its own Electron; no install needed, `chmod +x` and run).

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

Warloader3's own data lives in `~/.config/warloader3` (profiles, settings, `used_mods.txt` backups, save backups, logs) and `~/.cache/warloader3` (pack and Workshop cache).

## Roadmap

Ideas for next versions, roughly by value:

1. **Call stacks in signatures.** Walk the crashing thread's stack (with the game's unwind data) so crashes outside every module can be told apart by where they were called from.
2. **Row-level DB conflicts.** Today conflicts are file-level. With RPFM schemas, detect the same primary key in different table files (the silent kind of conflict).
3. **Workshop required items.** Read the *Required items* of each Workshop item, so a missing dependency links to the exact item instead of a search. The public Web API without a key does not return them (`IPublishedFileService/GetDetails` needs a key), so this needs the item page or a user-supplied key.
4. **Log viewer.** `lua_mod_log.txt`, script error logs and mod logs in the game folder, filtered per mod, plus `modified.log` versus the profile ("the game did not load X").
5. **Pack inspector.** Browse a pack's files, table versions and scripts; open in RPFM.
6. **Native-code allowlist.** Per mod approve or block DLL-loading scripts; offer to remove orphaned DLLs from the game folder (with confirmation).
7. **CLI and tray.** `warloader3 launch --profile "Campaign"` for Steam launch options and scripts; tray icon with quick profile switch.
8. **Profile sharing.** Share a profile as a short code to paste in chat (*Copy list* already copies the Workshop links), and subscribe to all missing mods of an imported profile in one go (multiplayer).
9. **Profile compare.** Two profiles side by side: which mods differ, which are in another order.
10. **Windows polish & Flatpak.** Test matrix for Windows, Flatpak Steam and multiple libraries; signed builds; AUR publication once the repo is public.

## Nederlands

Warloader3 is een modmanager voor Total War: WARHAMMER III, eerst voor Linux (Steam + Proton) en later ook voor Windows. Hij leest je installatie zelf in: packs, Workshop-mappen, de manifesten van Steam en de logs van het spel. Je ziet per mod de Workshop-naam, categorie, grootte en datum. Met **profielen** bewaar je meerdere mod-sets en wissel je ertussen.

De **laadvolgorde** wordt automatisch gesorteerd: alfabetisch, patches boven hun basismod en afhankelijkheden boven de mods die ze nodig hebben. Klik op het nummer van een mod om zelf een positie in te typen; die mod blijft dan op die plek staan (◆). Met `Ctrl+↑` en `Ctrl+↓` schuif je de geselecteerde mod een plek op.

**Crash hunt** zoekt de mod die het spel laat crashen. Elke ronde zet de helft van de verdachten uit en start het spel; jij zegt of het crashte. Mods die van elkaar afhangen gaan altijd samen aan of uit. Na ongeveer 8 tot 10 starts blijft de dader over. Is dat een groep mods die bij elkaar horen (een framework met submods, een patch met zijn basismod), dan zoekt **Verfijnen binnen de groep** in een paar extra starts de ene mod die het veroorzaakt. Elke mod gaat daarbij alleen aan samen met de mods die hij nodig heeft. Crasht een mod alleen **samen met een andere mod**, dan test **Test it alone** eerst de gevonden mod op zichzelf. Werkt dat, dan zoekt Warloader3 in ongeveer 8 tot 10 extra starts de partner, en jij kiest welke van de twee uit gaat. De crashdumps van het spel worden ook uitgelezen: wat voor crash, in welke module en welke mods kort ervoor zijn bijgewerkt. Dumps met dezelfde crash worden gegroepeerd tot **crashpatronen**. Tijdens de jacht vergelijkt Warloader3 elke crash met de crash die je zoekt (*same*, *similar* of *other crash*). Crasht een ronde anders, dan vraagt hij eerst hoe die moet tellen, zodat een ander probleem de zoektocht niet de verkeerde kant op stuurt.

De **compatibiliteitscontrole** waarschuwt voor:
- mods die in de lijst staan maar weg zijn (die laten het spel kort na de start crashen);
- ontbrekende afhankelijkheden;
- verouderde DB-tabellen ten opzichte van de huidige spelversie;
- patches waarvan de basismod uit staat;
- lokaal gewijzigde packs;
- mods die native DLL's laden;
- bestanden die packs van elkaar overschrijven.

Warloader3 schrijft `used_mods.txt` zelf, met een back-up van het vorige bestand, en start het spel zonder de launcher van CA. Daardoor kan niets anders je lijst meer overschrijven.

**Geschiedenis & saves**: elke versie van `used_mods.txt` die Warloader3 verving blijft bewaard; je kunt hem vergelijken met je profiel, terugzetten als profiel of terugschrijven. Voordat het spel start met een andere mod-set maakt Warloader3 een back-up van je nieuwste saves. Elke save bevat zelf de lijst met mods waarmee hij gespeeld is, in laadvolgorde en met Workshop-id's. Warloader3 leest die lijst uit de save, ook bij saves die zonder Warloader3 of op een andere pc gemaakt zijn. Met één klik maak je een profiel met precies die mods in die volgorde; mods die je niet hebt staan in een lijst met een knop naar hun Workshop-pagina. *Profile from a save file…* doet hetzelfde voor elk savebestand, ook een kopie uit Steam Cloud. Draait Steam niet, dan start Warloader3 het eerst.

**Voor je speelt**: *Continue* start het spel direct in je nieuwste save, en waarschuwt als die save met andere mods gespeeld is. Bovenaan de laadvolgorde zie je welke mods sinds je laatste speelsessie zijn bijgewerkt; de crash hunt kan dan alleen die mods verdenken. De **pre-flight check** start het spel met je nieuwe mod-set tot het hoofdmenu en sluit het weer, zodat een crash bij het opstarten opvalt voordat je een campagne laadt.

**Starten zoals Steam**: met de methode *Proton, direct* start Warloader3 het spel nu zoals Steam dat doet. Proton draait in de Steam Linux Runtime waarvoor het gebouwd is, je eigen Steam launch options (`gamemoderun`, `mangohud`, `PROTON_*`) worden toegepast, en gamemode gaat ook echt aan. Het spel draait in een eigen systemd-scope, los van Warloader3, en op een laptop met NVIDIA altijd op de NVIDIA-kaart. Terwijl je speelt minimaliseert Warloader3 zichzelf, zodat het niets van het spel afsnoept. De tabel laadt kleine thumbnails in plaats van de volle previews, zodat Warloader3 zelf weinig geheugen gebruikt terwijl je speelt.

**De lijst sorteren en opruimen**: klik op een kolomkop (aan/uit, naam, Workshop-ID, categorie, grootte, datum, status) om daarop te sorteren, nog een keer om om te draaien; `#` zet de laadvolgorde terug. Met de rechtermuisknop op een mod zet je hem aan of uit, verplaats je hem, kopieer je de Workshop-link, zet je uitgeschakelde afhankelijkheden aan of probeer je *alleen deze mod* (met `Ctrl+Z` terug). Het filter *Unused in all profiles* toont mods die in geen enkel profiel aan staan, *Large* de packs van 500 MB en meer. *Copy list* kopieert je actieve mods met Workshop-links, handig om een mod-set voor multiplayer te delen.

**Profielen exporteren en importeren**: één profiel of alle profielen als JSON-bestand, of een willekeurige `used_mods.txt`. Op een andere pc zie je welke mods daar nog ontbreken, met een knop naar hun Workshop-pagina.

**Workshop-collectie importeren**: plak de link van een Steam Workshop-collectie en je krijgt een profiel met die mods. Wat je al hebt staat meteen aan; de rest onthoudt Warloader3 en zet hij aan zodra Steam het gedownload heeft. Met *Open the collection in Steam* abonneer je je in één keer op alles (*Subscribe to all*). Bij een ontbrekende mod of afhankelijkheid open je het item direct in Steam, of zoek je het pack op in de Workshop.

Installeren op Arch (vanuit een lokale kopie van de repo): `packaging/build-arch-package.sh` en daarna `sudo pacman -U dist/warloader3-*.pkg.tar.zst`. Of het AppImage uit `npm run dist`. Vanaf de broncode: `npm install && npm start`.

## License

MIT. Not affiliated with Creative Assembly, SEGA or Games Workshop. Total War and Warhammer are trademarks of their respective owners. Inter font © The Inter Project Authors (SIL Open Font License, `src/ui/fonts/Inter-OFL.txt`).
