# Translating Endless Cues

The app's strings are in [`strings.json`](strings.json), written from the code by `node bin/ec-strings.js`: each
English text, the files it is used in (`where`), its singular when it counts something (`one`), and a note when the
words alone are not enough (`note`). A language's translations are in `locales/<code>.json`, one entry per English
text:

```json
{
  "Save Show As…": "Guardar el espectáculo como…",
  "{name} is missing": "Falta {name}",
  "{n} cues": { "one": "{n} cue", "other": "{n} cues" }
}
```

- A counted string (it has `one` in strings.json) takes an object of the plural forms its language has
  ([CLDR](https://www.unicode.org/cldr/charts/latest/supplemental/language_plural_rules.html): `zero`, `one`, `two`,
  `few`, `many`, `other`; `other` always). Japanese, Chinese and Korean have only `other`.
- `{name}` is filled in by the app: keep every placeholder, spelled the same; put it wherever the sentence needs it.
  A plural form may leave out `{n}` ("una cue").
- A string not in the file is shown in English, so a catalogue can be partial. `node bin/ec-strings.js --missing es`
  lists what is not translated yet; `npm test` checks every catalogue against the code (no stale keys, placeholders
  kept).
- To see the window with every string marked (and find one that was never marked for translation): start the app
  with `EC_LANG=en-XA`.

## Who the app is for, and how it talks

The people using it run sound, light and video for live theatre: stage managers, sound and lighting operators,
designers, students. They know their own trade's words in their own language. Write as the theatre does in that
language, not as software does. The English is plain, short and calm: a label is a few words, a notice a sentence,
no exclamation marks, no "please", no jargon that is not the theatre's own. Keep it that way. The person may be in
the middle of a performance: shorter is better.

Use the familiar or formal form as the language's own good software does (Spanish, Portuguese, Italian: informal
`tú`/`você`/`tu` imperatives are common in apps; French and German: `vous` / `Sie`; Japanese: です/ます forms,
plain nouns for labels; Korean: 합니다/하세요 style; Chinese: concise, no 您 overuse).

## Terms

| English | What it is | Guidance |
|---|---|---|
| cue | one thing the show does on a GO (a sound, a fade, a light change) | Keep the theatre's own word: often "cue" itself (es/it/pt/fr/de: "Cue"; ja: キュー; ko: 큐; zh: 提示点 or Cue as used by QLab's Chinese users: prefer 提示). Be consistent. |
| GO | the button and key that fires the next cue | **Never translate.** Always `GO`, in capitals. |
| cue list | the list of cues | the language's word for list + cue |
| playhead | the cue that GO will fire next | the established term if there is one (de: Playhead), else "next cue" marker |
| Show mode / Edit mode | the app's two modes: running a performance, or editing | translate "show" as performance (not TV show, not "display") |
| show | a production's file: its cues, sounds, settings | the theatre's word for the production (es: espectáculo/función; fr: spectacle; de: Show/Vorstellung — "Show" is fine; it: spettacolo; pt: espetáculo; ja: ショー; ko: 공연; zh: 演出) |
| fade | a level moving over time; a Fade cue | the audio trade's word (often "fade" kept, de: Blende/Fade, fr: fondu) |
| pre-wait / post-wait | wait before / after a cue | |
| continue mode, auto-continue, auto-follow | how one cue leads to the next | |
| bus | a group of sounds mixed together | the mixing-desk word (often "bus") |
| group | a cue holding other cues | |
| target | the cue or file a cue acts on | |
| arm / disarm | a cue made able / unable to fire | |
| panic | stop everything | the established term; keep it short |
| Devamp | a cue that leaves a loop | keep "Devamp" |
| Rig | the equipment page: devices, props, lights | keep or translate as the equipment ("rig" is understood in theatre) |
| prop | a stage prop that the app talks to over Wi-Fi | the theatre's word for prop |
| the assistant, QIRX-G | the built-in AI helper; QIRX-G is its name (a robot puppet) | never translate QIRX-G |
| Endless Cues, Endless Forms | names | never translate |
| OSC, MIDI, MSC, MTC, LTC, DMX, Art-Net, sACN, Web Audio | protocols | never translate |
| ⌘, ⇧, ⌥, ↑, ▸ | key glyphs and menu paths | keep exactly |

## What the English does on purpose

- `…` at the end of a menu item means it opens a dialog: keep it.
- `▸` separates a menu path (`Settings ▸ Audio`): translate the words, keep the arrows; the path must match what that
  language's menus say, so look the words up in this file rather than inventing a new one.
- Curly quotes and apostrophes (’ “ ”): use the language's own typographic quotes.
- A string that is code, an address or a sample message (`/cue/12/start`, `127.0.0.1`, `"note 60"`): keep the code,
  translate only the words around it.
