<!--
"What to Test" for the next TestFlight build. `scripts/ios-testflight.sh`
sends this to App Store Connect after uploading, so it never has to be pasted
into the web form. HTML comments are stripped; only the prose is sent.

TestFlight shows plain text: no bold, no Markdown. Line breaks and characters
survive, so the structure is made of those — and testers read it in a
notification, standing up, so it is ONE SCREEN, structured, not a wall:

  One line saying what this build is about.

  NEW
  • One feature per bullet, the user's words, what it does for them.

  FIXED
  • One fix per bullet.

  TRY
  • What to poke at, as an instruction: "Open…, then…".

Headings are upper-case words on their own line; bullets start with "•".
Leave out a section that has nothing in it. Roughly 600 characters fit a
screen; the sender warns past that.

Rewrite it for each release. Stale notes are worse than none — they send
people testing something that already shipped.
-->
Recordings: they show up at once, and you can play them.

NEW
• Play any recording or audio file: scrubber, skip 15 s, speed up to 2×.
Works from the lock screen.
• Open a transcript and tap Play to listen while you read. Tap a paragraph
to jump there.

FIXED
• A new recording did not appear in the list until you left and came back.
• Long posts shared from X were saved as X's login page.

TRY
• Record 10 seconds inside Recordings, stop: it should appear right away.
• Play it, drag the scrubber, lock the phone, pause from the lock screen.
• Start a recording while one is playing: playback should stop.
