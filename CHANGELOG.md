# Changelog

All notable changes to blackbook are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.6.1] - 2026-12-09

### Added

- Notices: a bell in the top bar lights up when a version brings an important notice about a problem of earlier versions, with the cause, the fix and the repair. The first notice is about Pack on the device stopping at patches saved by blackbook before 0.6.0, with **Fix Pack** and whether your card is affected. Opened notices stay in the bell to read again.
- **Found an issue** and **Idea** buttons in the top bar open a GitHub form with the version, the system and the browser filled in; nothing about the card is sent.

## [0.6.0] - 2026-12-09

### Added

- Update bar: pointing at **What is new** shows the release notes of every newer version, read from GitHub, newest first.
- Samples: sample folders on the computer as a source (**Library folders ...**, stored in `.blackbook/settings.json`, besides `--library`). blackbook only reads them: play, format and tempo, which files are already on the card, **Not on the card yet**, and **Copy to card ...** by the name scheme.
- Samples: **Rename ...** for the selected samples renames them by the name scheme, each in its folder, with a list of the new names first. Device, type, tags and key chosen in the dialog apply to all, the rest comes from the info of each file; patches and projects follow.
- Audio editor: cue markers (**Add marker** or `M`, drag the flag, **Delete marker**, **Clear markers**) and a loop (**Loop = selection**, drag the L and E handles, **▶ Loop**, **Crossfade** in ms) stored in the WAV as `cue ` and `smpl` chunks, with undo. A Slicer or Shredder takes the markers with From WAV markers; a multisample zone takes the loop with Use edited sample.
- The port of blackbook can be set in `.blackbook/settings.json` (`"port"`, default 8765) for computers where another program uses port 8765. `--port` on the command line still works and wins over the setting.

### Changed

- Audio editor: Save as new file and Use edited sample keep the extra chunks of the original WAV (tempo, root note, markers, loop and others) instead of writing only the audio.
- If the port is already in use, blackbook stops with a message that says how to choose another port, instead of an error from the web server. blackbook does not switch to another port by itself.
- While a backup folder is set but cannot be reached (for example an external drive that is not connected), blackbook writes nothing to the card and shows a bar at the top with **Other folder**. Before, it wrote without a snapshot.

### Fixed

- Pack on the device stopped with "a file couldn't be copied" in projects that use a one-shot or loop patch saved by blackbook: blackbook wrote the empty pads into the patch, and the blackbox turned them into the patch folder. Patches no longer contain them. **Fix Pack** in Projects (a yellow **Pack** marks the affected projects) cleans up those projects and removes the empty pads from existing user patches.
- Choosing another backup folder frees the old one for other blackbook instances.
- Delay and reverb of the preview: changing them, or the mixer, while loops play no longer leaves the loops dry; sounding loops follow delay, reverb, mixer and master level.
- Euclid and Humanize: Cancel also removes the pattern from undo.
- An unloaded track can no longer be edited until Save to card.
- Audio editor: a click on a marker flag is no undo step; errors of undo and redo are shown; 32 bit PCM is kept exactly; 64 bit float files are refused when opened, not when saved.
- Shredder: a note that switches a Toggle slice off no longer leaves an effect chain behind during playback.
- Relink of missing samples also points patches to the chosen file when only the case of the folder differs.
- Merging sample folders with matching names no longer lets two copies get the same new name; a rename never overwrites another file.
- Multisample patches with a zone on an invalid cell give a message instead of a server error.
- Importing samples now runs under the write lock and takes a snapshot afterwards.
- `.blackbook/settings.json` is saved atomically; a damaged file is kept as `.damaged`.
- Smaller fixes: the toast when the card comes back, Esc during a sync, the velocity lane of an empty sequence, the snapshot command releases the backup lock, Clear folder pads skips files it cannot read, the sample info file gets a copy in `backups/` before it is changed.

### Security

- Requests from other web sites are refused, so a page open in the same browser cannot use the blackbook API.
- Snapshot ids and paths from requests are checked: no git options, no `..`.

## [0.5.1] - 2026-12-02

### Fixed

- Tempo analysis of very short files (under about half a second, single hits) failed with an internal server error in the audio editor; such files are now reported as having no clear pulse.

## [0.5.0] - 2026-12-02

### Added

- Rename patches and projects: a user patch folder or a project with its autosave copy gets a new name, and every project and patch pointing into it, tags, sample info and the last loaded project of the device follow.
- Deleting a patch or a project lists every project that uses samples from its folder and offers **Copy to projects, then delete**: each of them gets its own copy in its folder, as Pack does, empty pads pointing to the folder are cleared, then the folder goes.
- Projects, Samples tab: **Relink ...** on a missing sample lists the files of the same name on the card and points the reference to the chosen one.
- Patches: the detail of a patch lists the projects that use samples from its folder, a click opens the project.
- Merge duplicates warns when the kept file lies in a project folder that other projects would then depend on.
- Sample browser in Build and in projects: a small folder tree on top, and per WAV a small waveform with type, device, tags, tempo and key from the sample info; **i** shows format, tempo analysis and notes and offers Edit info. The filter also searches the sample info. Folder listings use the local WAV cache.
- Samples tab: files with the same audio are marked as same name and info, other name or other info in the Info row, and **... where name or info differ** narrows Identical audio only to the groups that still need work.
- Backup: **Clean up ...** keeps only the newest state, **Delete older snapshots ...** in a snapshot keeps it and the newer ones; the kept snapshots keep content, dates and messages, git then frees the space. The card does not change.
- Samples tab: **Merge duplicates** keeps one file per group of identical audio; projects that used another copy use the kept file instead, patches keep their own copy under the name and with the info of the kept file, and copies nobody uses afterwards are deleted with their info moved to the kept file. Also from the Info row of a file.
- Samples tab: a small waveform in every row (click to play). Format, length, audio hash and waveform of each WAV are cached on the computer and read again only when the file changed, so the list opens much faster on a card over USB.
- Waveforms scroll while zoomed in: a scrollbar under the wave (drag it, click beside it to jump), the middle mouse button drags the view, and a selection, marker or edge dragged past the end scrolls along.
- Samples tab: sample info (device, type, tags, tempo, key or note, free notes over several lines) in `blackbook-meta.json` at the root of the card, shown as labels under each name and as filters. **Info** shows format, info, tempo analysis, audio hash and every other file with the same audio; **Identical audio only** lists duplicates whatever their names. **Copy to ...** and **Rename** build names from a name scheme (`TYPE_DEVICE_TAG_TEMPO_KEY_NNN.wav`) with chips for device, type and tags, the tempo from the analysis and the next free number; a copy goes into the folder of the device with its info, patches and projects keep the original, and identical audio on the card is listed first. **Name scheme ...** edits devices, types, tags and the copy folder. Check boxes select samples for **Auto trim**, **Auto gain** or both, written over the originals with every patch and project adjusted.
- Audio editor: **Auto trim** cuts the silence at the start and the end below a threshold (default -60 dBFS), keeps the attack whole and fades the cut end; **Auto gain** brings the loudest peak of the whole sample to -0.3 dBFS (or the level in the field), whatever is selected. The status line shows the peak level. Under the waveform the tempo analysis of the audio as it is in the editor, with the other tempi that fit; a click chooses one and **Beat grid** draws its beats over the wave. The tempo analysis also finds the tempo of files that are not a whole number of beats long (trimmed or cut by hand); before, they were reported as unsure.
- `preview.wav` of a Slicer patch plays its first four slices (up to 0.75 s each) instead of the start of the file; every patch type writes a preview.
- Waveform of a loop pad shows the beats of Beat # as a grid (a stronger line and a number at every bar) and the tempo they give. One-shot pads have Loop (None, Forward, Bidirect) and Fade in Setup, as on the device; they are written to the patch, Preview does not repeat the loop.
- Tempo analysis for loops and recordings: the Setup tab of a loop pad listens to the file and shows its tempo and beat count with the other tempi that fit, and offers it as Beat #. Files without a clear pulse are reported as unsure. In a project, a pad without a tempo in the name also gets the beat count at the project tempo as a guess.
- MIDI CC display: a switch in the top bar shows the CC number of the blackbox under every control that has one, per pad for One-shot and Loop patches and per track for Shredder, Slicer, Multisample and the track mixer; controls without a CC show a dash so the rows stay level.
- Slicer patches: Build has a Slicer type, Edit in builder and Use as template work for Slicer patches, and Slicer tracks in projects have a Slicer tab. A Slicer is one WAV with up to 128 slices; it shares the slice grid and the WAV tab with the Shredder (grid, scan, WAV markers, by hand). The pad editor has the tabs of the Slicer dashboard on the device: Sound (with Poly and Beat #, without Delay and Reverb), Setup (Quant, Seq, Act Slice, Launch, Loop, Sync), Env/LFO and WAV with Seq restart. ▶ and the slice grid play a slice without grains; Loop repeats it, Sync stretches the WAV to the tempo without a change of pitch. Switching between Shredder and Slicer in Build keeps the WAV and its slices.
- Piano roll for Slicer tracks: C2 plays slice 1. Playback follows Quant (a note waits for the next point of the grid), Seq (Forward, Backwards, Random, Stagger move on to another slice with every note), Launch, Loop, Poly and Sync; ▶ Project plays Slicer tracks too, and slices light up in the Slicer tab.
- Multisample patches, complete: in Build and in the new Multisample tab of projects the multisample takes the place of the pad grid. A zone map shows every zone as a box over its keys and velocities above a strip of 128 keys; hold a key to hear the note, click a box or a row of the zone list to select a zone. The pad editor has the tabs Sound (Level, Pitch, Pan, Poly, Filter, Res, Overdrive; no Delay and Reverb, as on the device), Setup (Reverse, Loop None, Forward or Bidirect, Fade, Launch, Interp), Env/LFO and WAV (as on the device): root, key and velocity range, and window and loop points of the zone on the waveform and as numbers. Edit audio works on a zone. Dropping one file named `<set>-NNN-VVV.wav` adds its whole set from the folder. A zone whose file is missing stays as it is, only its ranges can change. Save to card in a project writes only the changed values, adds and removes zones.
- Piano roll for multisample tracks: whole octaves from the lowest to the highest root note, each note plays the zone that holds it, shifted from its root note, with Launch, Loop, Fade, Reverse, Poly, velocity and the track's mixer values. ▶ Project plays multisample tracks too. Keys and zones light up in the Multisample tab while a sequence plays, and edits are heard live.
- Review & save lists changes of a multisample as instrument and zone values, also when zones are removed.
- Projects: Unload on a track card removes the patch and its sequences from the track and leaves the slot empty, after offering to save the track as a patch; undo works and Save to card writes it. Clear seqs removes the notes of all eight sequences of the track; undo works and Save to card writes it.
- Shredder tab in projects: while a sequence plays, each slice lights up in the track color for as long as its note is held, as pads do in the Pads tab.
- Sequencer and piano roll: select several notes with Ctrl+click or Shift+drag (Ctrl+A for all) and change velocity, probability, offset, length or note of all of them at once; dragging one moves all. The arrow keys move the selected notes by one offset (Shift: one step), Delete removes them, Ctrl+C, Ctrl+X and Ctrl+V copy, cut and paste them with all their values. The small buttons < and > after each row name move the notes of that row by one offset.
- Projects: the BPM field is the project tempo. A change marks the project as unsaved and Save to card writes it (`globtempo`, 40 to 250 BPM as on the device); before, it was for listening only.
- Loops at the tempo: loop pads, loop groups and loop tracks in ▶ Project play stretched to the tempo without a change of pitch, as the device does (Build: the BPM of Master FX, projects: the project tempo). The length in beats is Beat #; with Auto the length the device measured, else the nearest power of two. Sync None or Quant Size None keep a loop at its own tempo. The stretch runs on the computer (WSOLA).
- Projects: the Sequences tab of a loop track is the Loop Bank of the device: 16 loops in two rows, click to switch loops on or off, several at once. ▶ Play and ▶ Project play them; while playing, a loop starts or stops at the next boundary of its Quant Size. Loop groups switch on exactly their loops; they sit as eight equal buttons in the columns of the bank, each with the group number on the left and the name without the tempo part in one line. In the Loops tab the pads of sounding loops light up in the track color, as one-shot pads do while a sequence plays.
- Projects: ▶ Project (also Shift+Space) plays the sequences of all one-shot and Shredder tracks together, each in its own length and quant. Each track plays the sequence last opened here or the one selected on the device; another sequence takes over at the end of the pass, and the project keeps playing while you switch tracks.
- Projects: piano roll for Shredder tracks. One row per note (C2 plays slice 1), the note name on a white or black key and the slice name after it, paint, erase, drag in time and pitch, velocity, probability, offset, Euclid, humanize and row tools as in the step grid; the inspector has a Note field. Play runs each slice through the grain engine with Launch (Gate ends with the note) and Poly. The Shredder tab has the sequence transport above the slice grid. Notes are written with `pitch` and without `chan`, as the device writes them.
- Sequencer: drag the right edge of a note to change its length.
- Live changes while listening: every change in the pad or Shredder editor is heard at once on the pad preview, loop groups, running sequences and Shredder slices, including Speed and the slice positions; a changed start, length, reverse or loop starts the pad preview again.
- Shredder patches: Build has a Shredder type and Edit in builder and Use as template work for Shredder patches. A Shredder is one WAV with up to 128 slices, shown as a grid of numbered cells; dropping a WAV on the grid loads it. The pad editor has the tabs of the Shredder dashboard: Sound (with Poly), Grain (Grain Size, Density, Jitter, Speed, Beat Sync and Sync Rate, Detune, Window, Launch, with a graph of grain length and spacing), Env/LFO and WAV. The WAV tab shows the slice markers on the waveform: drag them, add one at the cursor, delete one, divide the file on a grid, scan it for attacks with a threshold, or take the cue markers of the WAV. Review warns above 92 slices (the reach of MIDI notes) and refuses more than 128. ▶ plays the selected slice through an emulation of the grain engine built from measurements of the device. Shredder tracks in projects have a Shredder tab with the same editor; Save to card writes slices and settings into the project and keeps modulation and automation.
- Envelope in the browser: pads, loop groups and sequences play attack, decay and sustain of the pad envelope with the times and curve shapes measured on the device. Release and LFO are still heard on the device only.
- Local clone of the card: with the sync on, blackbook keeps a complete copy of the card in the backup folder (`clone/`) and synchronizes it with the card in both directions. The sync button right of Eject switches the sync on, chooses whether the views work on the card or on the clone, and runs Sync now with a list of copies, deletions and files changed on both sides. blackbook always starts on the card and offers the clone when the card is missing; connecting the card syncs automatically unless a decision is needed. Snapshots are taken before and after each sync.
- Build: a Master FX section below the pads with delay, reverb and tempo for listening, as on the FX screens of the device. It is not saved with the patch (master effects belong to a project) and says so; Load from project takes the settings of a project, Reset goes back to the start values.
- Projects: FX tab with the master delay and reverb of the project and the mixer of each track (level, pan, delay and reverb send). Changes are heard right away, can be undone and are written with Save to card; Load from Build copies the Build settings into the project.
- Delay and reverb in the browser: pads, loop groups and sequences play through an emulation of the device's master delay and reverb, fed by the pad's Delay and Reverb sends and the track sends of the project mixer. In a project the project's master FX, tempo and track level are used; Build uses typical project settings at 120 BPM. The FX button next to Loop in the top bar switches it on and off. The emulation is modelled on recordings of the device output, the reverb only approximately, and the tooltips of the FX button and the Delay and Reverb controls say so. Envelope and LFO are still heard on the device only.

- Filter, resonance and overdrive in the browser: pads, loop groups and sequences play through the pad filter (low-pass or high-pass with resonance) and the overdrive of the device, in its order, from curves measured on recordings of the device output. They belong to the pad sound and play also with the FX button off.

- Projects: the Pads tab of a one-shot track has a transport above the pads (Play and Stop, also Space, tempo, metronome, sequence slots), and each pad lights up in the track color when it sounds, so pad settings can be changed while the sequence plays.

- Projects: Save patch on each track card saves the track as a user patch, as Save Patch on the device: sound, pads and sequences, the samples copied into the patch folder, a preview. An existing user patch can be overwritten; its files stay. Before Change patch replaces a track, blackbook asks whether to save it first.

### Changed

- Sample browser: the folder tree is taller and stays in place while the file list scrolls; a click on a folder name or its arrow shows the folder and opens it.
- Samples tab: the uses column shows the number of projects and patches instead of every name; hover for the names, Info lists them.
- Master FX (Build and the FX tab of projects): Delay and Reverb are panels like the sections of the pad editor. Each control has its name and unit on one line, so the knobs of both panels sit on one level; the switches of the delay (Beat Sync, Ping Pong, Filter) are below its knobs, and the note value of a synced delay shows in full.
- Shredder: Delay and Reverb are gone from the Sound tab. A Shredder has no pad sends on the device; it reaches the master effects only through the track sends of the mixer. Values in existing files stay as they are.
- Envelope graph in the pad editor: times rise with the cube of the value as on the device (attack 20 % is 72 ms, not 1.8 s), and attack, decay and release follow the measured curve shapes instead of straight lines.
- Browser playback: the pad level plays silent at -60 dB and below and at +11.25 dB at the top value of +12 dB, as on the device. Delay feedback 100 % repeats the echoes without end until playback stops (Esc), as on the device.
- Pad editor, Master FX and mixer: every value is an encoder with name and unit above and the value below, instead of a slider. Drag, mouse wheel and arrow keys change it (Shift finer); the drag covers the whole range in 160 to 400 pixels depending on its number of steps. The value can still be typed and dragged, double click resets it. The Sound tab groups its controls into Voice, Filter & Drive and Sends; the Env/LFO tab into Envelope (Attack, Decay, Sustain, Release, Velocity in one row under the envelope graph) and LFO (Shape, Rate, Depth, Beat Sync, Restart under the LFO graph). The LFO controls are named Shape, Rate and Depth.
- Browser playback follows the measured curves of the device: pad and track pan keep the level on the pan side and lower the other channel (centered sounds were 3 dB too quiet), all sends follow (percent - 100) × 0.4 dB, the first echo has the level of the dry sound, Ping Pong echoes the left input after 1, 3, 5 delay times and the right input after 2, 4, 6, the delay filter is a band pass of the set width, Damping 100 % shortens the whole reverb tail, and the master level of a project applies to everything.
- Projects: a track whose patch folder is no longer on the card shows its name in red on the track card.
- Projects: missing samples in the Samples tab are listed first and in red. A tag says whether the whole patch folder was deleted ("patch deleted"), another folder is gone ("folder gone") or only the file ("missing"); a note above the list names each deleted patch and the tracks that used it. With one track shown, a hint names missing samples of other tracks and switches to all tracks; "missing" in the project head opens the list.
- Pads are numbered as on the device: pad 1 top left, pad 16 bottom right (before: pad 1 bottom left). This applies to the pad grids, the pad editor, Review, the step sequencer (rows now start with pad 1, top left) and loop groups (group n follows pad n of the top row).

### Fixed

- Sample browser: small waveforms of a folder loaded while Build was hidden stayed empty until the list was drawn again.
- Backup: `blackbook-meta.json` (sample info) is part of every snapshot, also with an existing backup configuration.
- Samples tab: the counts in the folder tree follow the filters (recordings only, unused only, project, search) instead of always counting every sample.
- Changing pad settings while a pad or sequence plays no longer clicks: cutoff, resonance, overdrive, level, pan, sends and pitch glide to the new value, and switching the filter type, overdrive on or off, or the envelope crossfades.
- Editing a multisample patch with a missing sample removed that zone from the patch; the zone now stays with its file and window.
- Shredder tracks with Launch Toggle: a note in a sequence switches the Shredder on and the next note switches it off, as on the device. Before, every note played to the end of its slice, with Play Thru to the end of the file, and sounded endless.
- Sequences with Snap off are read and written as the device does: ticks per quarter note and steps of 1/16, whatever Step Len says. Before, such a sequence was written in ticks per step and played four times slower on the device, and sequences recorded on the device with Snap off showed squeezed into the first steps. Step Len is locked while Snap is off, and switching Snap keeps every note at its time.
- Top bar: with the new FX button the controls ran into the view tabs on windows around 1400 pixels wide, and below 1050 pixels the view tabs ran into the app name. Controls and view tabs now always keep their width, the app name gives way first, the volume slider and the PID are hidden below 1200 pixels, the GitHub and Ko-fi links below 1050 pixels, and below 860 pixels the page scrolls sideways.

## [0.4.0] - 2026-11-30

### Added

- Build: loop patches. 16 pads with the settings of the device's loop dashboard: Sound (level, pitch, filter, resonance, pan, overdrive, delay, reverb), Setup (Launch, Loop, Quant Size, Sync, Beat #), Env/LFO and a WAV tab. Beat # can be taken from the tempo in the file name. Up to 8 loop groups with name, loops and launch quantization, each playable together. Loop patches from the card can be edited in place or used as a template.
- Log: the page icon in the top bar shows what blackbook did, with times and errors (file `.blackbook/blackbook.log`).
- Saving a patch shows the current step and a progress bar; the buttons stay locked until the card has everything.
- Review lists what changes compared with the patch on the card or the template, per pad and setting.
- Build: New button for an empty builder; each patch type has its own color; a green play sign on the pads that sound, also during a loop group preview.
- Number fields: the first click marks the whole number, so typing replaces it.
- Projects: the Loops tab edits the loops and loop groups of a loop track, with the same pad editor as Build.
- Pads: Ctrl+click and Shift+click select several pads; a change in the pad editor applies to all of them, settings that differ are marked. Beat # can be set from the file names of all selected loop pads at once.
- Pads: dragging a pad with Ctrl held copies it instead of moving it.
- Pads: Tab and Shift+Tab in the pad grid or pad editor go to the next or previous pad and keep the same control focused.
- Preview switch in the top bar (speaker, next to Loop): on, a click on a sample or pad plays it; off, a click only selects. It replaces the Preview checkbox of the sample browser and now covers the pads too.
- Build shows the template or the edited patch as a small chip next to Review & save instead of a banner.
- Build uses one width for all its parts (head, pads, pad editor, loop groups, tags), centered on wide screens; Review & save sits at the right edge. The type switch shows Slicer and Shredder greyed out as planned types.
- Delete a user patch (Patches tab) or a project with its autosave copy (Projects). blackbook lists what goes and who still uses it, takes a snapshot before and keeps a copy in the local backup folder. Factory patches are never deleted.

### Fixed

- Clicking Write to card again while a save was still running started a second save that could leave the new patch without some of its samples. Writes to the card now run one at a time.
- Review called the patch's own settings "track"; they are now listed as "patch", the name as "name".
- Clicking quickly through pads could leave a preview playing that could not be stopped; the last click now always wins and every sounding pad shows its play sign.
- Ctrl+drag of a pad moved it instead of copying on some systems.
- Selected pads of a multi-selection now all look the same; the pad clicked last showed no frame until the next click. Ctrl+click and Shift+click stop the running preview.
- Delete buttons for patches and projects are locked while they run.
- Edit in builder and Use as template are locked while the patch loads, a second click no longer loads it twice.
- Review and save were slow with long loops: preview.wav is now made from the start of each file only, and Review no longer renders it.

## [0.3.1] - 2026-11-27

### Added

- Samples tab: every WAV on the card with the patches and projects that use it, with a folder tree on the left. Filters for recordings and unused files, search, place and sort. Play, Edit wave, Rename and Delete (unused files only) right there.
- Projects: Change patch on a track card loads another patch into the track, as on the device; + Add patch fills an empty track slot. Patch chooser with search, type filter and preview. Sequences (same track type), MIDI channels and routing of the track stay.

### Fixed

- Samples play from memory: the whole file is loaded before playback, so crackles from a slow card read during playback are gone.

## [0.3.0] - 2026-11-27

### Added

- Audio editor for samples on the card: **Edit** next to every sample in the patch list and in the new sample list of a project. **Save as new file** writes `<name>_edit.wav` next to the original (factory samples go to `Samples/Edited`). **Overwrite original** replaces the file and first lists every patch and project that uses it; start, length, loop and slice positions there move with the edit, as do cue and loop points inside the WAV. The `.wav.pk` cache file is deleted. Factory samples are never overwritten.
- After "Save as new file" in the audio editor, blackbook offers to use the new file in every patch and project that uses the original.
- Rename samples on the card from the Patches tab, the samples of a project or the audio editor. Every patch and project that uses the file is updated; blackbook lists them before renaming. The buttons next to a sample are now "Edit wave" and "Rename".
- Projects: click a project to see its tracks, sequences and samples. Play samples and open them in the audio editor. The samples tab shows the selected track or all tracks, with a bubble in the track color naming the track.
- Step sequencer for one-shot tracks in projects: one row per pad, one column per step, eight sequence slots. Velocity, probability, offset and length per note; name, step length, step count (or Open), quant size and snap per sequence. Play loops the sequence with the pad sounds. Save to card writes only the changed sequences into project.xml.
- MIDI in and MIDI out channel per track in projects.
- Project list with search, sorting (name, last change, tempo) and filters (track type, autosave copies, missing samples). Each project shows its tracks as color bars with type icons.
- Pads tab in a project: edit the pads of a one-shot track right in the project with the pad editor and sample browser from Build. The pads are drawn compact there.
- Sequencer: drag notes sideways on a grid down to 10 ticks and up or down to another pad. With Snap off notes can sit up to half a step off the grid.
- Sequencer: the "Drag grid" for moving notes is remembered per project.
- Sequencer: the offset of a note is shown as on the device, -47 to +47, instead of in ticks.
- Sequencer: an LED per pad lights up in the track color when the pad plays. Click mutes the pad for listening, Ctrl+click solos it; nothing of it is saved.
- Sequencer: playback repeats on the Quant Size boundary as the device does, and a hint warns when Quant is longer than the sequence (for example 2 bars for a 1 bar sequence, which plays a bar of silence), with a button for the fitting Quant. Notes beyond the last step are shown with a button to remove them, also in the ⋯ menu.
- Euclidean generator per pad in the sequencer, opened with a small ring-of-dots icon.
- Sequencer: paint notes by dragging, remove them by dragging with the right mouse button. Velocity lane under the grid. Row tools on right-click (shift, copy, paste, clear, humanize, quantize) and sequence tools in a menu (copy, paste, clear, humanize, quantize). Space plays and stops. Metronome for listening with its own volume. Humanize per pad with an intensity from 1 to 10.
- Undo and redo for sequence, pad and MIDI changes in a project: buttons next to Discard, Ctrl+Z and Ctrl+Shift+Z, up to 100 steps. Each pad has its own settings; opening the generator changes nothing until a value is changed or Apply is clicked. Presets for common patterns: 4/4, Offbeat, Backbeat, 8ths, 16ths, Tresillo, Cinquillo, Bossa, 7 in 16, Clear.
- Number fields can be changed by pressing and dragging up or down, with a vertical slider next to the field. Fields with few values move slower, so they do not jump.
- Double click on a field sets its default, a second double click brings back the previous value: sequence settings, note values, Euclid and pad parameters.
- Project cards show tempo, references and missing samples as icons in fixed columns.

### Changed

- Projects is the first tab, with the projects listed on the left. The tracks of a project look like the Tracks screen of the device: track colors, type icons, sample count, and a Config box with the MIDI channels.
- Library is now called Patches, as on the device.
- The top bar no longer lets the volume slider overlap the tabs in windows narrower than 1400 pixels.
- On very wide screens the UI keeps a width of 1680 pixels and sits in the middle. Pads and pad editor are at most 960 pixels wide, so the sound settings stay in two columns below the pads. The project detail is one centered column: header, tracks, tabs, sample browser, pads and pad editor share the same edges, with space between pads and pad editor.

### Fixed

- Audio editor: playback works again after Trim or Delete when the cursor was behind the new end.
- Audio editor: up to 32 edits can be open at a time before the oldest expires; an expired edit says what to do.
- Playing a sample after it was overwritten plays the new audio instead of a cached copy.
- Sequencer: Humanize, Euclid and the row and sequence tools leave notes beyond a shortened step count alone instead of pulling them to the last step.
- Sequencer: choosing another pad deselects the note of the previous pad, so it is not edited by accident.
- The sample browser keeps its own folder in Build and in the Pads tab of a project.
- A dialog that opens right after another one is no longer cancelled by the late close of the first.
- Sequencer: the LED has a larger click area, so mute and unmute work reliably also while stopped. A muted pad shows a grey ring with M, like the M badge on the device.
- Sequencer: opening the Euclid generator no longer highlights the Humanize button of the same pad.
- Sequencer: pad names have more room, and rows without a sample keep the same indent as the others.
- After an update or a restart the browser always loads the current page and scripts instead of an older cached copy.
- Sequencer playback picks up changes ahead of the playhead in the same pass instead of the next one.
- Switching to another project opens its Sequences tab.

- Tracks of a project are numbered as on the device. The order in project.xml differs from the track positions.

## [0.2.0] - 2026-11-26

### Added

- One-shot pad editor with all pad settings of the device in four tabs: Sound (level, pitch, filter, resonance, pan, overdrive, delay, reverb), Setup (reverse, launch, poly, choke group, interpolation), Env/LFO (ADSR, velocity, LFO shape, depth, rate, beat sync, restart) and WAV (start and length).
- Audio editor: trim, delete, silence, fade in and out, reverse, gain and normalize with undo and redo, zoom down to single samples, playback of the selection. Snap to zero puts every edge on a zero crossing, so cuts do not click. The edited sample goes onto the pad and into the patch folder when the patch is saved; the original stays untouched.
- Waveform in the WAV tab of a one-shot pad: drag start and end of the part the pad plays.
- Pad preview: clicking a pad or its play button plays it with level, pitch, pan, reverse, start and length. Filter, resonance, overdrive, envelope, LFO and the effect sends are not emulated and are heard on the device only.
- Envelope and LFO graphics in the Env/LFO tab. The envelope times follow the device manual, the curve shape is an approximation.
- Pads: drag a pad onto another pad to move it, a filled pad swaps places. Copy, Paste and Clear as on the device (also Ctrl+C, Ctrl+V, Ctrl+X); Clear keeps the pad in the clipboard, Paste brings it back.
- Eject at the top right: writes everything to the card and ejects it through the operating system, so the blackbox can be unplugged or leave microSD mode safely.
- Restart and stop buttons at the top right, so blackbook can be controlled without a terminal window. The version at the top left shows the process id (PID), and the red "restart needed" hint restarts blackbook when clicked.
- Header: loop switch and volume slider for all playback. Card state and eject are icons: green connected, red not connected, grey ejected.
- Sample browser: play and stop button in every row, and a Preview switch to stop rows from playing when clicked.
- Pad editor and audio editor show the full path of the sample.
- Restoring a single WAV from the backup explains that only the file comes back and lists the patches and projects that use it, with a note when the length no longer fits.
- Backup events are collapsed, scrollable and filterable, so the snapshot history stays in view.
- The backup folder is locked to one running blackbook. A second instance, for example on another computer sharing the folder through sync, gets a clear message instead of writing to the same backup.

### Changed

- All one-shot pad settings are confirmed on the device; the ? marks are gone. New pads get `velscreentrig="100"` like pads saved on the device.
- The edit notice in the builder appears once when a patch is loaded: Keep editing, Save as new patch instead, or Discard and start empty. After a save the editing continues without asking again.
- Sliders run the full width without a box around them; number fields fit values like -24.00.
- The header adapts to narrow windows. Playback stops with the play buttons or Escape; the stop button in the header is gone.
- Starting a new build shows the sample browser at the top of the card.
- Restoring from the backup asks in a blackbook dialog instead of a browser dialog.
- New icon in the top bar, the help, the browser tab and the README.

### Fixed

- A pad whose file on the card is shorter than the patch expects (for example after restoring a WAV) no longer blocks saving: start and length are shortened to the file and blackbook says so.
- After every change to the card, blackbook writes all cached data to the card, so removing it right after a save no longer leaves an empty patch.xml.
- A patch with an empty or damaged patch.xml shows an explanation instead of "Internal Server Error".

## [0.1.3] - 2026-11-26

- No changes to the program.

## [0.1.2] - 2026-11-26

### Changed

- blackbook starts right away, also without a card, and shows the address to open in the browser. A blackbox card that is connected later is picked up by itself.

### Fixed

- Installations from a ZIP show their version next to "blackbook" in the top bar and in the window title. Before, the place stayed empty because there is no git commit to show.

## [0.1.1] - 2026-11-26

### Changed

- The backup folder can no longer be inside the blackbook folder, where an update or a new installation could delete it. The folder picker refuses it, and the Backup tab warns about an existing backup there.
- Updates only replace files that changed, and replace them in one step, so a running start script is not disturbed.

## [0.1.0] - 2026-11-26

First public, very early version.

### Added

- Library of factory and user patches with type filter (One-shot, Multisample, Loop, Slicer, Shredder), tag filter and search by name or tag. User patches are listed first, each row shows source, name and type.
- Audition of samples and `preview.wav`.
- Tag editor for user patches, writes `UserPatches/patchindex.xml`.
- Patch builder for one-shot kits (16 pads) and multisample instruments by drag and drop, with key and velocity mapping from file names and a generated `preview.wav`.
- Editing of user patches in place. Only the settings the builder handles change; sequences, modulation and unknown parameters stay untouched. Pads the device never used get new cells.
- Any one-shot or multisample patch, also factory patches, as template for a new user patch.
- Drag and drop of WAV files and folders from the file manager.
- Project overview with missing references and unused WAVs.
- Backup of the card with git snapshots, history, diff and restore of files, folders or everything. Snapshots are taken when the card is connected and before and after blackbook writes; a change of `bb2-stng.mml` alone creates no snapshot.
- Welcome dialog on the first start with backup setup: suggested folder `blackbook-backup` in the documents folder, folder picker, initial snapshot.
- Start scripts `start.sh`, `start.bat` and `start.command`. The first start sets everything up inside the blackbook folder; Python is downloaded privately when missing. On Windows the official portable git (MinGit) is downloaded when git is missing, on Linux and macOS the start script offers the installation.
- Automatic detection of a mounted blackbox card.
- Update check against GitHub releases with in-place update and restart prompt.
- Dark and light theme, built-in help, Ko-fi and GitHub links, running version in the top bar with a restart hint after code changes.

[Unreleased]: https://github.com/nightanvil/blackbook/compare/v0.6.1...HEAD
[0.6.1]: https://github.com/nightanvil/blackbook/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/nightanvil/blackbook/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/nightanvil/blackbook/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/nightanvil/blackbook/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/nightanvil/blackbook/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/nightanvil/blackbook/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/nightanvil/blackbook/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/nightanvil/blackbook/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/nightanvil/blackbook/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/nightanvil/blackbook/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/nightanvil/blackbook/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/nightanvil/blackbook/releases/tag/v0.1.0
