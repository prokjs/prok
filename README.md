# Prok

A free rhythm duel game where you bring your own songs.

**Prok is a fan-made project, built because I love Gitaroo Man.** It is not made, endorsed or sponsored by Koei Tecmo,
iNiS or anyone else connected with that game. It contains none of its code, art, music, characters or other files.
"Gitaroo Man" belongs to its owners and is named here only to say what inspired this.

## Run

You need [Node.js](https://nodejs.org) 24 or newer.

```
npm install
npm start
```

## Songs

No music comes with the game. You supply a **music or video file**. A video does not have to be a music video: any
video with sound works, and it plays behind the game.

- **From music or video:** drop an `.mp3`, `.ogg`, `.wav`, `.flac`, `.m4a`, `.mp4`, `.webm`, `.mkv`, `.avi` or `.mov`
  on the song list. Name the file `Artist - Title`. The game follows the beat, even where a recording drifts, and
  separates the lead (voice and melody) from the drums. As the original charts follow the guitar and the rival, line
  turns play the lead and guard turns play the drums. Notes go only where something is heard. Harder levels add the
  small beats (16ths and triplets), long notes last as long as the lead does, and the line turns with the tune.
  **Translate again** listens to the song afresh.
- **From osu!:** drop an `.osz`. Every difficulty is translated. Only hit times and hold lengths are used.
- **Attack and guard turns** change where the song does. The game estimates the intro, verses, pre-chorus, chorus,
  bridge and outro from the audio: you attack on the chorus and guard into it, verses trade turns, and the song closes
  on Harmony and End. The estimate is not always right.
- **By hand:** **New song**, untick **Make beats from the audio**, enter the BPM, and the editor opens. The editor
  lists its own controls.
- **Sharing:** **Share…** writes a `.prok` file; other players drop it onto their song list.

Translated and detected songs get four variations per difficulty (Classic, Duel, Virtuoso, Overdrive), each with two
sides of the same song: where Side A attacks, Side B guards. **Translate again** makes new ones and keeps your
hand-made charts. As in the original, some presses are chains: several bars played with one press, the line turning
a corner at each joint.

**Seeds:** the results screen shows a seed such as `P1-482913077`. Someone with the same song file and the same version
of Prok presses **Enter seed** on that song, pastes it, and plays the same difficulty, variation and side to get your
exact chart. Hand-made charts have no seed; send those with **Share…**.

### Why there is no "paste a YouTube link" button

I had one and removed it for copyright reasons. Downloading from YouTube goes against YouTube's Terms of Service, and
publishing a tool that does it risks a takedown of the whole project. Use a music or video file you have the right to
use instead.

## Playing

| | Gamepad | Keyboard | Mouse |
|---|---|---|---|
| Follow the line | left stick | arrows / WASD | point from the centre |
| Strum | any face button | Z X C V, Space | click |
| Guard | d-pad or the face button on that side | arrows / WASD / K L J I | — |
| Pause | Start | Esc | |

F11 toggles fullscreen. Frame rate (30 / 60 / 120 / 144 / 165 / 200 / 240 / uncapped), audio offset, scroll speed,
aim leniency, no-fail and autoplay are under **Settings**. **Tutorial** walks through every stage.

- **Intro:** no input.
- **Charge:** follow the line and strum to fill your life. Misses cost nothing.
- **Attack:** hits drain the rival, misses drain you.
- **Guard:** press the side each mark flies in from.
- **Harmony:** long sustained phrases.
- **End:** finish the rival; misses cannot hurt you.

You clear a song by reaching the end with life left.

## Legal

- **Your files are your responsibility.** Only import music, videos and beatmaps you are allowed to use. A shared
  `.prok` file contains the song and video inside it, so do not pass on material you have no right to distribute.
- **osu!** is a trademark of ppy Pty Ltd. Prok is not affiliated with it. It only reads beatmap files you provide.
- **Art** in `assets/` was generated with an AI image model; the prompts are in [`assets/README.md`](assets/README.md).
  The app icon is the exception: plain shapes and lettering.
- **Rights holders:** if you believe something here infringes your rights, open an issue on this repository and it will
  be looked at and removed where appropriate.
- **No warranty.** The code is under the [MIT License](LICENSE).
- **Third-party software** is installed by `npm install` and is not part of this repository. It includes Electron (MIT),
  fflate (MIT) and FFmpeg via `ffmpeg-static` (GPL). If you distribute a packaged build, you have to meet FFmpeg's GPL
  terms.

## Development

```
npm run check   # typecheck
npm test        # parser, translator, beat detection, judging, editing, library, tutorial
```

| Path | Contents |
|---|---|
| `src/core/` | chart format, osu! parser, translator, beat detection, judging, editor operations, tutorial |
| `src/main/` | Electron window, song library, media conversion |
| `src/renderer/` | menus, gameplay, editor |
| `assets/` | generated gameplay art |
