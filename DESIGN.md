---
version: 2
name: Oats
description: Local Transcriber's default look, after Granola's oats system — warm cream canvas, white cards, olive accent, quiet hairline frames, serif titles over a system sans, rounded corners, and soft shadows.
source: https://www.granola.ai/ (oats rebrand; proprietary Quadrant / Melange Grotesk are not bundled — the app uses system serif and system sans)

colors:
  page: "#f7f7f2"        # cream canvas behind everything
  paper: "#ffffff"       # cards, inputs, title bars
  panel: "#eaebe5"       # oat windows, tool-screen heads, table heads
  pink: "#e5eacd"        # brand field: page heads, open/hovered rows. Text on it: ink
  pink-deep: "#b2c248"   # dots on the brand field only. Never text
  pink-wash: "#f2f6e1"   # focused input, active transcript line, current model row
  hot: "#5b6f00"         # THE accent: one primary action per screen, REC lamp, slider thumbs, focus ring. Text on it: white
  berry: "#5b6f00"       # accent as TEXT on paper / panel: timestamps, links
  danger: "#c2185b"      # errors and Delete
  ink: "#292929"         # body text
  mute: "#4e4d4b"        # secondary text
  faint: "#5c5a4e"       # placeholders and disabled controls
  rule: "#d5d5d2"        # row dividers and hairline frames
  ink-soft: "#4e4d4b"    # secondary text on a quiet title bar

typography:
  display: { fontFamily: "ui-serif, Georgia, Noto Serif, Times New Roman, serif", fontWeight: 700, transform: none }
  sans: { fontFamily: "Adwaita Sans, Segoe UI, Noto Sans, Helvetica Neue, system-ui, sans-serif" }
  mono: { fontFamily: "JetBrains Mono", fallback: "ui-monospace, Menlo, Consolas, monospace" }
  mega: { family: display, fontSize: "clamp(32px, 4.4vw, 48px)", lineHeight: 1.12, letterSpacing: "-0.025em" }
  timer: { family: display, fontSize: "clamp(56px, 8vw, 88px)", lineHeight: 1.12 }
  h1: { family: display, fontSize: 30px, lineHeight: 1.12 }
  h2: { family: display, fontSize: 22px, lineHeight: 1.15 }
  row-title: { family: display, fontSize: 19px, lineHeight: 1.2 }
  h3: { family: sans, fontSize: 15px, fontWeight: 600 }
  body: { family: sans, fontSize: 14px, lineHeight: 1.6 }
  lede: { family: sans, fontSize: 15px, fontWeight: 500 }
  body-sm: { family: sans, fontSize: 12.5px, fontWeight: 500 }
  label: { family: sans, fontSize: 13px, fontWeight: 600 }
  button: { family: sans, fontSize: 14px, fontWeight: 600 }
  caption: { family: sans, fontSize: 11.5px, fontWeight: 600 }

spacing: { 2xs: 4px, xs: 6px, sm: 8px, md: 12px, lg: 16px, xl: 18px, 2xl: 24px, 3xl: 32px, section: 48px }
radius: { card: 12px, control: 8px, dot: "50%" }
shadow:
  sm: "0 2px 16px #29292940"
  md: "0 2.5px 20px #29292940"
  lg: "0 3.5px 28px #29292940"
  xl: "0 4.5px 36px #29292940"
stroke:
  frame-line: "1px solid #d5d5d2"
  heavy-line: "1.5px solid #d5d5d2"
  rule-line: "1px solid #d5d5d2"
size: { bar-h: 36px, top-h: 52px, control-h: 44px, button: 40px, button-lg: 52px, button-sm: 30px }
---

# Oats

## Overview

A desktop meeting recorder on a warm cream desk. Cards are white, framed in a
hairline, with quiet title bars in the same colour as the card. One oat brand
field heads each screen. One olive accent marks the single thing to do next.
Titles are a system serif in sentence case; running text is a system sans.
Code and logs stay JetBrains Mono.

The theme is user-adjustable (Settings → Appearance): brand and accent can be
swapped as a pair (Granola, Halftone, Sunflower, Harbour, Meadow presets or any
hex), shadow depth scales 0–2×, dots and motion can be turned off. Looks can
also change corners, frames, type and the rest of the palette. Every rule
below is written against the *roles* (`pink`, `hot`, …), not the hexes.

Night, Halftone and the older colour presets remain available as looks.

## Colors

- **Ink on cream and paper.** Body text is ink on page, paper, panel, brand
  and selected. `mute` is secondary text. `berry` is the accent *as text*.
- **Oat = brand field.** Page heads, hovered/open rows, the paused REC cell,
  `mark` highlights.
- **Olive = the one accent.** At most one olive primary action per screen
  (**● Record**, **Stop & save**), plus the REC lamp, focus ring, slider thumbs
  and the danger title bar. Text on olive is white.
- **Panel = tools.** Settings and Calendar heads are panel; so are table heads
  and action bars at the foot of a window.
- **Wash = "this one".** Focused input, active transcript line, current
  model row — always with a 3 px olive inset bar on the left.

## Typography

- Screen titles: `mega`, sentence case, in the page head only.
- Section heads (`h2`): serif 22 px above a group of windows.
- Meeting titles in rows: serif 19 px, one line, ellipsis.
- Everything else is the system sans: card headings 15/600, body 14/400 at
  1.6, labels 13/600, meta 12.5/500, tags 11.5/600.
- Code, logs, timers and tabular figures may use JetBrains Mono.
- Status words are written as checkboxes: `[x] transcribed`, `[ ] not
  transcribed`, `[!] failed`, `[~]` working.

## Layout

- **Desk:** cream page, no dot grid.
- **Nav window** on top (52 px, framed, sticky): brand cell, section links
  (active = oat with a 2 px olive underline), status cells, and at the far
  right the olive **● Record `Ctrl N`** cell — replaced by the **● REC 12:34**
  cell while recording.
- **Content** column max 1408 px for the shell, 1120 px for screens.
- **Footer**: quiet band, `[x]` in olive, the privacy line.
- Rhythm: page head → content 32 px; windows 24 px apart; window body
  16 × 18 px; label → control 8 px; control → hint 6 px; group → group 18 px.
- Phone width: from 820 px down the nav window takes two rows (three at
  320 px), with nothing cut off or scrolling; page heads stack, meeting rows
  drop their tags under the title, no horizontal page scroll.

## Elevation & Depth

Soft ink shadows (`sh-sm`…`sh-xl`). Hover does not jump the element out of
the page. Shadow depth is a user setting (`--sk`).

## Shapes

Cards 12 px, controls 8 px. Title-bar dots, the REC lamp and radio buttons
stay round.

## Components

### Window (`.card`)
1 px hairline, paper body. Its first `strong` / `.model-title` / `.card-title`
is the **title bar**: paper, 36 px, 13 px/600 text, a rule under the bar.
A collapsed section is its title bar only. The danger window's bar is olive.

### Page head (`.page-head`)
Oat field (panel for tool screens: `.is-tool`), hairline frame, `sh-lg`,
48 px top padding, mega title + 15 px lede. Actions sit bottom-right.

### Buttons (`.btn`)
40 px, hairline frame, sans 14/600, sentence case. Hover = oat. Primary =
olive with `sh-sm`, hover = olive. Large = 52 px with `sh-md`. Small = 30 px.
Disabled = faint border + hatched fill. Danger = danger text, hover olive.

### Tags (`.pill`)
1 px hairline, 11.5/600. Source glyphs: ● room mic, ▣ device, ◐ call,
▤ file. Status: `[x]` olive fill (done), oat with a blinking dot (working),
`[!]` olive (failed), `[ ]` olive text (not started).

### Meeting row (`.meeting-item`)
Framed paper row, 76 px: title over a mute meta line, tags, and a 56 px
chevron block. Hover = oat; the chevron turns olive.

### Tabs (`.tabs`)
One framed strip of cells divided by hairline rules; active = oat with a
2 px olive underline.

### Fields
44 px, hairline frame, sans 14. Focus = wash fill + olive focus ring.
Checkboxes are 18 px, checked = olive with a paper inset.

### Recording field (`.rec-hero`)
Quiet window with `sh-xl`; oat source tag; title; olive round lamp + large
timer; **Stop & save** olive.

### Transcript (`.transcript`)
Framed list, rows ruled with `rule-line`; timestamps olive 12.5/600 tabular;
the playing line wash with the olive inset bar; search hits in oat `mark`.

### Toasts
Framed paper with a 3 px left bar (ink for notices, olive for errors), `sh-lg`.

## Do's and Don'ts

### Do
- Frame every box; rule rows inside a box.
- Keep one olive primary action per screen.
- Write statuses as `[x]` / `[ ]` / `[!]`.
- Read every colour from a token; let Appearance re-theme it.
- Keep text ≥ 4.5:1.

### Don't
- Do not fetch fonts from the network.
- Never use faint for running text.
- No emoji; glyphs are the set (● ▣ ◐ ▤ ✚ › ↑).
